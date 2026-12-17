import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { variantLinkSchema, parseOrThrow } from "@/lib/validation";
import { saveVariantLink } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const data = parseOrThrow(variantLinkSchema, await body(req));
    return json(await saveVariantLink(getDb(), devContext(), id, data), 201);
  } catch (e) { return handleError(e); }
}
