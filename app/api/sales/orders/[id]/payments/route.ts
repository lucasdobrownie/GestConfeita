import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import {
  assertLegacyMultipartAllowed, body, handleError, isUuid, json,
} from "@/lib/api-helpers";
import {
  ApiError, parseOrThrow, salesPaymentSchema,
} from "@/lib/validation";
import {
  listSalesPayments, registerSalesPayment, type ProofFile,
} from "@/lib/repositories/sales-payments";
export const dynamic = "force-dynamic";
// Pagamentos operacionais da encomenda (etapa 3): lançamento imutável
// e idempotente de sinal/saldo/parcial/reembolso/estorno/retenção/
// crédito, sem gateway. Aceita JSON ou multipart com comprovante
// (campo "file" + campo "data" em JSON).
export async function GET(
  _req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    return json(await listSalesPayments(getDb(), await requireCompanyContext(_req), id));
  } catch (e) { return handleError(e); }
}
export async function POST(
  req: Request, { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isUuid(id)) throw new ApiError(400, "id_invalido");
    const contentType = req.headers.get("content-type") ?? "";
    let data: unknown;
    let proof: ProofFile | null = null;
    if (contentType.includes("multipart/form-data")) {
      assertLegacyMultipartAllowed(req, 10 * 1024 * 1024);
      const form = await req.formData();
      const raw = form.get("data");
      if (typeof raw !== "string") {
        throw new ApiError(400, "dados_invalidos",
          "Envie o campo data (JSON do pagamento).");
      }
      try { data = JSON.parse(raw); } catch {
        throw new ApiError(400, "json_invalido");
      }
      const file = form.get("file");
      if (file instanceof File && file.size > 0) {
        proof = {
          bytes: new Uint8Array(await file.arrayBuffer()),
          declaredType: file.type,
          originalName: file.name,
        };
      }
    } else {
      data = await body(req);
    }
    const input = parseOrThrow(salesPaymentSchema, data);
    const result = await registerSalesPayment(
      getDb(), await requireCompanyContext(req), id, input, proof);
    return json(result, result.replayed ? 200 : 201);
  } catch (e) { return handleError(e); }
}
