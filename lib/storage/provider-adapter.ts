/**
 * Etapa 3, subetapa 3.4 — adaptador do provedor: upload via
 * quarentena contra o serviço de Storage (plano S5/S10), SEM
 * chave mestra. Quem fala com o Storage é a sessão verificada
 * do usuário (token de transporte obtido após getUser(); a
 * autorização é conferida no servidor e de novo pelas
 * políticas do bucket da 051). Métodos síncronos de bytes
 * (put/get/remove legados) recusam explicitamente: arquivo
 * novo entra só pelo fluxo emissão → PUT direto → confirmação,
 * e download sai por URL assinada curta (3.5).
 *
 * Ator loja não tem sessão: sem token, a emissão assinada é
 * recusada aqui (política anon não existe por desenho). O
 * comprovante da loja em ambiente do provedor depende de
 * decisão registrada (credencial de job separada/auditada ou
 * política estreita) — pendência declarada da 3.4, nunca
 * contornada com service_role nem com disco.
 *
 * Comportamento exato do serviço (URL assinada, imposição de
 * limite/MIME, erros) só se prova em projeto descartável do
 * provedor; aqui o cliente REST é o documentado publicamente
 * e os testes usam falso rotulado/fetch injetado.
 */
import { ApiError } from "@/lib/validation";
import type { StorageConfig } from "@/lib/storage/config";
import {
  assertStorageKey, FAMILY_BUCKET, QUARANTINE_BUCKET,
  type QuarantineStorageAdapter, type SignedDownload,
  type SignedDownloadOpts, type SignedUpload,
  type SignedUploadOpts, type StorageBucketKind,
  type StorageFamily,
} from "@/lib/storage/types";

type FetchLike = typeof fetch;

export class ProviderStorageAdapter
  implements QuarantineStorageAdapter {
  readonly kind = "provedor" as const;
  constructor(
    private readonly config:
      Extract<StorageConfig, { kind: "provedor" }>,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  private bucketName(kind: StorageBucketKind): string {
    return this.config.buckets[kind];
  }
  private base(): string {
    return `${this.config.url.replace(/\/$/, "")}/storage/v1`;
  }
  private headers(accessToken?: string | null): HeadersInit {
    return {
      apikey: this.config.anonKey,
      authorization: `Bearer ${accessToken || this.config.anonKey}`,
    };
  }
  private requireSession(accessToken?: string | null): string {
    if (!accessToken) {
      throw new ApiError(403, "upload_sem_sessao",
        "Upload direto exige a sessão verificada do usuário; " +
        "ator sem sessão (loja) ainda não tem caminho no " +
        "provedor — pendência declarada, sem chave mestra.");
    }
    return accessToken;
  }
  private async ok(res: Response, what: string): Promise<Response> {
    if (res.ok) return res;
    if (res.status === 404) {
      throw new ApiError(404, "arquivo_nao_encontrado");
    }
    throw new ApiError(502, "storage_provedor_erro",
      `Storage recusou ${what} (HTTP ${res.status}).`);
  }

  async createSignedUpload(
    family: StorageFamily, key: string, opts: SignedUploadOpts,
  ): Promise<SignedUpload> {
    assertStorageKey(key);
    const token = this.requireSession(opts.accessToken);
    const bucket = this.bucketName(QUARANTINE_BUCKET[family]);
    const res = await this.ok(await this.fetchFn(
      `${this.base()}/object/upload/sign/${bucket}/${key}`,
      {
        method: "POST",
        headers: {
          ...this.headers(token),
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }), "emitir URL assinada de upload");
    const data = await res.json().catch(() => ({})) as {
      url?: string; signedURL?: string; token?: string;
    };
    const signed = data.url ?? data.signedURL;
    if (!signed) {
      throw new ApiError(502, "storage_provedor_erro",
        "Storage não devolveu URL assinada de upload.");
    }
    const url = signed.startsWith("http")
      ? signed
      : `${this.config.url.replace(/\/$/, "")}/storage/v1` +
        (signed.startsWith("/") ? signed : `/${signed}`);
    return {
      url, method: "PUT",
      headers: { "content-type": opts.contentType },
      expiresAt: new Date(
        Date.now() + opts.expiresInSeconds * 1000).toISOString(),
      local: false,
    };
  }

  /**
   * 3.5: URL assinada de download. Quem assina é a sessão
   * verificada do usuário (políticas da 051 conferem de
   * novo); vitrine pública assina como anon e só alcança
   * foto publicada pela política estreita da 053. Sem
   * sessão fora da vitrine, recusa explícita — nunca chave
   * mestra. TTL é o pedido ao serviço; expiração real,
   * cache e erros só se provam no provedor descartável.
   */
  async createSignedDownload(
    family: StorageFamily, key: string, opts: SignedDownloadOpts,
  ): Promise<SignedDownload> {
    assertStorageKey(key);
    const bucket = this.bucketName(FAMILY_BUCKET[family]);
    const res = await this.ok(await this.fetchFn(
      `${this.base()}/object/sign/${bucket}/${key}`,
      {
        method: "POST",
        headers: {
          ...this.headers(opts.accessToken),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          expiresIn: opts.expiresInSeconds,
          ...(opts.downloadName
            ? { download: opts.downloadName } : {}),
        }),
      }), "emitir URL assinada de download");
    const data = await res.json().catch(() => ({})) as {
      signedURL?: string; signedUrl?: string; url?: string;
    };
    const signed = data.signedURL ?? data.signedUrl ?? data.url;
    if (!signed) {
      throw new ApiError(502, "storage_provedor_erro",
        "Storage não devolveu URL assinada de download.");
    }
    const url = signed.startsWith("http")
      ? signed
      : `${this.config.url.replace(/\/$/, "")}/storage/v1` +
        (signed.startsWith("/") ? signed : `/${signed}`);
    return {
      url,
      expiresAt: new Date(
        Date.now() + opts.expiresInSeconds * 1000).toISOString(),
      local: false,
    };
  }

  /** Logo no bucket público: URL pública de chave imutável
   * (trocar logo = chave nova, plano S15). Só família logo. */
  publicUrl(family: StorageFamily, key: string): string | null {
    assertStorageKey(key);
    if (FAMILY_BUCKET[family] !== "publico") return null;
    return `${this.config.url.replace(/\/$/, "")}` +
      `/storage/v1/object/public/` +
      `${this.bucketName("publico")}/${key}`;
  }

  async download(
    family: StorageFamily, key: string,
    opts?: { accessToken?: string | null;
      bucket?: StorageBucketKind },
  ): Promise<Buffer> {
    assertStorageKey(key);
    const token = this.requireSession(opts?.accessToken);
    const bucket = this.bucketName(
      opts?.bucket ?? QUARANTINE_BUCKET[family]);
    const res = await this.ok(await this.fetchFn(
      `${this.base()}/object/${bucket}/${key}`,
      { headers: this.headers(token) }),
      "baixar da quarentena");
    return Buffer.from(await res.arrayBuffer());
  }

  async promote(
    family: StorageFamily, fromKey: string, toKey: string,
    bytes: Uint8Array,
    opts?: { accessToken?: string | null; contentType?: string },
  ): Promise<void> {
    assertStorageKey(fromKey);
    assertStorageKey(toKey);
    const token = this.requireSession(opts?.accessToken);
    const fromBucket = this.bucketName(QUARANTINE_BUCKET[family]);
    const toBucket = this.bucketName(FAMILY_BUCKET[family]);
    if (fromBucket === toBucket) {
      await this.ok(await this.fetchFn(
        `${this.base()}/object/move`, {
          method: "POST",
          headers: {
            ...this.headers(token),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            bucketId: fromBucket,
            sourceKey: fromKey, destinationKey: toKey,
          }),
        }), "promover da quarentena");
      return;
    }
    // Logo: quarentena privada → bucket público. Move entre
    // buckets não é operação do serviço; sobe os bytes já
    // validados (sem upsert) e apaga a quarentena.
    await this.ok(await this.fetchFn(
      `${this.base()}/object/${toBucket}/${toKey}`, {
        method: "POST",
        headers: {
          ...this.headers(token),
          "content-type": opts?.contentType
            ?? "application/octet-stream",
          "x-upsert": "false",
        },
        body: Buffer.from(bytes),
      }), "promover logo validado");
    await this.removeAsync(family, fromKey, {
      accessToken: token, bucket: QUARANTINE_BUCKET[family],
    });
  }

  async removeAsync(
    family: StorageFamily, key: string,
    opts?: { accessToken?: string | null;
      bucket?: StorageBucketKind },
  ): Promise<void> {
    assertStorageKey(key);
    const token = this.requireSession(opts?.accessToken);
    const bucket = this.bucketName(
      opts?.bucket ?? FAMILY_BUCKET[family]);
    await this.ok(await this.fetchFn(
      `${this.base()}/object/${bucket}`, {
        method: "DELETE",
        headers: {
          ...this.headers(token),
          "content-type": "application/json",
        },
        body: JSON.stringify({ prefixes: [key] }),
      }), "remover objeto");
  }

  private refuse(family: StorageFamily, key: string): never {
    assertStorageKey(key);
    throw new Error(
      "GestConfeita: arquivo no provedor só pelo fluxo de " +
      "quarentena (emissão/confirmação, 3.4) e download por " +
      `URL assinada (3.5) — método síncrono de bytes recusado ` +
      `para ${family}, sem fallback para disco.`);
  }
  put(family: StorageFamily, key: string, _bytes: Uint8Array): void {
    this.refuse(family, key);
  }
  get(family: StorageFamily, key: string): Buffer {
    return this.refuse(family, key);
  }
  remove(family: StorageFamily, key: string): void {
    this.refuse(family, key);
  }
}
