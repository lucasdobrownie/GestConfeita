import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { assertLegacyMultipartAllowed, handleError, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import {
  removeStorefrontLogo, uploadStorefrontLogo,
} from "@/lib/repositories/storefront-reviews";
export const dynamic = "force-dynamic";
// Logo da loja (owner/admin): upload validado por conteúdo.
export async function POST(req: Request) {
  try {
    assertLegacyMultipartAllowed(req, 5 * 1024 * 1024);
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0)
      throw new ApiError(400, "dados_invalidos",
        "Envie a imagem do logo (JPG, PNG ou WebP, até 5 MB).");
    const res = json(await uploadStorefrontLogo(
      getDb(), await requireCompanyContext(req), {
        bytes: new Uint8Array(await file.arrayBuffer()),
        declaredType: file.type,
      }), 201);
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
export async function DELETE(req: Request) {
  try {
    const res = json(await removeStorefrontLogo(
      getDb(), await requireCompanyContext(req)));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
