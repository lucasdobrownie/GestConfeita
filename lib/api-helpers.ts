import { NextResponse } from "next/server";
import { ApiError, paginationSchema, parseOrThrow } from "@/lib/validation";
import { validateStorageConfig } from "@/lib/storage/config";
export function json(data: unknown, status = 200) { return NextResponse.json(data, { status }); }
export function handleError(e: unknown) {
  if (e instanceof ApiError) return NextResponse.json(
    { error: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) },
    { status: e.status });
  console.error(e);
  return NextResponse.json({ error: "erro_interno", message: "Erro interno. Tente novamente." }, { status: 500 });
}
/**
 * Prova final 3.8: rotas multipart legadas (bytes pela função)
 * só existem em development/test. No provedor, recusam ANTES de
 * ler o corpo, com erro claro apontando o upload via quarentena
 * — nunca 500 opaco nem fallback para disco. Em dev/test, teto
 * de content-length antes de formData() (arquivo + margem).
 */
export function assertLegacyMultipartAllowed(
  req: Request, maxFileBytes: number,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (validateStorageConfig(env).kind === "provedor")
    throw new ApiError(410, "upload_multipart_legado",
      "Envio de arquivo por esta rota não é aceito neste ambiente; " +
      "use o upload via quarentena.");
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxFileBytes + 64 * 1024)
    throw new ApiError(413, "payload_muito_grande",
      "Arquivo grande demais para esta rota.");
}

export function paging(req: Request) {
  const u = new URL(req.url);
  return { ...parseOrThrow(paginationSchema, { q: u.searchParams.get("q") ?? "", page: u.searchParams.get("page") ?? 1, pageSize: u.searchParams.get("pageSize") ?? 20 }), params: u.searchParams };
}
export function isUuid(v: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}
export async function body(req: Request) {
  try { return await req.json(); } catch { throw new ApiError(400, "json_invalido"); }
}

/**
 * Corpo JSON com teto de tamanho para rotas públicas da loja
 * (Fase 9, etapa 4): payload gigante é recusado antes do parse,
 * com erro genérico. O teto vale para o corpo real lido, não só
 * para o content-length declarado.
 */
export async function bodyWithLimit(
  req: Request, maxBytes = 64 * 1024,
) {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new ApiError(413, "payload_muito_grande",
      "Dados enviados grandes demais. Recarregue e tente de novo.");
  const text = await req.text().catch(() => "");
  if (new TextEncoder().encode(text).length > maxBytes)
    throw new ApiError(413, "payload_muito_grande",
      "Dados enviados grandes demais. Recarregue e tente de novo.");
  try { return JSON.parse(text); }
  catch { throw new ApiError(400, "json_invalido"); }
}

/**
 * IP do visitante para o limite anti-abuso (só o hash é gravado).
 * Sem proxy confiável na frente, x-forwarded-for pode ser
 * forjado — por isso o limite por loja/contato existe junto e o
 * IP nunca é a única barreira (ver relatório da Fase 9).
 */
export function clientIp(req: Request): string | null {
  const forwarded = req.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first.slice(0, 64);
  const real = req.headers.get("x-real-ip")?.trim();
  return real ? real.slice(0, 64) : null;
}
