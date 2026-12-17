import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  deleteStorefrontCoupon, saveStorefrontCoupon,
} from "@/lib/repositories/storefront-coupons";
export const dynamic = "force-dynamic";
export async function PUT(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await saveStorefrontCoupon(
      getDb(), await requireCompanyContext(req), await body(req), id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await deleteStorefrontCoupon(
      getDb(), await requireCompanyContext(_req), id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
