/**
 * Token de acesso como TRANSPORTE para o Storage (3.4).
 * Autorização continua sendo getUser() validado no servidor
 * (requireCompanyContext); este token só é lido depois dessa
 * validação e repassado ao provedor, onde as políticas de
 * storage.objects conferem de novo. Nunca é chave mestra,
 * nunca autoriza sozinho e nunca é gravado. Em dev/test (sem
 * Auth configurado) devolve null e o adaptador local não
 * precisa dele.
 */
import { validateAuthConfig } from "@/lib/auth/config";
import { createSupabaseServerClient } from "@/lib/auth/supabase";

export async function sessionAccessToken(): Promise<string | null> {
  if (validateAuthConfig().kind !== "supabase") return null;
  const supabase = await createSupabaseServerClient();
  // getSession aqui NÃO autoriza nada: a identidade já foi
  // validada por getUser() na rota; isto é só o transporte.
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}
