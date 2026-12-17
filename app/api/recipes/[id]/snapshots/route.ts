import { getDb } from "@/lib/db/client";
import { requireCompanyContext } from "@/lib/auth/company-context";
import { handleError, json } from "@/lib/api-helpers";
import { snapshotSchema, parseOrThrow } from "@/lib/validation";
import { createSnapshot, listSnapshots } from "@/lib/repositories/recipes";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try { const { id } = await params; return json(await listSnapshots(getDb(), await requireCompanyContext(_req), id)); }
  catch (e) { return handleError(e); }
}
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await req.json().catch(() => ({}));
    const data = parseOrThrow(snapshotSchema, raw ?? {});
    return json(await createSnapshot(getDb(), await requireCompanyContext(req), id, data), 201);
  } catch (e) { return handleError(e); }
}
