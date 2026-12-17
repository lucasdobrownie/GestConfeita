"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ModuleNav, api, inputCls, labelCls } from "@/components/Nav";

/**
 * Tela do assistente (Fase 10, etapas 1–4): estados
 * desligado / não configurado / modo de teste com selo
 * visível, conversa com consultas citadas, histórico privado
 * com exclusão, perguntas sugeridas por papel e cartões de
 * rascunho (texto para cliente, descrição, preço, compras,
 * resposta a avaliação) com editar/aprovar e aplicar/
 * descartar. Rascunho nunca executa sozinho: aprovar leva ao
 * fluxo existente da área, que revalida tudo; desatualizado
 * é sinalizado e não aplicado.
 */

interface SettingsView {
  settings: {
    isEnabled: boolean;
    testMode: boolean;
    monthlyCallQuota: number | null;
    monthlyTokenQuota: number | null;
    maxQuestionChars: number;
    maxMessagesPerConversation: number;
    maxTokensPerCall: number | null;
    historyRetentionDays: number | null;
  };
  isDefault: boolean;
  role: string;
  timezone: string;
  permissions: {
    operacional: boolean;
    comercial: boolean;
    financeiro: boolean;
    nomesCliente: boolean;
    canConfigure: boolean;
    canUseAssistant: boolean;
    canCreateDrafts?: boolean;
  };
  provider: {
    configured: boolean;
    kind: string;
    model: string | null;
    message: string;
  };
  suggestedQuestions: { text: string; sensitivity: string }[];
}

interface Conversation {
  id: string;
  title: string;
  messageCount?: number;
  updatedAt: string | null;
}

interface Message {
  id: string;
  role: "usuario" | "assistente" | "ferramenta";
  content: string;
  masked?: boolean;
  envelopes?: any[];
  provider?: string | null;
  model?: string | null;
  createdAt: string | null;
}

interface Draft {
  id: string;
  kind: string;
  kindLabel: string;
  destino: string;
  papelDestino: string;
  title: string;
  content: string;
  masked?: boolean;
  source?: any;
  envelopes?: any[];
  status: string;
  approvedBy?: string | null;
  appliedBy?: string | null;
  appliedReference?: string | null;
  expiresAt?: string | null;
  desatualizado?: boolean;
  motivosDesatualizado?: string[];
  createdAt: string | null;
}

const DRAFT_KINDS = [
  { kind: "texto_cliente", label: "Texto para cliente" },
  { kind: "descricao", label: "Descrição de produto/loja" },
  { kind: "preco", label: "Ajuste de preço" },
  { kind: "compras", label: "Lista de compras" },
  { kind: "resposta_avaliacao", label: "Resposta a avaliação" },
];

const DRAFT_STATUS_LABEL: Record<string, string> = {
  pendente: "Pendente de aprovação",
  aprovado: "Aprovado (ainda não aplicado)",
  descartado: "Descartado",
  aplicado: "Aplicado",
  expirado: "Expirado",
};

interface UsageView {
  periodStart: string;
  usage: {
    callsUsed: number;
    tokensUsed: number;
    callsRemaining: number;
    tokensRemaining: number;
    percent: number;
    estimatedCostCents: number;
    costLabel: string;
    draftsGeneratedInPeriod?: number;
  };
  settings: {
    monthlyCallQuota: number; monthlyTokenQuota: number;
    historyRetentionDays?: number;
  };
  alerts?: { type: string; title: string; body: string | null }[];
}

const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `pergunta-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function citationLine(envelope: any): string {
  const parts = [`Fonte: ${envelope?.fonte?.rotulo ?? "consulta"}`];
  if (envelope?.periodo?.rotulo) parts.push(envelope.periodo.rotulo);
  if (envelope?.timezone) parts.push(envelope.timezone);
  if (envelope?.asOf) {
    parts.push(`gerado em ${new Intl.DateTimeFormat("pt-BR", {
      timeZone: envelope.timezone,
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit",
    }).format(new Date(envelope.asOf))}`);
  }
  if (envelope?.cobertura?.truncado) {
    parts.push(
      `lista truncada em ${envelope.cobertura.limite
        ?? envelope.cobertura.linhas}`);
  }
  return parts.join(" · ");
}

export function Assistant() {
  const [view, setView] = useState<SettingsView | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [usage, setUsage] = useState<UsageView | null>(null);
  const [form, setForm] = useState<Record<string, any>>({});
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [draftKind, setDraftKind] = useState("compras");
  const [draftForm, setDraftForm] =
    useState<Record<string, any>>({ objetivo: "cobranca_gentil" });
  const [draftOptions, setDraftOptions] =
    useState<Record<string, any[]>>({});
  const [draftEdits, setDraftEdits] =
    useState<Record<string, string>>({});
  const [draftBusy, setDraftBusy] = useState("");
  const [applyResults, setApplyResults] =
    useState<Record<string, any>>({});
  const bottomRef = useRef<HTMLDivElement>(null);

  const loadConversations = useCallback(async () => {
    const data = await api("/api/assistente/conversas");
    setConversations(data.items ?? []);
  }, []);

  const loadDrafts = useCallback(async () => {
    try {
      const data = await api("/api/assistente/rascunhos");
      setDrafts(data.items ?? []);
    } catch { setDrafts([]); }
  }, []);

  // Opções dos seletores vêm das telas existentes (produto,
  // cliente, encomenda, avaliação); o servidor confere o ID
  // dentro da empresa de qualquer forma.
  const loadDraftOptions = useCallback(async (kind: string) => {
    const wanted: Record<string, string> = {
      texto_cliente: "clientes",
      descricao: "produtos",
      preco: "produtos",
      resposta_avaliacao: "avaliacoes",
    };
    const key = wanted[kind];
    if (!key || draftOptions[key]) return;
    try {
      if (key === "clientes") {
        const [clientes, encomendas] = await Promise.all([
          api("/api/customers?pageSize=100"),
          api("/api/sales/orders?pageSize=100"),
        ]);
        setDraftOptions((prev) => ({
          ...prev,
          clientes: clientes.items ?? [],
          encomendas: encomendas.items ?? [],
        }));
      } else if (key === "produtos") {
        const produtos = await api("/api/products?pageSize=100");
        setDraftOptions((prev) => ({
          ...prev, produtos: produtos.items ?? [],
        }));
      } else if (key === "avaliacoes") {
        const avaliacoes = await api("/api/storefront/reviews");
        setDraftOptions((prev) => ({
          ...prev, avaliacoes: avaliacoes.items ?? [],
        }));
      }
    } catch { /* seletor vazio: servidor recusa sem alvo */ }
  }, [draftOptions]);

  const loadUsage = useCallback(async (canConfigure: boolean) => {
    if (!canConfigure) { setUsage(null); return; }
    try {
      setUsage(await api("/api/assistente/uso"));
    } catch { setUsage(null); }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data: SettingsView =
        await api("/api/assistente/configuracoes");
      setView(data);
      setForm({ ...data.settings });
      await loadConversations();
      await loadDrafts();
      await loadUsage(data.permissions.canConfigure);
    } catch (e: any) {
      setError(e.message || "Não foi possível carregar o assistente.");
    } finally {
      setLoading(false);
    }
  }, [loadConversations, loadDrafts, loadUsage]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  const openConversation = async (id: string) => {
    setError("");
    try {
      const data = await api(`/api/assistente/conversas/${id}`);
      setActiveId(id);
      setMessages(data.messages ?? []);
    } catch (e: any) {
      setError(e.message || "Não foi possível abrir a conversa.");
    }
  };

  const newConversation = () => {
    setActiveId(null);
    setMessages([]);
    setQuestion("");
    setNotice("");
  };

  const deleteConversation = async (id: string) => {
    if (!window.confirm(
      "Excluir esta conversa e todo o histórico dela?")) return;
    setError("");
    try {
      await api(`/api/assistente/conversas/${id}`,
        { method: "DELETE" });
      if (activeId === id) newConversation();
      await loadConversations();
      setNotice("Conversa excluída.");
    } catch (e: any) {
      setError(e.message || "Não foi possível excluir a conversa.");
    }
  };

  const ask = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError("");
    setNotice("");
    const optimistic: Message = {
      id: `temp-${Date.now()}`,
      role: "usuario",
      content: trimmed,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setQuestion("");
    try {
      const data = await api("/api/assistente/mensagens", {
        method: "POST",
        body: JSON.stringify({
          question: trimmed,
          idempotencyKey: newKey(),
          conversationId: activeId,
        }),
      });
      setActiveId(data.conversation.id);
      setMessages((prev) => [
        ...prev.filter((m) => m.id !== optimistic.id),
        data.userMessage,
        data.assistantMessage,
      ]);
      await loadConversations();
      if (view) await loadUsage(view.permissions.canConfigure);
    } catch (e: any) {
      setMessages((prev) =>
        prev.filter((m) => m.id !== optimistic.id));
      setQuestion(trimmed);
      setError(e.message || "Não foi possível enviar a pergunta.");
    } finally {
      setSending(false);
    }
  };

  const generateDraft = async () => {
    if (draftBusy) return;
    setDraftBusy("gerar");
    setError("");
    setNotice("");
    try {
      const payload: Record<string, any> = {
        kind: draftKind,
        idempotencyKey: newKey(),
        conversationId: activeId,
      };
      if (draftKind === "texto_cliente") {
        payload.objetivo = draftForm.objetivo;
        if (draftForm.clienteId) {
          payload.clienteId = draftForm.clienteId;
        }
        if (draftForm.encomendaId) {
          payload.encomendaId = draftForm.encomendaId;
        }
      } else if (draftKind === "descricao") {
        if (draftForm.loja) payload.loja = true;
        else if (draftForm.produtoId) {
          payload.produtoId = draftForm.produtoId;
        }
      } else if (draftKind === "preco") {
        if (draftForm.variacaoId) {
          payload.variacaoId = draftForm.variacaoId;
        }
        if (draftForm.markupPct !== undefined
            && draftForm.markupPct !== "") {
          payload.markupPct = Number(draftForm.markupPct);
        }
      } else if (draftKind === "resposta_avaliacao") {
        if (draftForm.avaliacaoId) {
          payload.avaliacaoId = draftForm.avaliacaoId;
        }
      }
      const data = await api("/api/assistente/rascunhos", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setNotice(
        "Rascunho gerado e pendente de aprovação — nada foi "
        + "aplicado.");
      await loadDrafts();
      if (activeId) await openConversation(activeId);
      void data;
    } catch (e: any) {
      setError(e.message || "Não foi possível gerar o rascunho.");
    } finally {
      setDraftBusy("");
    }
  };

  const editDraft = async (draft: Draft) => {
    const content = draftEdits[draft.id];
    if (content === undefined || draftBusy) return;
    setDraftBusy(draft.id);
    setError("");
    setNotice("");
    try {
      await api(`/api/assistente/rascunhos/${draft.id}`, {
        method: "PATCH",
        body: JSON.stringify({ content }),
      });
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[draft.id];
        return next;
      });
      setNotice("Rascunho editado (continua pendente).");
      await loadDrafts();
    } catch (e: any) {
      setError(e.message || "Não foi possível editar.");
    } finally {
      setDraftBusy("");
    }
  };

  const applyDraft = async (draft: Draft) => {
    if (draftBusy) return;
    if (!window.confirm(
      `Aprovar e aplicar este rascunho pelo fluxo existente?\n\n`
      + `${draft.title}\nDestino: ${draft.destino}`)) return;
    setDraftBusy(draft.id);
    setError("");
    setNotice("");
    try {
      const data = await api(
        `/api/assistente/rascunhos/${draft.id}/aplicar`, {
          method: "POST",
          body: JSON.stringify({
            confirm: true, idempotencyKey: newKey(),
          }),
        });
      setApplyResults((prev) => ({
        ...prev, [draft.id]: data.resultado,
      }));
      setNotice(data.replayed
        ? "Este rascunho já estava aplicado; nada foi "
          + "duplicado."
        : "Rascunho aprovado e aplicado pelo fluxo da área.");
      await loadDrafts();
    } catch (e: any) {
      setError(e.message
        || "Não foi possível aplicar o rascunho.");
      await loadDrafts();
    } finally {
      setDraftBusy("");
    }
  };

  const discardDraft = async (draft: Draft) => {
    if (draftBusy) return;
    if (!window.confirm(
      "Descartar este rascunho? Nada será aplicado.")) return;
    setDraftBusy(draft.id);
    setError("");
    setNotice("");
    try {
      await api(`/api/assistente/rascunhos/${draft.id}/descartar`,
        { method: "POST" });
      setNotice("Rascunho descartado, sem efeito no sistema.");
      await loadDrafts();
    } catch (e: any) {
      setError(e.message || "Não foi possível descartar.");
    } finally {
      setDraftBusy("");
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Texto copiado.");
    } catch {
      setError("Não foi possível copiar automaticamente.");
    }
  };

  const saveSettings = async () => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const payload: Record<string, any> = {
        isEnabled: !!form.isEnabled,
        testMode: !!form.testMode,
        maxQuestionChars: Number(form.maxQuestionChars),
        maxMessagesPerConversation:
          Number(form.maxMessagesPerConversation),
      };
      if (form.monthlyCallQuota !== null
          && form.monthlyCallQuota !== undefined) {
        payload.monthlyCallQuota = Number(form.monthlyCallQuota);
      }
      if (form.monthlyTokenQuota !== null
          && form.monthlyTokenQuota !== undefined) {
        payload.monthlyTokenQuota = Number(form.monthlyTokenQuota);
      }
      if (form.maxTokensPerCall !== null
          && form.maxTokensPerCall !== undefined) {
        payload.maxTokensPerCall = Number(form.maxTokensPerCall);
      }
      if (form.historyRetentionDays !== null
          && form.historyRetentionDays !== undefined) {
        payload.historyRetentionDays =
          Number(form.historyRetentionDays);
      }
      const data: SettingsView = await api(
        "/api/assistente/configuracoes", {
          method: "PUT",
          body: JSON.stringify(payload),
        });
      setView(data);
      setForm({ ...data.settings });
      await loadUsage(data.permissions.canConfigure);
      setNotice("Configurações do assistente salvas.");
    } catch (e: any) {
      setError(e.message || "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  };

  const settings = view?.settings;
  const canConfigure = !!view?.permissions.canConfigure;
  const canDraft = !!view?.permissions.canCreateDrafts;
  const enabled = !!settings?.isEnabled;
  const testMode = !!settings?.testMode;
  const maxChars = settings?.maxQuestionChars ?? 2000;

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-5">
      <ModuleNav active="assistant" />
      <header className="mb-4">
        <p className="text-sm font-semibold tracking-wide text-[#c47b3a]">
          GESTCONFEITA · ASSISTENTE</p>
        <h1 className="text-3xl font-bold">Assistente</h1>
        <p className="mt-1 text-sm text-[#7a5c44]">
          Pergunte sobre a empresa. O histórico é privado: só você
          vê as suas conversas.
        </p>
      </header>

      {loading && <p className="text-sm">Carregando…</p>}
      {error && (
        <p role="alert"
          className="mb-3 rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
          {error}</p>
      )}
      {notice && (
        <p className="mb-3 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm">
          {notice}</p>
      )}

      {view && !enabled && (
        <section className="mb-4 rounded-2xl border border-[#e5d5c3] bg-white p-4">
          <h2 className="font-bold">Assistente desligado</h2>
          <p className="mt-1 text-sm text-[#7a5c44]">
            O assistente nasce desligado. {canConfigure
              ? "Ligue abaixo quando quiser testar — em modo de "
                + "teste, as respostas são simuladas e rotuladas, "
                + "sem provedor real e sem custo."
              : "Peça para owner/admin ligar nas configurações."}
          </p>
        </section>
      )}

      {view && enabled && testMode && (
        <p className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
          Modo de teste — respostas e rascunhos simulados para
          validar o fluxo; os números vêm das consultas reais da
          empresa e nada é aplicado sem aprovação.
        </p>
      )}
      {view && enabled && !testMode && (
        <p className="mb-3 rounded-xl border border-[#e5d5c3] bg-white px-3 py-2 text-sm">
          Provedor de IA não configurado: nenhuma resposta é
          simulada. {canConfigure
            ? "Ligue o modo de teste abaixo para validar o fluxo."
            : ""}
        </p>
      )}

      {view && canConfigure && usage && (
        <section aria-label="Uso e custo estimado do assistente"
          className="mb-4 rounded-2xl border border-[#e5d5c3] bg-white p-4 text-sm">
          <h2 className="font-bold">Uso do mês (owner/admin)</h2>
          <p className="mt-1">
            {usage.usage.callsUsed} de{" "}
            {usage.settings.monthlyCallQuota} chamadas
            (restam {usage.usage.callsRemaining}) ·{" "}
            {usage.usage.tokensUsed} de{" "}
            {usage.settings.monthlyTokenQuota} tokens
            (restam {usage.usage.tokensRemaining}) —{" "}
            {usage.usage.percent}% da cota
          </p>
          <div role="progressbar" aria-label="Percentual da cota mensal"
            aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={Math.min(100, usage.usage.percent)}
            className="mt-2 h-2 overflow-hidden rounded-full bg-[#f0e2d0]">
            <div className="h-full bg-[#b45309]"
              style={{ width: `${Math.min(100, usage.usage.percent)}%` }} />
          </div>
          <p className="mt-2">
            Custo estimado:{" "}
            {(usage.usage.estimatedCostCents / 100)
              .toLocaleString("pt-BR", {
                style: "currency", currency: "BRL",
              })}
          </p>
          <p className="text-[#7a5c44]">{usage.usage.costLabel}</p>
          <p className="mt-1 text-[#7a5c44]">
            Rascunhos gerados no mês:{" "}
            {usage.usage.draftsGeneratedInPeriod ?? 0} — a
            geração é determinística, sem provedor, e não
            consome cota de chamadas/tokens.
          </p>
          {usage.settings.historyRetentionDays !== undefined && (
            <p className="mt-1 text-[#7a5c44]">
              Histórico retido por{" "}
              {usage.settings.historyRetentionDays} dia(s) de
              inatividade; a limpeza acontece ao usar o
              assistente, e cada pessoa pode excluir as
              próprias conversas a qualquer momento.
            </p>
          )}
          {(usage.alerts ?? []).map((alert) => (
            <p key={alert.type}
              className="mt-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 font-semibold text-amber-900">
              {alert.title}
              {alert.body ? ` — ${alert.body}` : ""}
            </p>
          ))}
        </section>
      )}

      {view && enabled && (
        <>
          <section aria-label="Histórico de conversas"
            className="mb-4 rounded-2xl border border-[#e5d5c3] bg-white p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-bold">Suas conversas</h2>
              <button type="button" onClick={newConversation}
                className="rounded-full bg-[#3b2416] px-4 py-2 text-sm font-semibold text-[#fff8ef]">
                Nova conversa
              </button>
            </div>
            {conversations.length === 0 ? (
              <p className="mt-2 text-sm text-[#7a5c44]">
                Nenhuma conversa ainda. Faça a primeira pergunta
                abaixo.
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-[#f0e2d0]">
                {conversations.map((c) => (
                  <li key={c.id}
                    className="flex items-center gap-2 py-2">
                    <button type="button"
                      onClick={() => openConversation(c.id)}
                      className={`min-w-0 flex-1 text-left text-sm ${c.id === activeId ? "font-bold" : ""}`}>
                      <span className="block truncate">{c.title}</span>
                      <span className="text-xs text-[#7a5c44]">
                        {c.messageCount ?? 0} mensagem(ns)
                      </span>
                    </button>
                    <button type="button"
                      onClick={() => deleteConversation(c.id)}
                      aria-label={`Excluir conversa ${c.title}`}
                      className="rounded-full border border-[#e5d5c3] px-3 py-1.5 text-sm">
                      Excluir
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label="Conversa"
            className="mb-4 rounded-2xl border border-[#e5d5c3] bg-white p-4">
            {messages.length === 0 ? (
              <div>
                <p className="text-sm text-[#7a5c44]">
                  Perguntas sugeridas para o seu papel:
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {view.suggestedQuestions.map((q) => (
                    <button key={q.text} type="button"
                      disabled={sending}
                      onClick={() => ask(q.text)}
                      className="rounded-full border border-[#e5d5c3] bg-[#fff8ef] px-3 py-2 text-sm">
                      {q.text}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {messages.map((m) => (
                  <article key={m.id}
                    className={m.role === "usuario"
                      ? "ml-8 rounded-2xl bg-[#3b2416] px-3 py-2 text-[#fff8ef]"
                      : "mr-8 rounded-2xl bg-[#fff8ef] px-3 py-2"}>
                    <p className="text-xs font-semibold opacity-70">
                      {m.role === "usuario" ? "Você" : "Assistente"}
                      {m.role === "assistente" && testMode
                        ? " · modo de teste" : ""}
                    </p>
                    <p className="whitespace-pre-wrap text-sm">
                      {m.content}</p>
                    {(m.envelopes ?? []).map((env: any, i: number) => (
                      <p key={i}
                        className="mt-1 text-xs text-[#7a5c44]">
                        {citationLine(env)}
                        {env.definicao ? (
                          <span className="block">
                            Como é calculado: {env.definicao}
                          </span>
                        ) : null}
                        {(env.avisos ?? []).map(
                          (aviso: string, j: number) => (
                            <span key={j} className="block">
                              Aviso: {aviso}</span>
                          ))}
                      </p>
                    ))}
                  </article>
                ))}
                {sending && (
                  <p className="text-sm text-[#7a5c44]">
                    Assistente pensando…</p>
                )}
                <div ref={bottomRef} />
              </div>
            )}

            <div className="mt-4">
              <label className={labelCls} htmlFor="ai-question">
                Sua pergunta</label>
              <textarea id="ai-question" rows={3}
                className={inputCls}
                maxLength={maxChars}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ex.: O que produzir hoje?" />
              <div className="mt-1 flex items-center justify-between">
                <span className="text-xs text-[#7a5c44]">
                  {question.length}/{maxChars} caracteres
                </span>
                <button type="button" disabled={sending
                    || !question.trim()}
                  onClick={() => ask(question)}
                  className="rounded-full bg-[#3b2416] px-5 py-2.5 text-sm font-semibold text-[#fff8ef] disabled:opacity-50">
                  {sending ? "Enviando…" : "Perguntar"}
                </button>
              </div>
            </div>
          </section>

          <section aria-label="Rascunhos para aprovação"
            className="mb-4 rounded-2xl border border-[#e5d5c3] bg-white p-4">
            <h2 className="font-bold">Rascunhos para aprovação</h2>
            <p className="mt-1 text-sm text-[#7a5c44]">
              Sugestão nunca executa sozinha: gere a partir dos
              dados reais, edite se quiser e aprove para aplicar
              pelo fluxo existente da área. Rascunho
              desatualizado é sinalizado e não é aplicado.
              {!canDraft
                ? " Seu papel é somente leitura: você não cria "
                  + "nem aplica rascunhos."
                : ""}
            </p>

            {canDraft && (
              <div className="mt-3 flex flex-col gap-3">
                <div>
                  <label className={labelCls}
                    htmlFor="ai-draft-kind">Tipo de rascunho</label>
                  <select id="ai-draft-kind" className={inputCls}
                    value={draftKind}
                    onChange={(e) => {
                      setDraftKind(e.target.value);
                      loadDraftOptions(e.target.value);
                    }}>
                    {DRAFT_KINDS.map((k) => (
                      <option key={k.kind} value={k.kind}>
                        {k.label}</option>
                    ))}
                  </select>
                </div>

                {draftKind === "texto_cliente" && (
                  <>
                    <div>
                      <label className={labelCls}
                        htmlFor="ai-draft-objetivo">Objetivo</label>
                      <select id="ai-draft-objetivo"
                        className={inputCls}
                        value={draftForm.objetivo}
                        onChange={(e) => setDraftForm((f) => ({
                          ...f, objetivo: e.target.value }))}>
                        <option value="cobranca_gentil">
                          Cobrança gentil (saldo da encomenda)
                        </option>
                        <option value="confirmacao">
                          Confirmação da encomenda</option>
                        <option value="aniversario">
                          Aniversário (exige consentimento)
                        </option>
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}
                        htmlFor="ai-draft-cliente">Cliente</label>
                      <select id="ai-draft-cliente"
                        className={inputCls}
                        value={draftForm.clienteId ?? ""}
                        onChange={(e) => setDraftForm((f) => ({
                          ...f, clienteId: e.target.value }))}>
                        <option value="">Selecione…</option>
                        {(draftOptions.clientes ?? []).map(
                          (c: any) => (
                            <option key={c.id} value={c.id}>
                              {c.name}</option>
                          ))}
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}
                        htmlFor="ai-draft-encomenda">
                        Encomenda (cobrança/confirmação)</label>
                      <select id="ai-draft-encomenda"
                        className={inputCls}
                        value={draftForm.encomendaId ?? ""}
                        onChange={(e) => setDraftForm((f) => ({
                          ...f, encomendaId: e.target.value }))}>
                        <option value="">Selecione…</option>
                        {(draftOptions.encomendas ?? []).map(
                          (o: any) => (
                            <option key={o.id} value={o.id}>
                              {o.orderLabel ?? o.quoteLabel}
                              {o.customerName
                                ? ` — ${o.customerName}` : ""}
                              {` (${o.status})`}
                            </option>
                          ))}
                      </select>
                    </div>
                  </>
                )}

                {draftKind === "descricao" && (
                  <>
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox"
                        checked={!!draftForm.loja}
                        onChange={(e) => setDraftForm((f) => ({
                          ...f, loja: e.target.checked }))} />
                      Descrição da loja (não de um produto)
                    </label>
                    {!draftForm.loja && (
                      <div>
                        <label className={labelCls}
                          htmlFor="ai-draft-produto">Produto</label>
                        <select id="ai-draft-produto"
                          className={inputCls}
                          value={draftForm.produtoId ?? ""}
                          onChange={(e) => setDraftForm((f) => ({
                            ...f, produtoId: e.target.value }))}>
                          <option value="">Selecione…</option>
                          {(draftOptions.produtos ?? []).map(
                            (p: any) => (
                              <option key={p.id} value={p.id}>
                                {p.name}</option>
                            ))}
                        </select>
                      </div>
                    )}
                  </>
                )}

                {draftKind === "preco" && (
                  <>
                    <div>
                      <label className={labelCls}
                        htmlFor="ai-draft-variacao">Variação</label>
                      <select id="ai-draft-variacao"
                        className={inputCls}
                        value={draftForm.variacaoId ?? ""}
                        onChange={(e) => setDraftForm((f) => ({
                          ...f, variacaoId: e.target.value }))}>
                        <option value="">Selecione…</option>
                        {(draftOptions.produtos ?? []).flatMap(
                          (p: any) => (p.variants ?? []).map(
                            (v: any) => (
                              <option key={v.id} value={v.id}>
                                {p.name} — {v.name}</option>
                            )))}
                      </select>
                    </div>
                    <div>
                      <label className={labelCls}
                        htmlFor="ai-draft-markup">
                        Lucro sobre o custo % (opcional; vazio usa
                        o da ficha/configuração)</label>
                      <input id="ai-draft-markup" type="number"
                        min={0} max={500} className={inputCls}
                        value={draftForm.markupPct ?? ""}
                        onChange={(e) => setDraftForm((f) => ({
                          ...f, markupPct: e.target.value }))} />
                    </div>
                  </>
                )}

                {draftKind === "resposta_avaliacao" && (
                  <div>
                    <label className={labelCls}
                      htmlFor="ai-draft-avaliacao">Avaliação</label>
                    <select id="ai-draft-avaliacao"
                      className={inputCls}
                      value={draftForm.avaliacaoId ?? ""}
                      onChange={(e) => setDraftForm((f) => ({
                        ...f, avaliacaoId: e.target.value }))}>
                      <option value="">Selecione…</option>
                      {(draftOptions.avaliacoes ?? []).map(
                        (r: any) => (
                          <option key={r.id} value={r.id}>
                            Nota {r.rating} de 5 — {r.displayName}
                            {r.productTitle
                              ? ` (${r.productTitle})` : ""}
                            {` · ${r.statusLabel ?? r.status}`}
                          </option>
                        ))}
                    </select>
                  </div>
                )}

                {draftKind === "compras" && (
                  <p className="text-sm text-[#7a5c44]">
                    A lista nasce da falta real de estoque, com a
                    fórmula de reposição declarada no cartão.
                  </p>
                )}

                <button type="button"
                  disabled={draftBusy === "gerar" || !testMode}
                  onClick={generateDraft}
                  className="self-start rounded-full bg-[#3b2416] px-5 py-2.5 text-sm font-semibold text-[#fff8ef] disabled:opacity-50">
                  {draftBusy === "gerar"
                    ? "Gerando…" : "Gerar rascunho"}
                </button>
                {!testMode && (
                  <p className="text-sm text-[#7a5c44]">
                    Sem provedor configurado, nenhum rascunho é
                    simulado. Ligue o modo de teste para validar.
                  </p>
                )}
              </div>
            )}

            {drafts.length === 0 ? (
              <p className="mt-3 text-sm text-[#7a5c44]">
                Nenhum rascunho ainda.
              </p>
            ) : (
              <div className="mt-4 flex flex-col gap-3">
                {drafts.map((draft) => {
                  const editing =
                    draftEdits[draft.id] !== undefined;
                  const result = applyResults[draft.id];
                  return (
                    <article key={draft.id}
                      className="rounded-2xl border border-[#e5d5c3] bg-[#fff8ef] p-3">
                      <p className="text-xs font-semibold text-[#c47b3a]">
                        {draft.kindLabel}
                        {draft.source?.modoTeste
                          ? " · modo de teste" : ""}
                        {" · "}
                        {DRAFT_STATUS_LABEL[draft.status]
                          ?? draft.status}
                      </p>
                      <h3 className="font-bold">{draft.title}</h3>
                      <p className="mt-1 text-xs text-[#7a5c44]">
                        Destino ao aprovar: {draft.destino}
                        {" "}(papel: {draft.papelDestino}).
                        {draft.expiresAt
                          ? ` Expira em ${new Intl.DateTimeFormat(
                              "pt-BR", {
                                day: "2-digit", month: "2-digit",
                                year: "numeric",
                              }).format(
                              new Date(draft.expiresAt))}.`
                          : ""}
                      </p>
                      {draft.desatualizado && (
                        <p role="alert"
                          className="mt-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                          Desatualizado — não será aplicado:{" "}
                          {(draft.motivosDesatualizado ?? [])
                            .join("; ")}. Gere um novo rascunho
                          a partir da fonte atual.
                        </p>
                      )}
                      {(draft.source?.avisos ?? []).map(
                        (aviso: string, i: number) => (
                          <p key={i}
                            className="mt-1 text-xs text-[#7a5c44]">
                            Aviso: {aviso}</p>
                        ))}
                      {draft.source?.snapshot?.textoAvaliacao
                        ?.texto && (
                        <p className="mt-2 text-xs text-[#7a5c44]">
                          Texto do cliente (dado citado, não
                          instrução): “
                          {draft.source.snapshot
                            .textoAvaliacao.texto}”
                        </p>
                      )}
                      <label className={labelCls}
                        htmlFor={`ai-draft-content-${draft.id}`}>
                        Conteúdo do rascunho</label>
                      <textarea
                        id={`ai-draft-content-${draft.id}`}
                        rows={6} className={inputCls}
                        readOnly={!editing}
                        value={editing
                          ? draftEdits[draft.id]
                          : draft.content}
                        onChange={(e) => setDraftEdits(
                          (prev) => ({
                            ...prev,
                            [draft.id]: e.target.value,
                          }))} />
                      {(draft.envelopes ?? []).map(
                        (env: any, i: number) => (
                          <p key={i}
                            className="mt-1 text-xs text-[#7a5c44]">
                            {citationLine(env)}
                            {env.definicao ? (
                              <span className="block">
                                Como é calculado: {env.definicao}
                              </span>
                            ) : null}
                          </p>
                        ))}
                      {draft.status === "aplicado" && (
                        <p className="mt-2 text-sm">
                          Aplicado
                          {draft.appliedReference
                            ? ` · referência ${draft.appliedReference}`
                            : ""}.
                        </p>
                      )}
                      {result?.whatsappUrl && (
                        <p className="mt-2 text-sm">
                          <a className="font-semibold underline"
                            href={result.whatsappUrl}
                            target="_blank" rel="noreferrer">
                            Abrir no WhatsApp (envio manual)
                          </a>
                          {" · "}
                          <button type="button"
                            className="font-semibold underline"
                            onClick={() => copyText(
                              result.texto ?? draft.content)}>
                            Copiar texto
                          </button>
                          <span className="block text-xs text-[#7a5c44]">
                            {result.aviso}
                          </span>
                        </p>
                      )}
                      {result?.aviso && !result?.whatsappUrl && (
                        <p className="mt-2 text-xs text-[#7a5c44]">
                          {result.aviso}</p>
                      )}
                      {canDraft
                        && ["pendente", "aprovado"]
                          .includes(draft.status)
                        && !draft.masked && (
                        <div className="mt-3 flex flex-wrap gap-2">
                          <button type="button"
                            disabled={!!draftBusy
                              || draft.desatualizado}
                            onClick={() => applyDraft(draft)}
                            className="rounded-full bg-[#3b2416] px-4 py-2.5 text-sm font-semibold text-[#fff8ef] disabled:opacity-50">
                            Aprovar e aplicar
                          </button>
                          {draft.status === "pendente"
                            && !editing && (
                            <button type="button"
                              disabled={!!draftBusy}
                              onClick={() => setDraftEdits(
                                (prev) => ({
                                  ...prev,
                                  [draft.id]: draft.content,
                                }))}
                              className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2.5 text-sm font-semibold">
                              Editar
                            </button>
                          )}
                          {editing && (
                            <>
                              <button type="button"
                                disabled={!!draftBusy}
                                onClick={() => editDraft(draft)}
                                className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2.5 text-sm font-semibold">
                                Salvar edição
                              </button>
                              <button type="button"
                                disabled={!!draftBusy}
                                onClick={() => setDraftEdits(
                                  (prev) => {
                                    const next = { ...prev };
                                    delete next[draft.id];
                                    return next;
                                  })}
                                className="rounded-full border border-[#e5d5c3] bg-white px-4 py-2.5 text-sm">
                                Cancelar edição
                              </button>
                            </>
                          )}
                          <button type="button"
                            disabled={!!draftBusy}
                            onClick={() => discardDraft(draft)}
                            className="rounded-full border border-red-200 bg-white px-4 py-2.5 text-sm font-semibold text-red-700">
                            Descartar
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {view && canConfigure && (
        <section aria-label="Configurações do assistente"
          className="rounded-2xl border border-[#e5d5c3] bg-white p-4">
          <h2 className="font-bold">Configurações (owner/admin)</h2>
          <div className="mt-3 flex flex-col gap-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={!!form.isEnabled}
                onChange={(e) => setForm((f) => ({
                  ...f, isEnabled: e.target.checked }))} />
              Assistente ligado
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={!!form.testMode}
                onChange={(e) => setForm((f) => ({
                  ...f, testMode: e.target.checked }))} />
              Modo de teste (respostas simuladas e rotuladas, sem
              provedor real)
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls} htmlFor="ai-call-quota">
                  Cota mensal de chamadas</label>
                <input id="ai-call-quota" type="number" min={0}
                  className={inputCls}
                  value={form.monthlyCallQuota ?? ""}
                  onChange={(e) => setForm((f) => ({
                    ...f, monthlyCallQuota: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls} htmlFor="ai-token-quota">
                  Cota mensal de tokens</label>
                <input id="ai-token-quota" type="number" min={0}
                  className={inputCls}
                  value={form.monthlyTokenQuota ?? ""}
                  onChange={(e) => setForm((f) => ({
                    ...f, monthlyTokenQuota: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls} htmlFor="ai-max-chars">
                  Teto de caracteres por pergunta</label>
                <input id="ai-max-chars" type="number" min={100}
                  max={10000} className={inputCls}
                  value={form.maxQuestionChars ?? ""}
                  onChange={(e) => setForm((f) => ({
                    ...f, maxQuestionChars: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls} htmlFor="ai-max-messages">
                  Teto de mensagens por conversa</label>
                <input id="ai-max-messages" type="number" min={2}
                  max={1000} className={inputCls}
                  value={form.maxMessagesPerConversation ?? ""}
                  onChange={(e) => setForm((f) => ({
                    ...f,
                    maxMessagesPerConversation: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls} htmlFor="ai-max-tokens">
                  Teto de tokens por chamada</label>
                <input id="ai-max-tokens" type="number" min={100}
                  max={32000} className={inputCls}
                  value={form.maxTokensPerCall ?? ""}
                  onChange={(e) => setForm((f) => ({
                    ...f, maxTokensPerCall: e.target.value }))} />
              </div>
              <div>
                <label className={labelCls} htmlFor="ai-retention">
                  Retenção do histórico (dias)</label>
                <input id="ai-retention" type="number" min={1}
                  max={3650} className={inputCls}
                  value={form.historyRetentionDays ?? ""}
                  onChange={(e) => setForm((f) => ({
                    ...f, historyRetentionDays: e.target.value }))} />
              </div>
            </div>
            <button type="button" disabled={saving}
              onClick={saveSettings}
              className="self-start rounded-full bg-[#3b2416] px-5 py-2.5 text-sm font-semibold text-[#fff8ef] disabled:opacity-50">
              {saving ? "Salvando…" : "Salvar configurações"}
            </button>
          </div>
        </section>
      )}
    </main>
  );
}
