import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, isUuid } from "@/lib/api-helpers";
import { ApiError } from "@/lib/validation";
import { exportCustomer } from "@/lib/repositories/customers";
export const dynamic = "force-dynamic";
// Exportação LGPD dos dados do cliente (owner/admin, auditada no servidor).
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(404, "nao_encontrado");
    const data = await exportCustomer(getDb(), await requireCompanyContext(_req), id);
    return new NextResponse(JSON.stringify(data, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition":
          `attachment; filename="cliente-${id}.json"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) { return handleError(e); }
}
