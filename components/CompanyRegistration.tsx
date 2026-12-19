"use client";
import { useState } from "react";
import { availablePlans, prepareRegistration } from "@/lib/domain/registration";
import { TRIAL_DAYS } from "@/lib/domain/subscription";

/**
 * Cadastro controlado de empresa (Etapa 7).
 * Valida pelas regras de domínio, sem duplicar regra comercial.
 * Sem persistência autorizada: confirma dados preparados e
 * aguarda ativação — nunca apresenta cadastro como concluído.
 */
export function CompanyRegistration() {
  const plans = availablePlans();
  const [form, setForm] = useState({
    companyName: "", ownerName: "", ownerEmail: "",
    planId: plans[0]?.id ?? "essencial",
  });
  const [errors, setErrors] = useState<string[]>([]);
  const [prepared, setPrepared] = useState<string | null>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const result = prepareRegistration(form, new Date());
    if (!result.ok) { setErrors(result.errors); setPrepared(null); return; }
    setErrors([]);
    const r = result.registration;
    setPrepared(
      `${r.companyName} · responsável ${r.ownerName} (${r.ownerEmail}) · ` +
      `plano ${r.subscription.planId} · teste gratuito de ${TRIAL_DAYS} dias ` +
      `até ${r.subscription.currentPeriodEndsAt?.toLocaleDateString("pt-BR")}. ` +
      `Cadastro preparado e aguardando ativação da persistência — ` +
      `nenhum dado foi salvo ainda e nenhuma cobrança será feita.`,
    );
  }

  const field = "w-full rounded-xl border border-[#e5d5c0] bg-white px-4 py-3";
  return (
    <main className="mx-auto w-full max-w-xl px-4 py-10">
      <h1 className="text-3xl font-bold">Comece no GestConfeita</h1>
      <p className="mt-2">
        Teste gratuito de {TRIAL_DAYS} dias, sem cartão. Depois do teste,
        a assinatura é mensal por cartão de crédito, com 3 dias de tolerância.
      </p>
      <form onSubmit={submit} className="mt-6 flex flex-col gap-4" noValidate>
        <label>Nome da empresa
          <input className={field} value={form.companyName}
            onChange={(e) => setForm({ ...form, companyName: e.target.value })} />
        </label>
        <label>Seu nome (responsável)
          <input className={field} value={form.ownerName}
            onChange={(e) => setForm({ ...form, ownerName: e.target.value })} />
        </label>
        <label>E-mail do responsável
          <input className={field} type="email" value={form.ownerEmail}
            onChange={(e) => setForm({ ...form, ownerEmail: e.target.value })} />
        </label>
        <fieldset className="flex flex-col gap-2">
          <legend className="font-semibold">Plano após o teste</legend>
          {plans.map((p) => (
            <label key={p.id} className="flex items-center gap-3 rounded-xl border border-[#e5d5c0] bg-white px-4 py-3">
              <input type="radio" name="plan" value={p.id}
                checked={form.planId === p.id}
                onChange={() => setForm({ ...form, planId: p.id })} />
              <span>{p.name} — R$ {(p.priceCents / 100).toFixed(2).replace(".", ",")}/mês</span>
            </label>
          ))}
        </fieldset>
        {errors.length > 0 && (
          <ul role="alert" className="rounded-xl bg-red-50 px-4 py-3 text-red-800">
            {errors.map((err) => <li key={err}>{err}</li>)}
          </ul>
        )}
        {prepared && (
          <p role="status" className="rounded-xl bg-green-50 px-4 py-3 text-green-900">
            {prepared}
          </p>
        )}
        <button type="submit"
          className="rounded-xl bg-[#c47b3a] px-4 py-3 font-semibold text-white">
          Preparar cadastro e teste gratuito
        </button>
      </form>
    </main>
  );
}
