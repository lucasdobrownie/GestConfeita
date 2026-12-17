
import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json, paging } from "@/lib/api-helpers";
import { ingredientSchema, parseOrThrow } from "@/lib/validation";
import { listIngredients, saveIngredient } from "@/lib/repositories";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  try { const p = paging(req); return json(await listIngredients(getDb(), devContext(), { q: p.q, page: p.page, pageSize: p.pageSize , categoryId: p.params.get("categoryId") ?? undefined, kind: p.params.get("kind") ?? undefined })); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try { const data = parseOrThrow(ingredientSchema, await body(req)); return json(await saveIngredient(getDb(), devContext(), data), 201); }
  catch (e) { return handleError(e); }
}
