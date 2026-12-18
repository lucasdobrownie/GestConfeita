/**
 * Etapa 3, subetapa 3.1 — configuração de arquivos fail-closed
 * (plano S17), no mesmo desenho do banco (2.3) e do Auth (2.6):
 * development/test explícitos podem usar disco local atrás da
 * trava; preview/production só com Storage real configurado
 * (URL + chave pública + os três buckets nomeados por ambiente)
 * e recusam sem configuração ou com variável de disco presente
 * — sem fallback silencioso para `storage-dev`. Nenhuma chave
 * service_role no ambiente da aplicação (S5, regra da 2.6).
 * Bucket real ainda não é ligado nesta subetapa (3.2/3.3): a
 * configuração válida libera o adaptador do provedor, que recusa
 * operar até os buckets/políticas existirem — nunca cai para disco.
 */
import { join, resolve } from "node:path";
import type { StorageBucketKind } from "@/lib/storage/types";

export type StorageMode = "development" | "test" | "preview" | "production";
const MODES = ["development", "test", "preview", "production"];

export type StorageConfig =
  | { kind: "local"; mode: "development" | "test"; root: string }
  | {
      kind: "provedor";
      mode: "preview" | "production";
      url: string;
      anonKey: string;
      buckets: Record<StorageBucketKind, string>;
    };

export function resolveStorageMode(
  env: NodeJS.ProcessEnv = process.env,
): StorageMode {
  const declared = env.GESTCONFEITA_ENV;
  if (declared !== undefined && declared !== "") {
    if (MODES.includes(declared)) return declared as StorageMode;
    throw new Error(
      `GestConfeita: GESTCONFEITA_ENV=${declared} desconhecido — ` +
      `valores aceitos: ${MODES.join("|")}. Sem fallback.`);
  }
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
    return env.NODE_ENV;
  }
  throw new Error(
    `GestConfeita: NODE_ENV=${env.NODE_ENV || "(ausente/vazio)"} proibido ` +
    "sem GESTCONFEITA_ENV explícito — disco local de arquivos é " +
    "exclusivo de desenvolvimento/testes e nenhuma variável, sozinha, " +
    "libera produção; sem fallback para o disco de desenvolvimento.");
}

const BUCKET_VARS: Record<StorageBucketKind, string> = {
  "publico": "GESTCONFEITA_STORAGE_BUCKET_PUBLIC",
  "midia-privada": "GESTCONFEITA_STORAGE_BUCKET_MEDIA",
  "anexos-privados": "GESTCONFEITA_STORAGE_BUCKET_ATTACHMENTS",
};
const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{2,62}$/;

export function validateStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): StorageConfig {
  for (const key of [
    "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SERVICE_KEY",
    "SERVICE_ROLE_KEY",
  ]) {
    if (env[key]) {
      throw new Error(
        `GestConfeita: ${key} presente no ambiente da aplicação — ` +
        "chave service_role é proibida aqui (arquivos usam a sessão " +
        "verificada e políticas por empresa, nunca chave mestra).");
    }
  }
  if (env.SUPABASE_STORAGE_BUCKET) {
    throw new Error(
      "GestConfeita: SUPABASE_STORAGE_BUCKET (placeholder de bucket " +
      "único) não é mais aceito — o desenho é de três buckets " +
      "nomeados por ambiente (Etapa 3, S1/S17).");
  }
  const mode = resolveStorageMode(env);
  if (mode === "development" || mode === "test") {
    if (env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
      throw new Error(
        `GestConfeita: modo ${mode} com NODE_ENV=` +
        `${env.NODE_ENV || "(ausente/vazio)"} — disco local exige ` +
        "NODE_ENV=development|test explícito. Sem fallback.");
    }
    return {
      kind: "local", mode,
      root: resolve(env.GESTCONFEITA_STORAGE_DIR
        || join(process.cwd(), "storage-dev")),
    };
  }
  // preview/production: disco é recusado, não ignorado.
  if (env.GESTCONFEITA_STORAGE_DIR) {
    throw new Error(
      "GestConfeita: GESTCONFEITA_STORAGE_DIR presente em " +
      `${mode} — variável de disco não é ignorada, é recusada ` +
      "(sem fallback para disco fora de development/test).");
  }
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error(
      "GestConfeita: NEXT_PUBLIC_SUPABASE_URL/" +
      "NEXT_PUBLIC_SUPABASE_ANON_KEY ausentes em " + mode +
      " — Storage real é obrigatório; sem fallback para disco.");
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch {
    throw new Error("GestConfeita: NEXT_PUBLIC_SUPABASE_URL inválida.");
  }
  const local = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !local) {
    throw new Error(
      "GestConfeita: NEXT_PUBLIC_SUPABASE_URL remota exige https.");
  }
  const buckets = {} as Record<StorageBucketKind, string>;
  for (const [kind, varName] of Object.entries(BUCKET_VARS) as
    [StorageBucketKind, string][]) {
    const name = env[varName];
    if (!name) {
      throw new Error(
        `GestConfeita: ${varName} ausente em ${mode} — os três ` +
        "buckets nomeados por ambiente são obrigatórios; sem " +
        "fallback para disco nem bucket único.");
    }
    if (!BUCKET_NAME.test(name)) {
      throw new Error(
        `GestConfeita: ${varName}=${name} não é nome de bucket válido.`);
    }
    // Buckets separados por ambiente (S17): preview nunca aponta
    // para produção e vice-versa, pelo nome declarado.
    if (mode === "preview" && !name.includes("preview")) {
      throw new Error(
        `GestConfeita: ${varName}=${name} sem "preview" no nome — ` +
        "bucket de preview precisa ser distinto do de produção.");
    }
    if (mode === "production"
      && /(preview|development|test|dev)/.test(name)) {
      throw new Error(
        `GestConfeita: ${varName}=${name} parece bucket de outro ` +
        "ambiente — produção usa buckets próprios.");
    }
    buckets[kind] = name;
  }
  if (new Set(Object.values(buckets)).size !== 3) {
    throw new Error(
      "GestConfeita: os três buckets precisam ser distintos " +
      "(público, mídia privada e anexos privados — S1).");
  }
  return { kind: "provedor", mode, url, anonKey, buckets };
}
