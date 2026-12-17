import { getDb } from "@/lib/db/client";
import { handleError, json } from "@/lib/api-helpers";
import { getStorefrontShare }
  from "@/lib/repositories/storefront-orders";
export const dynamic = "force-dynamic";
// Compartilhamento: link copiável + mensagem pronta com nome,
// preço vigente e link, montados no servidor. Quem envia é a
// pessoa (WhatsApp/Instagram); nenhum envio automático.
export async function GET(req: Request,
  { params }: { params: Promise<{ slug: string }> }) {
  try {
    const { slug } = await params;
    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    return json(await getStorefrontShare(getDb(), slug, query,
      { baseUrl: url.origin }));
  } catch (e) { return handleError(e); }
}
