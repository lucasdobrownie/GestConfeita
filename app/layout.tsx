import "./globals.css";
import type { Metadata, Viewport } from "next";
export const metadata: Metadata = { title: "GestConfeita — núcleo operacional", description: "Produtos, receitas e fichas técnicas, precificação, ingredientes e categorias da sua confeitaria." };
export const viewport: Viewport = { width: "device-width", initialScale: 1 };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="pt-BR"><body>{children}</body></html>;
}
