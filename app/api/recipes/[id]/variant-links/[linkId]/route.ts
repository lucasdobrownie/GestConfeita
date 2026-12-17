import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { deleteVariantLink } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function DELETE(
  _req: Request, { params }: { params: Promise<{ id: string; linkId: string }> },
) {
  try {
    const { id, linkId } = await params;
    return json(await deleteVariantLink(getDb(), await requireCompanyContext(_req), id, linkId));
  } catch (e) { return handleError(e); }
}
