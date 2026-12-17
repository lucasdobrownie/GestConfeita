import type { NextConfig } from "next";
// pg fora do bundle do servidor (plano A14): driver nativo de
// conexão, carregado em runtime Node — rotas com banco são
// force-dynamic e rodam em runtime nodejs (padrão do Next
// para route handlers; nenhuma rota declara edge).
const nextConfig: NextConfig = { serverExternalPackages: ["@electric-sql/pglite", "pg"] };
export default nextConfig;
