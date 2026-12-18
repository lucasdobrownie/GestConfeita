"use client";

/**
 * Upload em três tempos (Etapa 3.4): emissão autorizada no
 * servidor, PUT direto (URL assinada do Storage ou rota local
 * dev/test) e confirmação que valida e promove. A chave de
 * idempotência nasce por tentativa: retry da mesma tentativa
 * reusa a chave e não duplica linha nem arquivo.
 */
export function newUploadKey(): string {
  return `upload-${Date.now()}-${
    Math.random().toString(36).slice(2, 14)}`;
}

async function jsonOrThrow(r: Response, fallback: string) {
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || fallback);
  return data;
}

export async function uploadViaQuarantine(input: {
  family: "foto-produto" | "foto-receita" | "logo" | "anexo";
  purpose?: string;
  target?: Record<string, unknown>;
  file: File;
  idempotencyKey?: string;
}): Promise<any> {
  const issued = await jsonOrThrow(await fetch("/api/uploads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      family: input.family,
      purpose: input.purpose ?? null,
      target: input.target ?? {},
      declaredMime: input.file.type,
      declaredSize: input.file.size,
      originalName: input.file.name,
      idempotencyKey: input.idempotencyKey ?? newUploadKey(),
    }),
  }), "Erro ao preparar o envio.");
  if (issued.status === "confirmada") return issued;
  const put = await fetch(issued.upload.url, {
    method: "PUT",
    headers: issued.upload.headers,
    body: input.file,
  });
  if (!put.ok) {
    const data = await put.json().catch(() => ({}));
    throw new Error(data.message || "Erro ao enviar o arquivo.");
  }
  return jsonOrThrow(await fetch(
    `/api/uploads/${issued.uploadId}/confirm`,
    { method: "POST" }), "Erro ao confirmar o envio.");
}

/** Comprovante da loja pelo link de acompanhamento (3.4). */
export async function uploadStorefrontProofViaQuarantine(
  base: string, file: File,
): Promise<any> {
  const issued = await jsonOrThrow(
    await fetch(`${base}/comprovante/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        declaredMime: file.type,
        declaredSize: file.size,
        originalName: file.name,
        idempotencyKey: newUploadKey(),
      }),
    }), "Erro ao preparar o envio.");
  if (issued.status === "confirmada") return issued;
  // No ambiente local a URL é a rota de conteúdo da loja;
  // no provedor, a URL assinada do Storage.
  const url = issued.upload.local
    ? `${base}/comprovante/upload/${issued.uploadId}/content`
    : issued.upload.url;
  const put = await fetch(url, {
    method: "PUT", headers: issued.upload.headers, body: file,
  });
  if (!put.ok) {
    const data = await put.json().catch(() => ({}));
    throw new Error(data.message || "Erro ao enviar o arquivo.");
  }
  return jsonOrThrow(await fetch(
    `${base}/comprovante/upload/${issued.uploadId}/confirm`,
    { method: "POST" }), "Erro ao confirmar o envio.");
}
