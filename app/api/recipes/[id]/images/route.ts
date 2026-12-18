import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { assertLegacyMultipartAllowed, handleError, json } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { addRecipeImage } from "@/lib/repositories/recipes";
import { saveRecipeImageFile, validateImage } from "@/lib/storage/local";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await requireCompanyContext(req);
    assertLegacyMultipartAllowed(req, 5 * 1024 * 1024);
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new ApiError(400, "foto_ausente", "Envie uma foto.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mimeType = validateImage(bytes, file.type);
    const storagePath = saveRecipeImageFile(ctx.companyId, id, bytes, mimeType);
    const row = await addRecipeImage(getDb(), ctx, id, {
      storagePath, altText: String(form.get("altText") ?? ""), mimeType, sizeBytes: bytes.length,
    });
    return json(row, 201);
  } catch (e) { return handleError(e); }
}
