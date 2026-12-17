import { ApiError } from "@/lib/validation";

/**
 * CSRF (plano §2.2): com sessão em cookie, toda mutação exige
 * Origin com host igual ao Host — inclusive rotas públicas da
 * loja. Sem Origin em método mutável: recusa (navegadores
 * modernos sempre enviam Origin em POST/PUT/PATCH/DELETE).
 * GET/HEAD/OPTIONS não mutam e passam.
 */
export function assertSameOrigin(req: Request): void {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return;
  }
  const origin = req.headers.get("origin");
  // Host do header; na ausência (chamada direta em teste), o
  // host da URL — no Next, req.url deriva do Host recebido.
  const host = req.headers.get("host") ?? new URL(req.url).host;
  if (!origin || !host) {
    throw new ApiError(403, "origem_invalida",
      "Requisição recusada por origem não comprovada.");
  }
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new ApiError(403, "origem_invalida",
      "Requisição recusada por origem não comprovada.");
  }
  if (originHost !== host) {
    throw new ApiError(403, "origem_invalida",
      "Requisição recusada por origem não comprovada.");
  }
}
