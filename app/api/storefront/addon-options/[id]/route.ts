import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  deleteStorefrontAddonOption, getStorefrontAdmin,
  saveStorefrontAddonOption,
} from "@/lib/repositories/storefront";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// A opção é editada dentro do seu grupo; o grupo é resolvido no
// servidor a partir da opção (nunca informado pelo navegador).
export async function PUT(req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const admin = await getStorefrontAdmin(getDb(), await requireCompanyContext(req));
    const group = admin.addonGroups.find((g: any) =>
      g.options.some((o: any) => o.id === id));
    if (!group) throw new ApiError(404, "nao_encontrado");
    const res = json(await saveStorefrontAddonOption(
      getDb(), await requireCompanyContext(req), group.id, await body(req), id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function DELETE(_req: Request,
  { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const res = json(await deleteStorefrontAddonOption(
      getDb(), await requireCompanyContext(_req), id));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
