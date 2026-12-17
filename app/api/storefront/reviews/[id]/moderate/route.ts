import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { moderateStorefrontReview }
  from "@/lib/repositories/storefront-reviews";
export const dynamic = "force-dynamic";
// Aprovar/recusar/ocultar avaliação (member+; motivo obrigatório
// para recusar/ocultar).
export async function POST(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await moderateStorefrontReview(
      getDb(), await requireCompanyContext(req), id, await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
