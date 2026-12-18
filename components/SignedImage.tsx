"use client";
import { useRef, useState } from "react";
import {
  fetchSignedDownload, fetchStorefrontBatch,
} from "@/components/download-client";

/**
 * Imagem por URL assinada curta (3.5): começa pela rota do
 * servidor (bytes locais em dev/test, redirect assinado no
 * provedor) e, se o carregamento falhar por expiração,
 * renova a emissão uma vez e troca o src. Sem caminho de
 * storage no cliente; renovação negada mantém o erro.
 */
export function SignedImage(props: {
  src: string;
  alt: string;
  className?: string;
  /** Renovação interna (foto da empresa). */
  imageId?: string;
  /** Renovação da vitrine (foto publicada da loja). */
  storefront?: { slug: string; imageId: string };
}) {
  const [src, setSrc] = useState(props.src);
  const renewed = useRef(false);
  async function renew() {
    if (renewed.current) return;
    renewed.current = true;
    try {
      if (props.storefront) {
        const items = await fetchStorefrontBatch(
          props.storefront.slug, [props.storefront.imageId]);
        if (items[0]) setSrc(items[0].url);
      } else if (props.imageId) {
        const issued = await fetchSignedDownload(
          "imagem", props.imageId);
        setSrc(issued.url);
      }
    } catch {
      // Sem renovação autorizada: imagem segue quebrada,
      // nunca um caminho alternativo é tentado.
    }
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={props.alt} className={props.className}
      onError={renew} />
  );
}
