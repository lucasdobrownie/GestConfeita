import { getDb } from "@/lib/db/client";
import { handleError, json } from "@/lib/api-helpers";
import { listStorefrontWindows }
  from "@/lib/repositories/storefront-checkout";
export const dynamic = "force-dynamic";
// Janelas de retirada/entrega com antecedência, exceções,
// limite por janela e capacidade sob encomenda do carrinho.
export async function GET(req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    const res = json(await listStorefrontWindows(
      getDb(), slug, query));
    res.headers.set("cache-control", "no-store");
    return res;
  } catch (e) { return handleError(e); }
}
