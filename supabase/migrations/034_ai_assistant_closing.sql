-- GestConfeita Fase 10 · etapa 4 e fechamento do núcleo
-- operacional (alertas, retenção, mascaramento, ajuda).
--
-- Duas completudes sobre a migração 033, sem tabela nova:
--
-- 1) Alertas do assistente (cota 80%/100% e provedor
--    indisponível) também quando quem dispara é viewer: a
--    policy de internal_notifications é member+, então o
--    alerta nasce por função security definer fechada — só
--    os três tipos do assistente, título/corpo fixos no
--    banco (nenhum texto livre do chamador), dedup_key no
--    formato do tipo e associação à empresa conferida.
--    Viewer continua sem escrever notificação genérica.
--
-- 2) Uso de geração de rascunho: a geração determinística
--    (sem provedor) não consome cota de provedor nem gera
--    custo, mas fica registrada em ai_usage_events com
--    status próprio 'rascunho_gerado' e tokens/custo zero,
--    para o indicador de uso de owner/admin enxergar o
--    volume sem fingir chamada de provedor.

-- ------------------------------------------------- uso: rascunho
alter table public.ai_usage_events
  drop constraint if exists ai_usage_events_status_check;
alter table public.ai_usage_events
  add constraint ai_usage_events_status_check
  check (status in (
    'sucesso','erro_provedor','nao_configurado','cota_excedida',
    'recusado_permissao','cancelado','rascunho_gerado'));
-- A guarda antiga (sucesso sem error_code) tem nome automático;
-- derruba pela definição, sem tocar nas demais guardas.
do $$ declare c text; begin
  select conname into c from pg_constraint
  where conrelid = 'public.ai_usage_events'::regclass
    and contype = 'c'
    and pg_get_constraintdef(oid) like '%status = ''sucesso''%';
  if c is not null then
    execute format(
      'alter table public.ai_usage_events drop constraint %I', c);
  end if;
end $$;
alter table public.ai_usage_events
  drop constraint if exists ai_usage_events_status_error_check;
alter table public.ai_usage_events
  add constraint ai_usage_events_status_error_check
  check (status in ('sucesso','rascunho_gerado')
    or error_code is not null
    or status in ('cota_excedida','recusado_permissao','cancelado'));
-- Rascunho gerado é determinístico: sem tokens, sem custo e
-- sem reserva de cota, nem por SQL direto.
alter table public.ai_usage_events
  drop constraint if exists ai_usage_events_draft_check;
alter table public.ai_usage_events
  add constraint ai_usage_events_draft_check
  check (status <> 'rascunho_gerado'
    or (input_tokens = 0 and output_tokens = 0
      and estimated_cost_cents = 0
      and reservation_id is null and error_code is null));

-- ------------------------------------------- alerta do assistente
create or replace function app.ai_notify(
  p_company_id uuid, p_type text, p_dedup_key text)
returns void
language plpgsql security definer
set search_path = public, pg_temp as $$
declare
  v_title text;
  v_body text;
begin
  if not app.is_company_member(p_company_id) then
    raise exception 'sem_acesso_a_empresa' using errcode = '42501';
  end if;
  if p_type = 'ai_cota_80' then
    v_title := 'Assistente: cota mensal perto do limite';
    v_body := 'O assistente já usou a maior parte da cota '
      || 'mensal configurada para esta empresa.';
  elsif p_type = 'ai_cota_100' then
    v_title := 'Assistente: cota mensal esgotada';
    v_body := 'A cota mensal do assistente acabou e ele está '
      || 'pausado até o próximo mês ou até owner/admin '
      || 'aumentar a cota.';
  elsif p_type = 'ai_provedor_indisponivel' then
    v_title := 'Assistente: provedor indisponível';
    v_body := 'Uma chamada do assistente falhou no provedor. '
      || 'A cota da tentativa foi liberada.';
  else
    raise exception 'tipo_de_alerta_invalido'
      using errcode = '23514';
  end if;
  -- A chave de deduplicação é do próprio tipo (período/dia),
  -- nunca texto livre: um alerta vivo por condição/empresa.
  if p_dedup_key is null
     or p_dedup_key !~ ('^' || p_type || ':[0-9-]{7,10}$') then
    raise exception 'chave_de_alerta_invalida'
      using errcode = '23514';
  end if;
  insert into public.internal_notifications(
    company_id, type, title, body, dedup_key)
  values (p_company_id, p_type, v_title, v_body, p_dedup_key)
  on conflict (company_id, dedup_key) do update set
    type = excluded.type,
    title = excluded.title,
    body = excluded.body,
    resolved_at = null,
    read_at = case
      when public.internal_notifications.resolved_at is not null
        or public.internal_notifications.body
          is distinct from excluded.body
      then null::timestamptz
      else public.internal_notifications.read_at end,
    read_by = case
      when public.internal_notifications.resolved_at is not null
        or public.internal_notifications.body
          is distinct from excluded.body
      then null::uuid
      else public.internal_notifications.read_by end;
end $$;
revoke all on function app.ai_notify(uuid, text, text)
  from public, anon, storefront_server;
grant execute on function app.ai_notify(uuid, text, text)
  to authenticated;

-- Retenção do histórico: limpeza pela última atividade da
-- conversa do próprio usuário (acionada na leitura, sem cron
-- fingido — ver repositório).
create index if not exists ai_conversations_retention_activity_idx
  on public.ai_conversations(
    company_id, user_id,
    (coalesce(last_message_at, updated_at)));
