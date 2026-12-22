import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isPlatformAdminUser, requirePlatformAdmin,
} from "../lib/auth/platform-admin";
import { ApiError } from "../lib/validation";

const user = (id: string, dev = false) =>
  ({ userId: id, email: null, emailConfirmed: true, dev,
     identity: undefined as never });

test("admin da plataforma autenticado e configurado no servidor", async () => {
  const id = await requirePlatformAdmin(
    async () => user("admin-1"), "admin-1, outro");
  assert.equal(id.userId, "admin-1");
});

test("admin de empresa e usuário comum são recusados", async () => {
  await assert.rejects(
    requirePlatformAdmin(async () => user("dono-empresa"), "admin-1"),
    (e: unknown) => e instanceof ApiError && e.status === 403);
  assert.equal(isPlatformAdminUser(user("comum"), "admin-1"), false);
});

test("não autenticado recebe 401 da sessão validada", async () => {
  await assert.rejects(
    requirePlatformAdmin(async () => {
      throw new ApiError(401, "nao_autenticado", "Sessão inválida.");
    }, "admin-1"),
    (e: unknown) => e instanceof ApiError && e.status === 401);
});

test("falsificação: sem configuração no servidor, ninguém é admin", () => {
  assert.equal(isPlatformAdminUser(user("admin-1"), undefined), false);
  assert.equal(isPlatformAdminUser(user("admin-1", true), "admin-1"), false);
});
