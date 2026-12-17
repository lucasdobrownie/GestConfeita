import {
  DEV_COMPANY_ID, getDb, type Db, type VerifiedIdentity,
} from "@/lib/db/client";
import { requireUser, type AuthUser } from "@/lib/auth/require-user";
import { assertSameOrigin } from "@/lib/auth/csrf";
import { ApiError } from "@/lib/validation";
import type { Ctx } from "@/lib/repositories";

/**
 * Contexto de empresa (plano §2.2): substitui devContext() nas
 * rotas internas. A empresa ativa é cookie-preferência
 * httpOnly, NÃO prova: a associação é conferida contra
 * company_members a cada requisição. Sem cookie válido: uma
 * empresa → usa; várias → 409 pedindo escolha; nenhuma → 409
 * onboarding, sem ler nada. companyId de payload de rota de
 * negócio nunca é aceito como contexto.
 *
 * development/test: preferência padrão é a empresa dev semeada
 * (se o usuário sintético for membro dela); a conferência de
 * associação acontece igual — nada de atalho sem membership.
 */
export const COMPANY_COOKIE = "gestconfeita_company";

export interface CompanyMembership {
  companyId: string;
  companyName: string;
  slug: string;
  role: string;
}

export interface CompanyContext extends Ctx {
  userId: string;
  identity: VerifiedIdentity;
  email: string | null;
  emailConfirmed: boolean;
  role: string;
  companies: CompanyMembership[];
  dev: boolean;
}

export async function listMemberships(
  db: Db, user: AuthUser,
): Promise<CompanyMembership[]> {
  return db.asUser(user.identity, async (tx) => {
    await tx.query(`select app.ensure_profile()`);
    const r = await tx.query<{
      company_id: string; name: string; slug: string; role: string;
    }>(
      `select m.company_id, c.name, c.slug, m.role
         from public.company_members m
         join public.companies c on c.id = m.company_id
        where m.user_id = app.current_user_id()
          and c.deleted_at is null
        order by c.name`);
    return r.rows.map((row) => ({
      companyId: row.company_id, companyName: row.name,
      slug: row.slug, role: row.role,
    }));
  });
}

function preferredCompanyId(req?: Request): string | null {
  const cookie = req?.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COMPANY_COOKIE) {
      const v = decodeURIComponent(rest.join("=") || "");
      return /^[0-9a-f-]{36}$/i.test(v) ? v : null;
    }
  }
  return null;
}

export async function requireCompanyContext(
  req?: Request,
): Promise<CompanyContext> {
  if (req) assertSameOrigin(req);
  const user = await requireUser();
  const db = getDb();
  const companies = await listMemberships(db, user);
  if (companies.length === 0) {
    throw new ApiError(409, "sem_empresa",
      "Você ainda não pertence a nenhuma empresa. " +
      "Crie a sua confeitaria ou aceite um convite.",
      { companies: [] });
  }
  let preferred = preferredCompanyId(req);
  if (!preferred && user.dev) {
    preferred = process.env.DEV_COMPANY_ID || DEV_COMPANY_ID;
  }
  const chosen = companies.find((c) => c.companyId === preferred)
    ?? (companies.length === 1 ? companies[0] : null);
  if (!chosen) {
    throw new ApiError(409, "escolha_empresa",
      "Escolha a empresa ativa para continuar.",
      { companies });
  }
  return {
    userId: user.userId,
    companyId: chosen.companyId,
    actorKind: "membro",
    identity: user.identity,
    email: user.email,
    emailConfirmed: user.emailConfirmed,
    role: chosen.role,
    companies,
    dev: user.dev,
  };
}
