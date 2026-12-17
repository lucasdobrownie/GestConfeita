"use client";
import { useState } from "react";

/** Telas de conta (2.6), mobile-first, padrão cacau/creme. */
const inputCls =
  "w-full rounded-xl border border-[#e5d5c3] bg-white px-3 py-2.5 " +
  "outline-none focus:border-[#c47b3a]";
const labelCls = "block text-sm font-medium mb-1";
const btnCls =
  "w-full rounded-xl bg-[#3b2416] px-4 py-3 font-semibold " +
  "text-[#fff8ef] disabled:opacity-50";

async function post(path: string, body: unknown) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "Erro.");
  return data;
}

function Shell({ title, children }: {
  title: string; children: React.ReactNode;
}) {
  return (
    <main className="mx-auto max-w-md px-4 py-10">
      <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
        GESTCONFEITA
      </p>
      <h1 className="mb-6 text-3xl font-bold">{title}</h1>
      {children}
    </main>
  );
}

export function LoginForm({ next }: { next: string }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Shell title="Entrar">
      <form className="space-y-4" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr("");
        try {
          const d = await post("/api/auth/login", { email, password, next });
          window.location.href = d.next || "/painel";
        } catch (ex) {
          setErr(ex instanceof Error ? ex.message : "Erro.");
          setBusy(false);
        }
      }}>
        <div>
          <label className={labelCls} htmlFor="email">E-mail</label>
          <input id="email" type="email" required autoComplete="email"
            className={inputCls} value={email}
            onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="password">Senha</label>
          <input id="password" type="password" required
            autoComplete="current-password" className={inputCls}
            value={password}
            onChange={(e) => setPassword(e.target.value)} />
        </div>
        {err && <p role="alert" className="text-sm text-red-800">{err}</p>}
        <button className={btnCls} disabled={busy}>
          {busy ? "Entrando…" : "Entrar"}
        </button>
      </form>
      <p className="mt-6 text-sm">
        Ainda não tem conta?{" "}
        <a className="font-semibold underline" href="/cadastro">
          Criar conta</a>
      </p>
      <p className="mt-2 text-sm">
        <a className="underline" href="/recuperar-senha">
          Esqueci minha senha</a>
      </p>
    </Shell>
  );
}

export function SignupForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Shell title="Criar conta">
      <form className="space-y-4" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr(""); setMsg("");
        try {
          await post("/api/auth/cadastro", { email, password });
          setMsg("Conta criada. Verifique seu e-mail para confirmar " +
            "e depois entre para criar sua confeitaria.");
        } catch (ex) {
          setErr(ex instanceof Error ? ex.message : "Erro.");
        } finally { setBusy(false); }
      }}>
        <div>
          <label className={labelCls} htmlFor="email">E-mail</label>
          <input id="email" type="email" required autoComplete="email"
            className={inputCls} value={email}
            onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="password">
            Senha (mínimo 8 caracteres)</label>
          <input id="password" type="password" required minLength={8}
            autoComplete="new-password" className={inputCls}
            value={password}
            onChange={(e) => setPassword(e.target.value)} />
        </div>
        {err && <p role="alert" className="text-sm text-red-800">{err}</p>}
        {msg && <p role="status" className="text-sm">{msg}</p>}
        <button className={btnCls} disabled={busy}>
          {busy ? "Criando…" : "Criar conta"}
        </button>
      </form>
      <p className="mt-6 text-sm">
        Já tem conta?{" "}
        <a className="font-semibold underline" href="/login">Entrar</a>
      </p>
    </Shell>
  );
}

export function RecoverForm() {
  const [email, setEmail] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Shell title="Recuperar senha">
      <form className="space-y-4" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try {
          const d = await post("/api/auth/recuperar", { email });
          setMsg(d.message);
        } catch {
          setMsg("Se o e-mail tiver conta, enviaremos as instruções.");
        } finally { setBusy(false); }
      }}>
        <div>
          <label className={labelCls} htmlFor="email">E-mail</label>
          <input id="email" type="email" required autoComplete="email"
            className={inputCls} value={email}
            onChange={(e) => setEmail(e.target.value)} />
        </div>
        {msg && <p role="status" className="text-sm">{msg}</p>}
        <button className={btnCls} disabled={busy}>
          {busy ? "Enviando…" : "Enviar instruções"}
        </button>
      </form>
      <p className="mt-6 text-sm">
        <a className="underline" href="/login">Voltar para entrar</a>
      </p>
    </Shell>
  );
}

export function AcceptInviteForm({ token }: { token: string }) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Shell title="Convite para uma confeitaria">
      <p className="mb-6 text-sm">
        Entre com o e-mail convidado, confirmado, e aceite para
        fazer parte da equipe. O convite vale por 7 dias e só
        funciona para o e-mail para o qual foi emitido.
      </p>
      {err && <p role="alert" className="mb-4 text-sm text-red-800">{err}</p>}
      <button className={btnCls} disabled={busy} onClick={async () => {
        setBusy(true); setErr("");
        try {
          await post("/api/conta/convites/aceitar", { token });
          window.location.href = "/painel";
        } catch (ex) {
          setErr(ex instanceof Error ? ex.message : "Erro.");
          setBusy(false);
        }
      }}>
        {busy ? "Aceitando…" : "Aceitar convite"}
      </button>
      <p className="mt-6 text-sm">
        Ainda não entrou?{" "}
        <a className="font-semibold underline"
          href={`/login?next=${encodeURIComponent("/convite/" + token)}`}>
          Entrar primeiro</a>
      </p>
    </Shell>
  );
}
