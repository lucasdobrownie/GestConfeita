set role app_owner;

-- Vínculo referencial auditoria ↔ aprovação comercial.
-- Preparada, NÃO aplicada. NULL para alterações sem Premium.

alter table public.plan_audit_log
  add column if not exists approval_id uuid
  references public.commercial_approvals(id);

create index if not exists plan_audit_log_approval_idx
  on public.plan_audit_log (approval_id)
  where approval_id is not null;

reset role;
