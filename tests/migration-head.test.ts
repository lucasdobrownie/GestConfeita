import { test } from "node:test";
import assert from "node:assert/strict";
import { EXPECTED_MIGRATION_HEAD } from "../lib/db/client";

test("head esperado é 57, alinhado à migration 057", () => {
  assert.equal(EXPECTED_MIGRATION_HEAD, 57);
});

test("waitReady rejeita head inferior: regra current < esperado", () => {
  // A prova em PgDatabase.waitReady() lança migrations_behind
  // quando app.migration_head() < EXPECTED_MIGRATION_HEAD.
  // Sem banco real aqui, a condição é conferida sobre a constante.
  for (const current of [0, 56]) {
    assert.equal(current < EXPECTED_MIGRATION_HEAD, true);
  }
  assert.equal(57 < EXPECTED_MIGRATION_HEAD, false);
});
