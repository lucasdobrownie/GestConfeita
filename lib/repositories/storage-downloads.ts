/**
 * Etapa 3, subetapa 3.5 — download por URL assinada curta
 * (plano S14–S16). O servidor confere empresa/papel/
 * liberação (descritores autorizados), audita a emissão
 * interna na mesma transação da autorização e só então
 * assina com a sessão verificada do usuário — sem chave
 * mestra, sem storage_path na resposta, sem URL em log.
 *
 * TTL por família: comprovante 5 min (piso do plano),
 * anexo referência 15 min, foto interna 15 min, vitrine
 * em lote 1 h. URL assinada é portadora e não revogável
 * individualmente: despublicar/excluir corta emissão nova
 * na hora; a já emitida vive até o TTL (S16).
 *
 * Vitrine pública não tem sessão: assina como anon e só
 * alcança foto de produto publicado de loja ligada pela
 * política estreita da migration 053. Logo é bucket
 * público de chave imutável: URL pública só emitida com a
 * loja ligada (conhecida, continua válida — declarado).
 * Em dev/test a "URL assinada" é a rota local de bytes
 * atrás da trava, com expiração informativa p/ renovação.
 */
import type { Database } from "@/lib/db/client";
import { ApiError } from "@/lib/validation";
import { getStorage } from "@/lib/storage";
import type {
  QuarantineStorageAdapter, SignedDownload,
} from "@/lib/storage/types";
import { getImageDescriptor, type Ctx } from "@/lib/repositories";
import {
  getSalesAttachmentDescriptor,
} from "@/lib/repositories/sales-payments";
import {
  getPublicProductImage, resolvePublicStorefront,
} from "@/lib/repositories/storefront-public";
import {
  getPublicStorefrontLogoDescriptor,
} from "@/lib/repositories/storefront-reviews";

export const DOWNLOAD_TTL_SECONDS = {
  fotoInterna: 15 * 60,
  anexoReferencia: 15 * 60,
  comprovante: 5 * 60,
  vitrine: 60 * 60,
} as const;

export interface IssuedDownload extends SignedDownload {
  mimeType: string;
  /** Nome sugerido (anexo); nunca caminho. */
  fileName?: string;
}

interface DownloadOpts {
  adapter?: QuarantineStorageAdapter;
  accessToken?: string | null;
}

function adapterOf(opts?: DownloadOpts) {
  return opts?.adapter ?? getStorage();
}

/** Foto interna (produto/receita): viewer lê operacional. */
export async function issueImageDownload(
  db: Database, ctx: Ctx, imageId: string, opts?: DownloadOpts,
): Promise<IssuedDownload> {
  const d = await getImageDescriptor(db, ctx, imageId,
    { auditDownload: true });
  const signed = await adapterOf(opts).createSignedDownload(
    d.family, d.storagePath, {
      expiresInSeconds: DOWNLOAD_TTL_SECONDS.fotoInterna,
      accessToken: opts?.accessToken,
      localDownloadPath: `/api/images/${imageId}`,
    });
  return { ...signed, mimeType: d.mime_type };
}

/** Anexo: comprovante só owner/admin ou liberação (matriz). */
export async function issueAttachmentDownload(
  db: Database, ctx: Ctx, attachmentId: string,
  opts?: DownloadOpts,
): Promise<IssuedDownload> {
  const d = await getSalesAttachmentDescriptor(db, ctx,
    attachmentId, { auditDownload: true });
  const signed = await adapterOf(opts).createSignedDownload(
    "anexo", d.storagePath, {
      expiresInSeconds: d.purpose === "comprovante"
        ? DOWNLOAD_TTL_SECONDS.comprovante
        : DOWNLOAD_TTL_SECONDS.anexoReferencia,
      accessToken: opts?.accessToken,
      localDownloadPath: `/api/sales/attachments/${attachmentId}`,
      downloadName: (d.originalName ?? "arquivo")
        .replace(/"/g, ""),
    });
  return { ...signed, mimeType: d.mimeType,
    fileName: d.originalName ?? undefined };
}

/**
 * Vitrine em lote: só foto de produto publicado/válido da
 * loja do slug (mesmo predicado da rota pública). Id sem
 * autorização é omitido, nunca assinado; teto de lote
 * impede emissão em massa por requisição.
 */
export async function issueStorefrontBatch(
  db: Database, slug: string, imageIds: string[],
  opts?: DownloadOpts,
): Promise<{ id: string; url: string; expiresAt: string }[]> {
  // Loja inexistente/desligada é erro, não lote vazio.
  await resolvePublicStorefront(db, slug);
  const ids = [...new Set(imageIds)].slice(0, 100);
  const adapter = adapterOf(opts);
  const out: { id: string; url: string; expiresAt: string }[] = [];
  for (const id of ids) {
    let img;
    try {
      img = await getPublicProductImage(db, slug, id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) continue;
      throw e;
    }
    const signed = await adapter.createSignedDownload(
      "foto-produto", img.storagePath, {
        expiresInSeconds: DOWNLOAD_TTL_SECONDS.vitrine,
        accessToken: null,
        localDownloadPath: `/api/loja/${slug}/fotos/${id}`,
      });
    out.push({ id, url: signed.url, expiresAt: signed.expiresAt });
  }
  return out;
}

/** Uma foto da vitrine (rota pública redireciona no provedor). */
export async function issueStorefrontImage(
  db: Database, slug: string, imageId: string,
  opts?: DownloadOpts,
): Promise<IssuedDownload> {
  const img = await getPublicProductImage(db, slug, imageId);
  const signed = await adapterOf(opts).createSignedDownload(
    "foto-produto", img.storagePath, {
      expiresInSeconds: DOWNLOAD_TTL_SECONDS.vitrine,
      accessToken: null,
      localDownloadPath: `/api/loja/${slug}/fotos/${imageId}`,
    });
  return { ...signed, mimeType: img.mimeType };
}

/**
 * Logo público: só com loja ligada. No provedor, URL pública
 * de chave imutável (cache longo é do serviço; a rota
 * redireciona com cache curto). Local: rota de bytes.
 */
export async function issueStorefrontLogo(
  db: Database, slug: string, opts?: DownloadOpts,
): Promise<IssuedDownload> {
  const d = await getPublicStorefrontLogoDescriptor(db, slug);
  const adapter = adapterOf(opts);
  const pub = adapter.publicUrl("logo", d.storagePath);
  if (pub) {
    return { url: pub, local: false, mimeType: d.mimeType,
      expiresAt: new Date(
        Date.now() + 24 * 60 * 60 * 1000).toISOString() };
  }
  const signed = await adapter.createSignedDownload(
    "logo", d.storagePath, {
      expiresInSeconds: DOWNLOAD_TTL_SECONDS.vitrine,
      accessToken: null,
      localDownloadPath: `/api/loja/${slug}/logo`,
    });
  return { ...signed, mimeType: d.mimeType };
}
