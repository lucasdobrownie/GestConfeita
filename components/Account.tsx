"use client";
import { useCallback, useEffect, useState } from "react";

/** Conta (2.6): empresas, criação, membros e convites. */
const inputCls =
  "w-full rounded-xl border border-[#e5d5c3] bg-white px-3 py-2.5 " +
  "outline-none focus:border-[#c47b3a]";
const labelCls = "block text-sm font-medium mb-1";
const btnCls =
  "rounded-xl bg-[#3b2416] px-4 py-2.5 font-semibold " +
  "text-[#fff8ef] disabled:opacity-50";
const ghostCls =
  "rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm";

async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, {
    headers: { "content-type": "application/json" }, ...init,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "Erro.");
  return data;
}
const ROLE_LABEL: Record<string, string> = {
  owner: "Proprietário", admin: "Administrador",
  member: "Equipe", viewer: "Somente leitura",
};

export default function Account() {
  const [overview, setOverview] = useState<any>(null);
  const [members, setMembers] = useState<any[]>([]);
  const [invites, setInvites] = useState<any[]>([]);
  const [name, setName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [inviteLink, setInviteLink] = useState("");
  const [password, setPassword] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try {
      setOverview(await api("/api/conta/empresas"));
      const m = await api("/api/conta/membros").catch(() => null);
      setMembers(m?.members ?? []);
      const i = await api("/api/conta/convites").catch(() => null);
      setInvites(i?.invites ?? []);
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Erro.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<string>) => {
    setErr(""); setMsg("");
    try { setMsg(await fn()); await load(); }
    catch (ex) { setErr(ex instanceof Error ? ex.message : "Erro."); }
  };

  return (
    <main className="mx-auto max-w-3xl px-4 pb-24">
      <header className="py-5">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · CONTA
        </p>
        <h1 className="text-3xl font-bold">Minha conta</h1>
        <p className="text-sm opacity-70">
          {overview?.user?.email ?? "Carregando…"}
          {overview && !overview.user.emailConfirmed
            ? " · e-mail ainda não confirmado" : ""}
        </p>
      </header>
      {err && <p role="alert" className="mb-4 text-sm text-red-800">{err}</p>}
      {msg && <p role="status" className="mb-4 text-sm">{msg}</p>}

      <section className="mb-8">
        <h2 className="mb-3 text-xl font-bold">Suas confeitarias</h2>
        {(overview?.companies ?? []).length === 0 && (
          <p className="mb-3 text-sm">
            Você ainda não pertence a nenhuma empresa. Crie a sua
            abaixo ou aceite um convite.
          </p>
        )}
        <ul className="space-y-2">
          {(overview?.companies ?? []).map((c: any) => (
            <li key={c.companyId}
              className="flex items-center justify-between gap-3 rounded-xl bg-white p-3">
              <span>
                <strong>{c.companyName}</strong>{" "}
                <span className="text-sm opacity-70">
                  {ROLE_LABEL[c.role] ?? c.role}</span>
              </span>
              <button className={ghostCls} onClick={() => act(async () => {
                await api("/api/conta/empresa-ativa", {
                  method: "POST",
                  body: JSON.stringify({ companyId: c.companyId }),
                });
                return `Empresa ativa: ${c.companyName}.`;
              })}>Usar esta</button>
            </li>
          ))}
        </ul>
        <form className="mt-4 flex gap-2" onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            const d = await api("/api/conta/empresas", {
              method: "POST", body: JSON.stringify({ name }),
            });
            setName("");
            return `Confeitaria criada: ${d.name} (/${d.slug}).`;
          });
        }}>
          <div className="flex-1">
            <label className={labelCls} htmlFor="company-name">
              Nova confeitaria</label>
            <input id="company-name" className={inputCls} value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Nome da confeitaria" required />
          </div>
          <button className={`${btnCls} self-end`}>Criar</button>
        </form>
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-xl font-bold">Equipe da empresa ativa</h2>
        <ul className="space-y-2">
          {members.map((m: any) => (
            <li key={m.user_id}
              className="flex flex-wrap items-center gap-2 rounded-xl bg-white p-3">
              <span className="flex-1">
                {m.display_name || m.email}{" "}
                <span className="text-sm opacity-70">{m.email}</span>
              </span>
              <select aria-label="Papel" className={ghostCls}
                value={m.role} onChange={(e) => act(async () => {
                  await api("/api/conta/membros", {
                    method: "PUT",
                    body: JSON.stringify({
                      userId: m.user_id, role: e.target.value }),
                  });
                  return "Papel atualizado.";
                })}>
                {Object.entries(ROLE_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </select>
              <button className={ghostCls} onClick={() => act(async () => {
                await api(`/api/conta/membros?userId=${m.user_id}`,
                  { method: "DELETE" });
                return "Membro removido.";
              })}>Remover</button>
            </li>
          ))}
        </ul>
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-xl font-bold">Convites</h2>
        <form className="flex flex-wrap gap-2" onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            const d = await api("/api/conta/convites", {
              method: "POST",
              body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
            });
            setInviteLink(window.location.origin + d.path);
            setInviteEmail("");
            return "Convite criado. Envie o link abaixo para a pessoa " +
              "(vale 7 dias, só para esse e-mail).";
          });
        }}>
          <div className="min-w-52 flex-1">
            <label className={labelCls} htmlFor="invite-email">
              E-mail da pessoa</label>
            <input id="invite-email" type="email" required
              className={inputCls} value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="invite-role">Papel</label>
            <select id="invite-role" className={inputCls}
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value)}>
              {Object.entries(ROLE_LABEL).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </select>
          </div>
          <button className={`${btnCls} self-end`}>Convidar</button>
        </form>
        {inviteLink && (
          <p className="mt-3 break-all rounded-xl bg-white p-3 text-sm">
            {inviteLink}
          </p>
        )}
        <ul className="mt-4 space-y-2">
          {invites.map((i: any) => (
            <li key={i.id}
              className="flex flex-wrap items-center gap-2 rounded-xl bg-white p-3 text-sm">
              <span className="flex-1">
                {i.email} · {ROLE_LABEL[i.role] ?? i.role} ·{" "}
                {i.accepted_at ? "aceito"
                  : i.revoked_at ? "revogado" : "pendente"}
              </span>
              {!i.accepted_at && !i.revoked_at && (
                <button className={ghostCls} onClick={() => act(async () => {
                  await api(`/api/conta/convites?id=${i.id}`,
                    { method: "DELETE" });
                  return "Convite revogado.";
                })}>Revogar</button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-xl font-bold">Senha</h2>
        <form className="flex gap-2" onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await api("/api/auth/senha", {
              method: "POST", body: JSON.stringify({ password }),
            });
            setPassword("");
            return "Senha trocada. Outras sessões foram encerradas.";
          });
        }}>
          <div className="flex-1">
            <label className={labelCls} htmlFor="new-password">
              Nova senha</label>
            <input id="new-password" type="password" minLength={8}
              autoComplete="new-password" className={inputCls}
              value={password}
              onChange={(e) => setPassword(e.target.value)} required />
          </div>
          <button className={`${btnCls} self-end`}>Trocar</button>
        </form>
      </section>

      <button className={ghostCls} onClick={async () => {
        await api("/api/auth/logout", {
          method: "POST", body: JSON.stringify({}),
        }).catch(() => null);
        window.location.href = "/login";
      }}>Sair</button>
    </main>
  );
}
