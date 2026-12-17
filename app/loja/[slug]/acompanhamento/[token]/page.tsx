import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/db/client";
import { getStorefrontTrackingWithPayment }
  from "@/lib/repositories/storefront-orders";
import { StorefrontTracking }
  from "@/components/StorefrontTracking";
import { ApiError } from "@/lib/validation";
export const dynamic = "force-dynamic";
// Pagamento/acompanhamento por token (Fase 9, etapa 3): Pix só
// deste pedido, título genérico, fora dos buscadores.
export const metadata: Metadata = {
  title: "Acompanhamento do pedido",
  robots: { index: false, follow: false },
};
export default async function Page({ params }: {
  params: Promise<{ slug: string; token: string }>;
}) {
  const { slug, token } = await params;
  let data: any;
  try {
    data = await getStorefrontTrackingWithPayment(
      getDb(), slug, token);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) notFound();
    throw e;
  }
  return <StorefrontTracking slug={slug} token={token}
    initial={data} />;
}
