import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  listStorefrontCoupons, saveStorefrontCoupon,
} from "@/lib/repositories/storefront-coupons";
export const dynamic = "force-dynamic";
// Cupons internos: owner/admin escrevem; member lê o
// operacional; viewer lê só contagens (sem código/valor).
export async function GET(req: Request) {
  try {
    const res = json(await listStorefrontCoupons(
      getDb(), await requireCompanyContext(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function POST(req: Request) {
  try {
    const res = json(await saveStorefrontCoupon(
      getDb(), await requireCompanyContext(req), await body(req)), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
