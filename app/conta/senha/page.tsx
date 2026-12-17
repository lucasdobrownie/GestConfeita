import Account from "@/components/Account";
export const dynamic = "force-dynamic";
// Destino do link de recuperação: mesma tela de conta, seção
// de senha. A sessão do reset já veio pelo callback PKCE.
export default function Page() { return <Account />; }
