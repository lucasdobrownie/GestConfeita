import { getDb } from "@/lib/db/client";
import { devContext } from "@/lib/context/dev-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  getStorefrontAdmin, saveStorefrontSettings,
} from "@/lib/repositories/storefront";
export const dynamic = "force-dynamic";
// Configurações/publicação da loja (interno). Escrita owner/admin;
// member/viewer leem conforme a matriz (Pix mascarado/ausente).
export async function GET() {
  try {
    const res = json(await getStorefrontAdmin(getDb(), devContext()));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function PUT(req: Request) {
  try {
    const res = json(await saveStorefrontSettings(
      getDb(), devContext(), await body(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
