import { z } from "zod";
import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import { parseOrThrow } from "@/lib/validation";
import { checkCustomerDuplicates } from "@/lib/repositories/customers";
export const dynamic = "force-dynamic";
const schema = z.object({
  document: z.string().trim().max(20).nullable().optional(),
  contacts: z.array(z.object({
    kind: z.enum(["whatsapp", "telefone", "email"]),
    value: z.string().trim().min(3).max(254),
  })).max(20).optional().default([]),
  excludeCustomerId: z.string().uuid().nullable().optional(),
});
// Mostra o cadastro existente antes de criar outro (plano §3.7).
export async function POST(req: Request) {
  try {
    const data = parseOrThrow(schema, await body(req));
    return json(await checkCustomerDuplicates(getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
