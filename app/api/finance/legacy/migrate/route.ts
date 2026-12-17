import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { body, handleError, json } from "@/lib/api-helpers";
import {
  financeLegacyMigrateSchema, parseOrThrow,
} from "@/lib/validation";
import { migrateLegacyFinance }
  from "@/lib/migration/staging-finance";
export const dynamic = "force-dynamic";
// Migra o staging conferido (owner/admin): aberto vira título,
// pago vira baixa, vínculo com pedido casa com a Fase 5 sem
// duplicar; repetir não duplica.
export async function POST(req: Request) {
  try {
    const raw = await req.text();
    const data = parseOrThrow(financeLegacyMigrateSchema,
      raw ? JSON.parse(raw) : {});
    return json(await migrateLegacyFinance(
      getDb(), await requireCompanyContext(req), data));
  } catch (e) { return handleError(e); }
}
