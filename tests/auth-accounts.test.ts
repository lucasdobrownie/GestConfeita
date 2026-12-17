import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Database, sealVerifiedIdentity } from "../lib/db/client";
import {
  safeNextPath, validateAuthConfig,
} from "../lib/auth/config";
import { requireUserWith, type AuthUser } from "../lib/auth/require-user";
import { assertSameOrigin } from "../lib/auth/csrf";
import {
  acceptInvite, createCompany, createInvite, listMembers,
  revokeInvite,
} from "../lib/repositories/account";
import type { CompanyContext } from "../lib/auth/company-context";

// Etapa 2, subetapa 2.6 — Auth e superfícies de conta.
// Provedor FALSO de teste, claramente rotulado: só exercita o
// núcleo requireUserWith (getUser valida; getSession não é
// chamado). JWT/e-mail/cookies reais do provedor seguem
// pendentes de prova em projeto descartável do provedor —
// nada aqui simula sucesso em produção.

process.env.GESTCONFEITA_SEED_DEV = "0";
const ownerA = "a1111111-1111-4111-8111-111111111111";
const invitee = "c2222222-2222-4222-8222-222222222222";
const stranger = "d3333333-3333-4333-8333-333333333333";

let db: Database;
const userOf = (id: string, email: string, confirmed = true): AuthUser => ({
  identity: sealVerifiedIdentity(id, { email, emailVerified: confirmed }),
  userId: id, email, emailConfirmed: confirmed, dev: false,
});
const ctxOf = (u: AuthUser, companyId: string, role: string): CompanyContext => ({
  userId: u.userId, companyId, actorKind: "membro",
  identity: u.identity, email: u.email,
  emailConfirmed: u.emailConfirmed, role, companies: [], dev: false,
});

before(async () => { db = new Database(); await db.waitReady(); });
after(async () => { await db.close(); });

test("config: preview/production sem Auth recusam; service_role recusada", () => {
  const env = (v: Record<string, string>) =>
    v as unknown as NodeJS.ProcessEnv;
  assert.throws(() => validateAuthConfig(env({
    GESTCONFEITA_ENV: "production", NODE_ENV: "production",
  })), /Auth real é obrigatório/);
  assert.throws(() => validateAuthConfig(env({
    GESTCONFEITA_ENV: "production", NODE_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "publica",
    SUPABASE_SERVICE_ROLE_KEY: "segredo",
  })), /service_role.*proibida/);
  assert.equal(validateAuthConfig(env({
    GESTCONFEITA_ENV: "production", NODE_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "publica",
  })).kind, "supabase");
  assert.equal(validateAuthConfig(env({
    NODE_ENV: "test",
  })).kind, "dev");
  assert.throws(() => validateAuthConfig(env({
    GESTCONFEITA_ENV: "development", NODE_ENV: "production",
  })), /explícito/);
});

test("safeNextPath: só path interno", () => {
  assert.equal(safeNextPath("/conta"), "/conta");
  assert.equal(safeNextPath("https://evil.example"), "/painel");
  assert.equal(safeNextPath("//evil.example"), "/painel");
  assert.equal(safeNextPath(null), "/painel");
});

test("requireUserWith: getUser valida; sem usuário = 401", async () => {
  const fake = (user: unknown) => ({
    auth: { getUser: async () => ({ data: { user }, error: null }) },
  });
  const u = await requireUserWith(fake({
    id: ownerA, email: "dona@example.com",
    email_confirmed_at: "2026-12-17T00:00:00Z",
  }) as never);
  assert.equal(u.userId, ownerA);
  assert.equal(u.emailConfirmed, true);
  await assert.rejects(
    () => requireUserWith(fake(null) as never),
    (e: any) => e.status === 401);
});

test("CSRF: mutação exige Origin do mesmo host", () => {
  const post = (headers: Record<string, string>) =>
    new Request("http://localhost:3000/api/conta/empresas", {
      method: "POST", headers });
  assert.doesNotThrow(() => assertSameOrigin(post({
    origin: "http://localhost:3000", host: "localhost:3000" })));
  assert.throws(() => assertSameOrigin(post({
    origin: "https://evil.example", host: "localhost:3000" })),
    (e: any) => e.status === 403);
  assert.throws(() => assertSameOrigin(post({
    host: "localhost:3000" })), (e: any) => e.status === 403);
  assert.doesNotThrow(() => assertSameOrigin(
    new Request("http://localhost:3000/api/x")));
});

test("conta: criar empresa, convidar, aceitar; estranho não entra", async () => {
  const owner = userOf(ownerA, "dona-a@example.com");
  const created = await createCompany(db, owner,
    { name: "Doces da Ana Teste" });
  assert.equal(created.role, "owner");
  const ctx = ctxOf(owner, created.companyId, "owner");

  // Convite guarda só hash; token cru só na resposta.
  const { invite, token } = await createInvite(db, ctx,
    { email: "Equipe@Example.com", role: "member" });
  const rows = (await db.adminQuery(
    `select token_hash from public.company_invites where id=$1`,
    [(invite as any).id])).rows as any[];
  assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(rows[0].token_hash, token);

  // E-mail errado / não confirmado não aceita.
  await assert.rejects(
    () => acceptInvite(db, userOf(stranger, "outro@example.com"), token),
    (e: any) => e.code === "convite_outro_email");
  await assert.rejects(
    () => acceptInvite(db,
      userOf(invitee, "equipe@example.com", false), token),
    (e: any) => e.code === "email_nao_confirmado");

  const accepted = await acceptInvite(db,
    userOf(invitee, "equipe@example.com"), token);
  assert.equal(accepted.companyId, created.companyId);
  // Idempotente para o mesmo usuário; papel de member.
  await acceptInvite(db, userOf(invitee, "equipe@example.com"), token);
  const { members } = await listMembers(db, ctx);
  const m = (members as any[]).find((x) => x.user_id === invitee);
  assert.equal(m.role, "member");

  // Member não convida (policy owner/admin) nem concede owner.
  const memberCtx = ctxOf(
    userOf(invitee, "equipe@example.com"), created.companyId, "member");
  await assert.rejects(
    () => createInvite(db, memberCtx,
      { email: "x@example.com", role: "viewer" }),
    (e: any) => e.status === 403);

  // Revogar impede aceite.
  const second = await createInvite(db, ctx,
    { email: "segunda@example.com", role: "viewer" });
  await revokeInvite(db, ctx, (second.invite as any).id);
  await assert.rejects(
    () => acceptInvite(db,
      userOf(stranger, "segunda@example.com"), second.token),
    (e: any) => e.code === "convite_invalido_ou_expirado");
});
