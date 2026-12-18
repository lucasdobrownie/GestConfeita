"use client";

/**
 * Download por URL assinada curta (Etapa 3.5): a interface
 * pede emissão/renovação ao servidor, que confere empresa/
 * papel/liberação e audita antes de assinar. URL expirada
 * (erro de carregamento) renova uma vez; nunca há caminho
 * de storage no cliente.
 */
export interface IssuedDownloadClient {
  url: string;
  expiresAt: string;
  mimeType: string;
  fileName: string | null;
}

async function jsonOrThrow(r: Response, fallback: string) {
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || fallback);
  return data;
}

/** Emissão interna (imagem ou anexo) com renovação sob demanda. */
export async function fetchSignedDownload(
  kind: "imagem" | "anexo", id: string,
): Promise<IssuedDownloadClient> {
  return jsonOrThrow(await fetch("/api/downloads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, id }),
  }), "Erro ao preparar o download.");
}

/** Vitrine em lote: só foto publicada da loja do slug. */
export async function fetchStorefrontBatch(
  slug: string, imageIds: string[],
): Promise<{ id: string; url: string; expiresAt: string }[]> {
  const data = await jsonOrThrow(
    await fetch(`/api/loja/${slug}/fotos/assinadas`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ imageIds }),
    }), "Erro ao carregar as fotos.");
  return data.items ?? [];
}

/** Expirando em menos de 30 s (ou já expirada): renovar. */
export function downloadExpiring(expiresAt: string): boolean {
  return Date.parse(expiresAt) - Date.now() < 30_000;
}
