import { createHash, randomBytes } from "node:crypto";
import type { Db } from "@/lib/db/client";
import type { AuthUser } from "@/lib/auth/require-user";
import {
  listMemberships, type CompanyContext,
} from "@/lib/auth/company-context";
import { slugify } from "@/lib/domain/units";
import { ApiError } from "@/lib/validation";

/**
 * Superfícies de conta (2.6): empresas do usuário, criação de
 * empresa + primeiro owner, membros e convites próprios.
 * Governança (quem concede/remove papel, último owner) é do
 * banco (035/043/044) — aqui só traduzimos erros e nunca
 * aceitamos papel/empresa como prova vinda do navegador:
 * a empresa do contexto já foi conferida contra membership.
 */

export async function accountOverview(db: Db, user: AuthUser) {
  const companies = await listMemberships(db, user);
  return {
    user: {
      id: user.userId, email: user.email,
      emailConfirmed: user.emailConfirmed,
    },
    companies,
  };
}

export async function createCompany(
  db: Db, user: AuthUser, input: { name: string; slug?: string },
) {
  const name = (input.name ?? "").trim();
  if (name.length < 2 || name.length > 120) {
    throw new ApiError(400, "empresa_invalida",
      "Informe o nome da confeitaria.");
  }
  const slug = slugify(input.slug?.trim() || name);
  if (!slug) {
    throw new ApiError(400, "empresa_invalida",
      "Não foi possível gerar o endereço da loja a partir do nome.");
  }
  try {
    const companyId = await db.asUser(user.identity, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `select app.create_company($1, $2) as id`, [name, slug]);
      return r.rows[0].id;
    });
    return { companyId, name, slug, role: "owner" };
  } catch (e) {
    throw mapDbError(e);
  }
}

export async function listMembers(db: Db, ctx: CompanyContext) {
  return db.asUser(ctx.identity, async (tx) => {
    const r = await tx.query(
      `select * from app.list_company_members($1)`,
      [ctx.companyId]);
    return { members: r.rows, myRole: ctx.role };
  });
}

export async function changeMemberRole(
  db: Db, ctx: CompanyContext,
  input: { userId: string; role: string },
) {
  assertRole(input.role);
  try {
    return await db.asUser(ctx.identity, async (tx) => {
      const r = await tx.query(
        `update public.company_members set role = $3
          where company_id = $1 and user_id = $2
          returning user_id, role`,
        [ctx.companyId, input.userId, input.role]);
      if (!r.rows.length) {
        throw new ApiError(404, "membro_nao_encontrado");
      }
      return r.rows[0];
    });
  } catch (e) { throw mapDbError(e); }
}

export async function removeMember(
  db: Db, ctx: CompanyContext, userId: string,
) {
  try {
    return await db.asUser(ctx.identity, async (tx) => {
      const r = await tx.query(
        `delete from public.company_members
          where company_id = $1 and user_id = $2
          returning user_id`,
        [ctx.companyId, userId]);
      if (!r.rows.length) {
        throw new ApiError(404, "membro_nao_encontrado");
      }
      return { removed: true };
    });
  } catch (e) { throw mapDbError(e); }
}

const ROLES = ["owner", "admin", "member", "viewer"];
function assertRole(role: string) {
  if (!ROLES.includes(role)) {
    throw new ApiError(400, "papel_invalido");
  }
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createInvite(
  db: Db, ctx: CompanyContext,
  input: { email: string; role: string },
) {
  const email = (input.email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new ApiError(400, "email_invalido");
  }
  assertRole(input.role);
  // Token de 32 bytes; só o hash vai ao banco. O token cru só
  // aparece nesta resposta, para o link copiável.
  const token = randomBytes(32).toString("base64url");
  try {
    const invite = await db.asUser(ctx.identity, async (tx) => {
      const r = await tx.query(
        `insert into public.company_invites
           (company_id, email, role, token_hash, invited_by,
            expires_at)
         values ($1, $2, $3, $4, $5, now() + interval '7 days')
         returning id, email, role, expires_at, created_at`,
        [ctx.companyId, email, input.role, hashInviteToken(token),
         ctx.userId]);
      return r.rows[0];
    });
    return { invite, token, path: `/convite/${token}` };
  } catch (e) { throw mapDbError(e); }
}

export async function listInvites(db: Db, ctx: CompanyContext) {
  return db.asUser(ctx.identity, async (tx) => {
    const r = await tx.query(
      `select id, email, role, expires_at, accepted_at,
              revoked_at, created_at
         from public.company_invites
        where company_id = $1
        order by created_at desc limit 100`,
      [ctx.companyId]);
    return { invites: r.rows };
  });
}

export async function revokeInvite(
  db: Db, ctx: CompanyContext, inviteId: string,
) {
  try {
    return await db.asUser(ctx.identity, async (tx) => {
      const r = await tx.query(
        `update public.company_invites set revoked_at = now()
          where company_id = $1 and id = $2
            and accepted_at is null and revoked_at is null
          returning id`,
        [ctx.companyId, inviteId]);
      if (!r.rows.length) {
        throw new ApiError(404, "convite_nao_encontrado");
      }
      return { revoked: true };
    });
  } catch (e) { throw mapDbError(e); }
}

export async function acceptInvite(
  db: Db, user: AuthUser, token: string,
) {
  if (!user.emailConfirmed) {
    throw new ApiError(403, "email_nao_confirmado",
      "Confirme seu e-mail antes de aceitar o convite.");
  }
  try {
    const companyId = await db.asUser(user.identity, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `select app.accept_company_invite($1) as id`,
        [hashInviteToken(token ?? "")]);
      return r.rows[0].id;
    });
    return { companyId };
  } catch (e) { throw mapDbError(e); }
}

function mapDbError(e: unknown): unknown {
  if (e instanceof ApiError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const known: Record<string, [number, string]> = {
    slug_em_uso: [409, "Esse endereço de loja já está em uso."],
    limite_empresas: [409, "Limite de empresas atingido."],
    empresa_invalida: [400, "Dados da empresa inválidos."],
    requer_administrador: [403, "Requer administrador da empresa."],
    somente_proprietario_concede_papel:
      [403, "Somente o proprietário concede esse papel."],
    somente_proprietario_remove_papel:
      [403, "Somente o proprietário remove esse papel."],
    ultimo_proprietario:
      [409, "A empresa precisa de pelo menos um proprietário."],
    convite_exige_email_confirmado:
      [403, "Confirme seu e-mail antes de aceitar o convite."],
    convite_outro_email:
      [403, "Este convite foi emitido para outro e-mail."],
    convite_invalido_ou_expirado:
      [410, "Convite inválido, expirado ou revogado."],
    convite_ja_utilizado: [410, "Este convite já foi utilizado."],
    convite_invalido: [400, "Convite inválido."],
    sem_identidade: [401, "Sessão inválida. Entre novamente."],
  };
  for (const [code, [status, message]] of Object.entries(known)) {
    if (msg.includes(code)) return new ApiError(status, code, message);
  }
  if (/company_invites_pending_unique|duplicate key/.test(msg)) {
    return new ApiError(409, "convite_pendente_existente",
      "Já existe convite pendente para esse e-mail nesta empresa.");
  }
  if (/row-level security|permission denied/i.test(msg)) {
    return new ApiError(403, "sem_permissao",
      "Você não tem permissão para esta ação nesta empresa.");
  }
  return e;
}
