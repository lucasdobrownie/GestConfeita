/**
 * Etapa 3, subetapa 3.4 — upload via quarentena (plano
 * S10/S11). Três tempos: emissão autorizada (empresa/papel/
 * dono/limite/tipo declarado conferidos no servidor, teto de
 * pendentes e de emissões por hora), PUT direto ao Storage
 * fora da função, confirmação que baixa da quarentena, valida
 * conteúdo/tamanho/hash com as regras vigentes, promove à
 * chave final (UUID, S3/S7) e só então grava a linha pelo
 * finalizador da família. Inválido é apagado e nada é
 * gravado. Emissão e confirmação idempotentes por chave do
 * cliente; quarentena vencida é purgável sem tocar linha.
 *
 * Comprovante: enviar é writer (como hoje); ler continua
 * owner/admin ou liberação financeira — a quarentena de anexo
 * só writer lê no bucket (051) e a confirmação não devolve
 * caminho nem bytes. Loja: token de acompanhamento + rate
 * limit existentes, sem sessão nem política nova; no
 * provedor, sem token de sessão a emissão assinada recusa
 * explicitamente (pendência declarada, sem chave mestra).
 */
import { createHash, randomUUID } from "node:crypto";
import type { Database, Tx } from "@/lib/db/client";
import { ApiError } from "@/lib/validation";
import {
  addProductImage, requireAdmin, requireWrite, roleOf,
  type Ctx,
} from "@/lib/repositories";
import { addRecipeImage } from "@/lib/repositories/recipes";
import {
  addSalesAttachmentPromoted,
} from "@/lib/repositories/sales-payments";
import {
  uploadStorefrontLogoPromoted,
} from "@/lib/repositories/storefront-reviews";
import {
  uploadStorefrontProofPromoted,
} from "@/lib/repositories/storefront-orders";
import {
  assertStorefrontRateLimit, resolveStorefrontScope,
} from "@/lib/repositories/storefront-abuse";
import { getStorage } from "@/lib/storage/index";
import {
  QUARANTINE_BUCKET,
  type QuarantineStorageAdapter, type StorageFamily,
} from "@/lib/storage/types";
import {
  ATTACHMENT_EXTENSIONS, IMAGE_EXTENSIONS,
  MAX_ATTACHMENT_BYTES, MAX_IMAGE_BYTES,
  sanitizeOriginalName, sha256Hex,
  validateAttachment, validateImage,
} from "@/lib/storage/validate";
import { attachmentFinalKey } from "@/lib/storage/attachments";

export const UPLOAD_TTL_SECONDS = 15 * 60;
export const QUARANTINE_TTL_HOURS = 24;
export const MAX_PENDING_PER_COMPANY = 20;
export const MAX_PENDING_PER_ACTOR = 10;
export const MAX_ISSUES_PER_HOUR = 60;

export interface UploadTarget {
  productId?: string | null;
  recipeId?: string | null;
  orderId?: string | null;
  customerId?: string | null;
  itemId?: string | null;
  paymentId?: string | null;
  altText?: string | null;
  salesOrderId?: string | null;
}

export interface IssueUploadInput {
  family: StorageFamily;
  purpose?: string | null;
  target?: UploadTarget;
  declaredMime: string;
  declaredSize: number;
  originalName?: string | null;
  idempotencyKey: string;
}

export interface UploadOpts {
  now?: Date;
  accessToken?: string | null;
  adapter?: QuarantineStorageAdapter;
  ip?: string | null;
}

const nowOf = (o?: UploadOpts) => o?.now ?? new Date();
const adapterOf = (o?: UploadOpts) => o?.adapter ?? getStorage();
const sha256 = (v: string) =>
  createHash("sha256").update(v).digest("hex");

function maxBytes(family: StorageFamily): number {
  return family === "anexo"
    ? MAX_ATTACHMENT_BYTES : MAX_IMAGE_BYTES;
}
function extensions(family: StorageFamily): Record<string, string> {
  return family === "anexo"
    ? ATTACHMENT_EXTENSIONS : IMAGE_EXTENSIONS;
}

function validateIssueInput(input: IssueUploadInput): void {
  if (!["foto-produto", "foto-receita", "logo", "anexo"]
    .includes(input.family)) {
    throw new ApiError(400, "familia_invalida");
  }
  if (!/^[^\s]{8,200}$/.test(input.idempotencyKey ?? "")) {
    throw new ApiError(400, "dados_invalidos",
      "Chave de idempotência inválida.");
  }
  if (!extensions(input.family)[input.declaredMime]) {
    throw new ApiError(400, "tipo_nao_aceito",
      input.family === "anexo"
        ? "Envie imagem JPG, PNG ou WebP, ou PDF válido."
        : "Envie foto JPG, PNG ou WebP válida.");
  }
  if (!Number.isInteger(input.declaredSize)
    || input.declaredSize <= 0
    || input.declaredSize > maxBytes(input.family)) {
    throw new ApiError(400, "tamanho_invalido",
      `Arquivo deve ter até ${maxBytes(input.family) / 1024 / 1024} MB.`);
  }
  if (input.family === "anexo") {
    if (!["referencia", "comprovante", "outro"]
      .includes(input.purpose ?? "")) {
      throw new ApiError(400, "finalidade_invalida");
    }
  } else if (input.purpose) {
    throw new ApiError(400, "finalidade_invalida");
  }
}

function requestHash(input: IssueUploadInput): string {
  return sha256(JSON.stringify({
    family: input.family, purpose: input.purpose ?? null,
    target: input.target ?? {}, declaredMime: input.declaredMime,
    declaredSize: input.declaredSize,
    originalName: input.originalName ?? null,
  }));
}

/** Autorização por família/dono dentro da transação do ator. */
async function authorizeTargetTx(
  tx: Tx, ctx: Ctx, input: IssueUploadInput,
): Promise<void> {
  const role = await roleOf(tx, ctx);
  const t = input.target ?? {};
  const exists = async (sql: string, id?: string | null) => {
    if (!id) throw new ApiError(400, "dono_ausente",
      "Informe o dono do arquivo.");
    const r = await tx.query(sql, [ctx.companyId, id]);
    if (!r.rows.length) throw new ApiError(404, "nao_encontrado");
    return r.rows[0] as any;
  };
  switch (input.family) {
    case "foto-produto":
      requireWrite(role);
      await exists(
        `select id from public.products
         where company_id=$1 and id=$2 and deleted_at is null`,
        t.productId);
      return;
    case "foto-receita":
      requireWrite(role);
      await exists(
        `select id from public.recipes
         where company_id=$1 and id=$2 and deleted_at is null`,
        t.recipeId);
      return;
    case "logo": {
      requireAdmin(role);
      const r = await tx.query(
        `select company_id from public.storefront_settings_operational
         where company_id=$1`, [ctx.companyId]);
      if (!r.rows.length) {
        throw new ApiError(409, "loja_nao_configurada",
          "Salve as configurações da loja antes de enviar o logo.");
      }
      return;
    }
    case "anexo": {
      requireWrite(role);
      const owners = [t.orderId, t.customerId, t.itemId,
        t.paymentId].filter(Boolean);
      // item/pagamento podem vir com a encomenda de conferência.
      const direct = [t.customerId, t.itemId, t.paymentId]
        .filter(Boolean);
      if (direct.length > 1 || owners.length === 0) {
        throw new ApiError(400, "anexo_sem_dono",
          "Anexo precisa de documento, item, pagamento ou cliente.");
      }
      if (t.itemId) {
        await exists(
          `select id from public.sales_order_items_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          t.itemId);
      } else if (t.paymentId) {
        await exists(
          `select id from public.sales_order_payments_operational
           where company_id=$1 and id=$2`, t.paymentId);
      } else if (t.customerId) {
        const customer = await exists(
          `select id, anonymized_at
           from public.customers_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          t.customerId);
        if (customer.anonymized_at) {
          throw new ApiError(409, "cliente_anonimizado",
            "Cliente anonimizado não recebe anexo novo.");
        }
        if (!["referencia", "outro"].includes(input.purpose ?? "")) {
          throw new ApiError(400, "finalidade_invalida",
            "Anexo de cliente é referência ou outro.");
        }
      } else {
        await exists(
          `select id from public.sales_orders_operational
           where company_id=$1 and id=$2 and deleted_at is null`,
          t.orderId);
      }
      if (input.purpose === "comprovante" && !t.paymentId
        && !(t.orderId && !t.itemId && !t.customerId)) {
        throw new ApiError(400, "comprovante_invalido",
          "Comprovante é anexo da encomenda ou do pagamento.");
      }
      if (input.purpose === "referencia" && t.paymentId) {
        throw new ApiError(400, "referencia_invalida",
          "Referência é anexo do documento, item ou cliente.");
      }
      return;
    }
  }
}

interface QuarantineRow {
  id: string; company_id: string; family: StorageFamily;
  purpose: string | null; quarantine_key: string;
  final_key: string | null; target: UploadTarget & {
    storefrontOrderId?: string; salesOrderId?: string;
  };
  declared_mime: string; declared_size: string;
  original_name: string | null; actor_kind: string;
  requested_by: string | null; request_hash: string;
  status: string; result: unknown; expires_at: string;
  updated_at: string;
}

async function issueCore(
  db: Database,
  actor: { ctx: Ctx; actorKind: "membro" | "loja";
    run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> },
  input: IssueUploadInput, opts?: UploadOpts,
) {
  validateIssueInput(input);
  const now = nowOf(opts);
  const hash = requestHash(input);
  const ext = extensions(input.family)[input.declaredMime];
  const row = await actor.run(async (tx) => {
    // Trava por empresa+ator: tetos e idempotência sem corrida.
    await tx.query(
      `select pg_advisory_xact_lock(hashtext($1))`,
      [`gestconfeita-upload:${actor.ctx.companyId}:` +
       `${actor.actorKind}:${actor.ctx.userId ?? "loja"}`]);
    if (actor.actorKind === "membro") {
      await authorizeTargetTx(tx, actor.ctx, input);
    }
    const prior = (await tx.query(
      `select * from public.storage_upload_quarantine
       where company_id=$1 and actor_kind=$2
         and requested_by is not distinct from $3
         and idempotency_key=$4`,
      [actor.ctx.companyId, actor.actorKind,
       actor.ctx.userId, input.idempotencyKey],
    )).rows[0] as unknown as QuarantineRow | undefined;
    if (prior) {
      if (prior.request_hash !== hash) {
        throw new ApiError(409, "chave_idempotencia_reutilizada",
          "Chave já usada com outro arquivo/dono.");
      }
      return prior;
    }
    const counts = (await tx.query(
      `select
         count(*) filter (where status in ('emitida','confirmando')
           and expires_at > $3) as pendentes_empresa,
         count(*) filter (where status in ('emitida','confirmando')
           and expires_at > $3
           and requested_by is not distinct from $2)
           as pendentes_ator,
         count(*) filter (where created_at > $3 - interval '1 hour')
           as emitidas_hora
       from public.storage_upload_quarantine
       where company_id=$1`,
      [actor.ctx.companyId, actor.ctx.userId, now.toISOString()],
    )).rows[0] as any;
    if (Number(counts.pendentes_empresa) >= MAX_PENDING_PER_COMPANY
      || Number(counts.pendentes_ator) >= MAX_PENDING_PER_ACTOR
      || Number(counts.emitidas_hora) >= MAX_ISSUES_PER_HOUR) {
      throw new ApiError(429, "limite_uploads",
        "Muitos uploads pendentes. Confirme ou aguarde expirar.");
    }
    const id = randomUUID();
    const quarantineKey =
      `${actor.ctx.companyId}/quarantine/${id}.${ext}`;
    const inserted = (await tx.query(
      `insert into public.storage_upload_quarantine(
         id, company_id, family, purpose, bucket_kind,
         quarantine_key, target, declared_mime, declared_size,
         original_name, actor_kind, requested_by,
         idempotency_key, request_hash, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,
               $13,$14,$15)
       returning *`,
      [id, actor.ctx.companyId, input.family,
       input.purpose ?? null, QUARANTINE_BUCKET[input.family],
       quarantineKey, JSON.stringify(input.target ?? {}),
       input.declaredMime, input.declaredSize,
       input.originalName ?? null, actor.actorKind,
       actor.ctx.userId, input.idempotencyKey, hash,
       new Date(now.getTime() + QUARANTINE_TTL_HOURS * 3600_000)
         .toISOString()],
    )).rows[0] as unknown as QuarantineRow;
    return inserted;
  });
  if (row.status === "confirmada") {
    return { uploadId: row.id, status: row.status,
      result: row.result, replayed: true };
  }
  if (row.status === "rejeitada" || row.status === "expirada"
    || new Date(row.expires_at) <= now) {
    throw new ApiError(409, "upload_expirado",
      "Esta emissão expirou ou foi rejeitada; emita outra.");
  }
  const upload = await adapterOf(opts).createSignedUpload(
    row.family, row.quarantine_key, {
      expiresInSeconds: UPLOAD_TTL_SECONDS,
      contentType: row.declared_mime,
      accessToken: opts?.accessToken ?? null,
      localUploadPath: `/api/uploads/${row.id}/content`,
    });
  return {
    uploadId: row.id, status: row.status, family: row.family,
    maxBytes: maxBytes(row.family),
    expiresAt: row.expires_at, upload,
  };
}

/** Emissão interna (membro): papel/dono conferidos no servidor. */
export async function issueUpload(
  db: Database, ctx: Ctx, input: IssueUploadInput,
  opts?: UploadOpts,
) {
  return issueCore(db, {
    ctx, actorKind: "membro",
    run: (fn) => db.asUser(ctx.identity ?? ctx.userId, fn),
  }, input, opts);
}

function finalKeyFor(
  row: QuarantineRow, mime: string,
): string {
  const t = row.target ?? {};
  const ext = extensions(row.family)[mime];
  switch (row.family) {
    case "foto-produto":
      return `${row.company_id}/produtos/${t.productId}/` +
        `${randomUUID()}.${ext}`;
    case "foto-receita":
      return `${row.company_id}/receitas/${t.recipeId}/` +
        `${randomUUID()}.${ext}`;
    case "logo":
      return `${row.company_id}/loja/logo/${randomUUID()}.${ext}`;
    case "anexo": {
      const ownerKind = t.itemId ? "item"
        : t.paymentId ? "pagamento"
        : t.customerId ? "cliente" : "encomenda";
      const ownerId = t.itemId ?? t.paymentId ?? t.customerId
        ?? t.salesOrderId ?? t.orderId ?? "";
      return attachmentFinalKey(
        row.company_id, row.purpose ?? "comprovante",
        ownerKind, ownerId, mime);
    }
  }
}

async function finalize(
  db: Database, ctx: Ctx, row: QuarantineRow,
  promoted: { storagePath: string; mimeType: string;
    sizeBytes: number; sha256: string; originalName: string },
  storefront?: { slug: string; token: string },
  opts?: UploadOpts,
): Promise<unknown> {
  const t = row.target ?? {};
  switch (row.family) {
    case "foto-produto":
      return addProductImage(db, ctx, t.productId!, {
        storagePath: promoted.storagePath,
        altText: t.altText ?? undefined,
        mimeType: promoted.mimeType,
        sizeBytes: promoted.sizeBytes,
      });
    case "foto-receita":
      return addRecipeImage(db, ctx, t.recipeId!, {
        storagePath: promoted.storagePath,
        altText: t.altText ?? undefined,
        mimeType: promoted.mimeType,
        sizeBytes: promoted.sizeBytes,
      });
    case "logo":
      return uploadStorefrontLogoPromoted(db, ctx, promoted);
    case "anexo":
      if (row.actor_kind === "loja") {
        if (!storefront) {
          throw new ApiError(400, "dados_invalidos",
            "Confirmação da loja exige o link de acompanhamento.");
        }
        return uploadStorefrontProofPromoted(
          db, storefront.slug, storefront.token, promoted,
          // Idempotência do evento = a própria emissão.
          `quarentena:${row.id}`, { now: opts?.now, ip: opts?.ip });
      }
      return addSalesAttachmentPromoted(db, ctx, {
        orderId: t.orderId ?? null,
        customerId: t.customerId ?? null,
        itemId: t.itemId ?? null,
        paymentId: t.paymentId ?? null,
      }, { purpose: row.purpose ?? "referencia", ...promoted });
  }
}

async function confirmCore(
  db: Database,
  actor: { ctx: Ctx; actorKind: "membro" | "loja";
    run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> },
  uploadId: string,
  storefront: { slug: string; token: string } | undefined,
  opts?: UploadOpts,
) {
  const now = nowOf(opts);
  const adapter = adapterOf(opts);
  // Reivindica a confirmação (lease de 5 min): concorrente
  // recebe o resultado ou 409, nunca duplica linha/arquivo.
  const claimed = await actor.run(async (tx) => {
    if (actor.actorKind === "membro") {
      await roleOf(tx, actor.ctx);
    }
    const row = (await tx.query(
      `select * from public.storage_upload_quarantine
       where company_id=$1 and id=$2 for update`,
      [actor.ctx.companyId, uploadId],
    )).rows[0] as unknown as QuarantineRow | undefined;
    if (!row || row.actor_kind !== actor.actorKind
      || (actor.actorKind === "membro"
        && row.requested_by !== actor.ctx.userId
        && !(await tx.query(
          `select app.is_company_admin($1) as admin`,
          [actor.ctx.companyId])).rows[0]?.admin)) {
      throw new ApiError(404, "upload_nao_encontrado");
    }
    if (row.status === "confirmada") return { row, replay: true };
    if (row.status === "rejeitada" || row.status === "expirada"
      || new Date(row.expires_at) <= now) {
      if (row.status === "emitida") {
        await tx.query(
          `update public.storage_upload_quarantine
           set status='expirada', updated_at=now()
           where id=$1`, [row.id]);
      }
      throw new ApiError(409, "upload_expirado",
        "Esta emissão expirou ou foi rejeitada; emita outra.");
    }
    if (row.status === "confirmando"
      && now.getTime() - new Date(row.updated_at).getTime()
        < 5 * 60_000) {
      throw new ApiError(409, "upload_confirmando",
        "Confirmação já em andamento; tente de novo em instantes.");
    }
    // Papel/dono conferidos de novo na confirmação (membro).
    if (actor.actorKind === "membro") {
      await authorizeTargetTx(tx, actor.ctx, {
        family: row.family, purpose: row.purpose,
        target: row.target, declaredMime: row.declared_mime,
        declaredSize: Number(row.declared_size),
        originalName: row.original_name,
        idempotencyKey: "confirmacao",
      });
    }
    await tx.query(
      `update public.storage_upload_quarantine
       set status='confirmando', updated_at=now() where id=$1`,
      [row.id]);
    return { row, replay: false };
  });
  if (claimed.replay) {
    return { uploadId, status: "confirmada",
      result: claimed.row.result, replayed: true };
  }
  const row = claimed.row;
  const reject = async (err: unknown): Promise<never> => {
    await adapter.removeAsync(row.family, row.quarantine_key, {
      accessToken: opts?.accessToken ?? null,
      bucket: QUARANTINE_BUCKET[row.family],
    }).catch(() => undefined);
    await actor.run(async (tx) => {
      await tx.query(
        `update public.storage_upload_quarantine
         set status='rejeitada', updated_at=now()
         where id=$1 and status='confirmando'`, [row.id]);
    }).catch(() => undefined);
    throw err;
  };
  let bytes: Buffer;
  try {
    bytes = await adapter.download(row.family, row.quarantine_key, {
      accessToken: opts?.accessToken ?? null,
      bucket: QUARANTINE_BUCKET[row.family],
    });
  } catch (e) {
    // Ainda não enviado: volta para emitida, sem rejeitar.
    await actor.run(async (tx) => {
      await tx.query(
        `update public.storage_upload_quarantine
         set status='emitida', updated_at=now()
         where id=$1 and status='confirmando'`, [row.id]);
    }).catch(() => undefined);
    if (e instanceof ApiError && e.code === "arquivo_nao_encontrado") {
      throw new ApiError(409, "upload_nao_recebido",
        "Arquivo ainda não chegou à quarentena.");
    }
    throw e;
  }
  let mime: string;
  try {
    if (bytes.length !== Number(row.declared_size)) {
      throw new ApiError(400, "tamanho_divergente",
        "Tamanho recebido difere do declarado na emissão.");
    }
    mime = row.family === "anexo"
      ? validateAttachment(bytes, row.declared_mime)
      : validateImage(bytes, row.declared_mime);
  } catch (e) {
    return reject(e);
  }
  const sha = sha256Hex(bytes);
  const finalKey = row.final_key ?? finalKeyFor(row, mime);
  try {
    await adapter.promote(
      row.family, row.quarantine_key, finalKey, bytes, {
        accessToken: opts?.accessToken ?? null, contentType: mime,
      });
  } catch (e) {
    await actor.run(async (tx) => {
      await tx.query(
        `update public.storage_upload_quarantine
         set status='emitida', final_key=$2, updated_at=now()
         where id=$1 and status='confirmando'`,
        [row.id, finalKey]);
    }).catch(() => undefined);
    throw e;
  }
  const promoted = {
    storagePath: finalKey, mimeType: mime,
    sizeBytes: bytes.length, sha256: sha,
    originalName: sanitizeOriginalName(
      row.original_name ?? "arquivo", mime),
  };
  let result: unknown;
  try {
    result = await finalize(
      db, actor.ctx, row, promoted, storefront, opts);
  } catch (e) {
    // Linha não gravou: objeto final é órfão removível e a
    // emissão volta a emitida com a chave final registrada
    // (retry promove de novo a partir da quarentena, se ainda
    // existir; finalizador é idempotente por caminho).
    await adapter.removeAsync(row.family, finalKey, {
      accessToken: opts?.accessToken ?? null,
    }).catch(() => undefined);
    await actor.run(async (tx) => {
      await tx.query(
        `update public.storage_upload_quarantine
         set status='emitida', final_key=$2, updated_at=now()
         where id=$1 and status='confirmando'`,
        [row.id, finalKey]);
    }).catch(() => undefined);
    throw e;
  }
  await actor.run(async (tx) => {
    await tx.query(
      `update public.storage_upload_quarantine
       set status='confirmada', final_key=$2, sha256=$3,
           mime_type=$4, size_bytes=$5, result=$6::jsonb,
           confirmed_at=now(), updated_at=now()
       where id=$1`,
      [row.id, finalKey, sha, mime, bytes.length,
       JSON.stringify(result ?? null)]);
  });
  return { uploadId, status: "confirmada", result, replayed: false };
}

/** Confirmação interna (membro que emitiu ou owner/admin). */
export async function confirmUpload(
  db: Database, ctx: Ctx, uploadId: string, opts?: UploadOpts,
) {
  return confirmCore(db, {
    ctx, actorKind: "membro",
    run: (fn) => db.asUser(ctx.identity ?? ctx.userId, fn),
  }, uploadId, undefined, opts);
}

/**
 * Conteúdo local (dev/test): PUT direto na quarentena em
 * disco, só para emissão emitida da empresa/ator. Fora de
 * dev/test o adaptador não é local e a rota recusa.
 */
export async function receiveLocalQuarantineContent(
  db: Database, ctx: Ctx, uploadId: string,
  bytes: Uint8Array, opts?: UploadOpts,
) {
  const adapter = adapterOf(opts);
  if (adapter.kind !== "local") {
    throw new ApiError(403, "upload_direto_provedor",
      "Neste ambiente o arquivo vai direto ao Storage pela " +
      "URL assinada, não pelo servidor.");
  }
  const row = await db.asUser(
    ctx.identity ?? ctx.userId, async (tx) => {
      await roleOf(tx, ctx);
      return (await tx.query(
        `select * from public.storage_upload_quarantine
         where company_id=$1 and id=$2`,
        [ctx.companyId, uploadId],
      )).rows[0] as unknown as QuarantineRow | undefined;
    });
  if (!row || row.actor_kind !== "membro"
    || row.requested_by !== ctx.userId) {
    throw new ApiError(404, "upload_nao_encontrado");
  }
  if (row.status !== "emitida"
    || new Date(row.expires_at) <= nowOf(opts)) {
    throw new ApiError(409, "upload_expirado");
  }
  if (bytes.length !== Number(row.declared_size)) {
    throw new ApiError(400, "tamanho_divergente",
      "Tamanho recebido difere do declarado na emissão.");
  }
  adapter.put(row.family, row.quarantine_key, bytes);
  return { uploadId, received: true };
}

/** Purga de quarentena vencida da empresa (admin ou loja). */
export async function purgeExpiredQuarantine(
  db: Database, ctx: Ctx, opts?: UploadOpts,
) {
  const now = nowOf(opts);
  const adapter = adapterOf(opts);
  const rows = await db.asUser(
    ctx.identity ?? ctx.userId, async (tx) => {
      requireAdmin(await roleOf(tx, ctx));
      return (await tx.query(
        `select * from public.storage_upload_quarantine
         where company_id=$1 and status in ('emitida','confirmando')
           and expires_at <= $2
         order by expires_at limit 200`,
        [ctx.companyId, now.toISOString()],
      )).rows as unknown as QuarantineRow[];
    });
  let purged = 0;
  for (const row of rows) {
    await adapter.removeAsync(row.family, row.quarantine_key, {
      accessToken: opts?.accessToken ?? null,
      bucket: QUARANTINE_BUCKET[row.family],
    }).catch(() => undefined);
    await db.asUser(ctx.identity ?? ctx.userId, async (tx) => {
      await tx.query(
        `update public.storage_upload_quarantine
         set status='expirada', updated_at=now()
         where id=$1 and status in ('emitida','confirmando')`,
        [row.id]);
    });
    purged++;
  }
  return { purged };
}

// ---------------------------------------------------------- loja

async function storefrontActor(
  db: Database, slug: string, token: string,
  opts?: UploadOpts,
) {
  const scope = await resolveStorefrontScope(db, slug);
  await assertStorefrontRateLimit(db, scope, "comprovante", {
    now: nowOf(opts), ip: opts?.ip ?? null,
    contactHash: sha256(`gestconfeita-loja-token:${token}`),
  });
  if (!scope) {
    throw new ApiError(404, "acompanhamento_nao_encontrado",
      "Acompanhamento não encontrado.");
  }
  const ctx: Ctx = {
    userId: null, companyId: scope.companyId, actorKind: "loja",
  };
  return {
    ctx, actorKind: "loja" as const,
    run: <T>(fn: (tx: Tx) => Promise<T>) =>
      db.asStorefrontServer(scope, fn),
  };
}

/**
 * Emissão do comprovante da loja: valida slug/token/pedido
 * aguardando comprovante antes de emitir; token nunca é
 * gravado (target guarda só ids do pedido).
 */
export async function issueStorefrontProofUpload(
  db: Database, slug: string, token: string,
  input: { declaredMime: string; declaredSize: number;
    originalName?: string | null; idempotencyKey: string },
  opts?: UploadOpts,
) {
  const actor = await storefrontActor(db, slug, token, opts);
  const now = nowOf(opts);
  const order = await actor.run(async (tx) =>
    (await tx.query(
      `select so.sales_order_id, so.payment_state,
              so.proof_upload_count, o.status as order_status
       from public.storefront_orders so
       join public.sales_orders o
         on o.company_id = so.company_id
        and o.id = so.sales_order_id
       where so.company_id=$1 and so.tracking_token_hash=$2
         and so.tracking_revoked_at is null
         and so.tracking_expires_at > $3`,
      [actor.ctx.companyId, sha256(token), now.toISOString()],
    )).rows[0] as any);
  if (!order) {
    throw new ApiError(404, "acompanhamento_nao_encontrado",
      "Acompanhamento não encontrado.");
  }
  if (["cancelado", "entregue"].includes(order.order_status)
    || Number(order.proof_upload_count) >= 5) {
    throw new ApiError(409, "comprovante_invalido",
      "Este pedido não está aguardando comprovante.");
  }
  return issueCore(db, actor, {
    family: "anexo", purpose: "comprovante",
    target: { salesOrderId: order.sales_order_id },
    declaredMime: input.declaredMime,
    declaredSize: input.declaredSize,
    originalName: input.originalName ?? null,
    idempotencyKey: input.idempotencyKey,
  }, opts);
}

export async function confirmStorefrontProofUpload(
  db: Database, slug: string, token: string, uploadId: string,
  opts?: UploadOpts,
) {
  const actor = await storefrontActor(db, slug, token, opts);
  return confirmCore(
    db, actor, uploadId, { slug, token }, opts);
}

/** Conteúdo local do comprovante (dev/test, ator loja). */
export async function receiveLocalStorefrontProofContent(
  db: Database, slug: string, token: string, uploadId: string,
  bytes: Uint8Array, opts?: UploadOpts,
) {
  const adapter = adapterOf(opts);
  if (adapter.kind !== "local") {
    throw new ApiError(403, "upload_direto_provedor",
      "Neste ambiente o arquivo vai direto ao Storage pela " +
      "URL assinada, não pelo servidor.");
  }
  const actor = await storefrontActor(db, slug, token, opts);
  const row = await actor.run(async (tx) =>
    (await tx.query(
      `select * from public.storage_upload_quarantine
       where company_id=$1 and id=$2`,
      [actor.ctx.companyId, uploadId],
    )).rows[0] as unknown as QuarantineRow | undefined);
  if (!row || row.actor_kind !== "loja") {
    throw new ApiError(404, "upload_nao_encontrado");
  }
  if (row.status !== "emitida"
    || new Date(row.expires_at) <= nowOf(opts)) {
    throw new ApiError(409, "upload_expirado");
  }
  if (bytes.length !== Number(row.declared_size)) {
    throw new ApiError(400, "tamanho_divergente");
  }
  adapter.put(row.family, row.quarantine_key, bytes);
  return { uploadId, received: true };
}
