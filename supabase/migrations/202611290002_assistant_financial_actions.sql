alter table aires.financial_proposals
  drop constraint if exists financial_proposals_proposal_type_check;

alter table aires.financial_proposals
  add constraint financial_proposals_proposal_type_check
  check (proposal_type in ('worker_advance', 'expense'));

alter table aires.expenses
  add column if not exists proposal_id uuid references aires.financial_proposals(id);

create unique index if not exists expenses_proposal_id_unique
  on aires.expenses(proposal_id)
  where proposal_id is not null;

create or replace function aires.confirm_assistant_advance_proposal(
  p_proposal_id uuid,
  p_actor_user_id uuid,
  p_organization_id uuid,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_proposal aires.financial_proposals%rowtype;
begin
  select * into v_proposal
  from aires.financial_proposals p
  where p.id = p_proposal_id
    and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id
    and p.proposal_type = 'worker_advance'
  for update;

  if not found then
    raise exception 'proposal_unavailable';
  end if;
  if coalesce((v_proposal.payload->>'version')::integer, 0) <> 1 then
    raise exception 'proposal_version_invalid';
  end if;

  return aires.confirm_advance_proposal(
    p_proposal_id,
    p_actor_user_id,
    p_organization_id,
    p_idempotency_key
  );
end;
$$;

revoke all on function aires.confirm_assistant_advance_proposal(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.confirm_assistant_advance_proposal(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function aires.confirm_expense_proposal(
  p_proposal_id uuid,
  p_actor_user_id uuid,
  p_organization_id uuid,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_proposal aires.financial_proposals%rowtype;
  v_existing aires.expenses%rowtype;
  v_result jsonb;
  v_expense_id uuid;
  v_project_id uuid;
  v_amount_cents bigint;
  v_incurred_on date;
  v_description text;
  v_category text;
begin
  if not exists (
    select 1 from aires.organization_members m
    where m.organization_id = p_organization_id
      and m.user_id = p_actor_user_id
      and m.active = true
      and m.role in ('owner', 'admin', 'finance')
  ) then
    raise exception 'insufficient_role';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_organization_id::text || p_proposal_id::text, 0)
  );

  select * into v_proposal
  from aires.financial_proposals p
  where p.id = p_proposal_id
    and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id
  for update;

  if not found or v_proposal.proposal_type <> 'expense' then
    raise exception 'proposal_unavailable';
  end if;

  select * into v_existing
  from aires.expenses e
  where e.proposal_id = p_proposal_id;
  if found then
    return jsonb_build_object(
      'entry_id', v_existing.id,
      'proposal_id', p_proposal_id,
      'idempotency_key', v_existing.idempotency_key,
      'already_processed', true,
      'confirmed_at', v_proposal.confirmed_at
    );
  end if;

  select * into v_existing
  from aires.expenses e
  where e.organization_id = p_organization_id
    and e.idempotency_key = p_idempotency_key;
  if found then
    raise exception 'idempotency_conflict';
  end if;

  if v_proposal.status <> 'pending' then
    raise exception 'proposal_unavailable';
  end if;
  if v_proposal.expires_at <= now() then
    raise exception 'proposal_expired';
  end if;

  v_project_id := nullif(v_proposal.payload->>'projectId', '')::uuid;
  v_amount_cents := (v_proposal.payload->>'amountCents')::bigint;
  v_incurred_on := (v_proposal.payload->>'incurredOn')::date;
  v_description := trim(v_proposal.payload->>'description');
  v_category := trim(v_proposal.payload->>'category');

  if coalesce((v_proposal.payload->>'version')::integer, 0) <> 1 then
    raise exception 'proposal_version_invalid';
  end if;
  if v_amount_cents <= 0 or v_description = '' or v_category not in (
    'Material', 'Mão de obra', 'Transporte', 'Equipamento',
    'Alimentação', 'Administrativo', 'Outros'
  ) then
    raise exception 'proposal_payload_invalid';
  end if;
  if v_project_id is not null and not exists (
    select 1 from aires.projects p
    where p.id = v_project_id
      and p.organization_id = p_organization_id
      and p.active = true
  ) then
    raise exception 'invalid_project';
  end if;

  v_result := aires.record_expense(
    p_actor_user_id,
    p_organization_id,
    p_idempotency_key,
    v_project_id,
    v_description,
    v_category,
    v_amount_cents,
    v_incurred_on
  );
  v_expense_id := (v_result->>'id')::uuid;

  update aires.expenses
  set proposal_id = p_proposal_id
  where id = v_expense_id
    and organization_id = p_organization_id;

  update aires.financial_proposals
  set status = 'confirmed', confirmed_at = now()
  where id = p_proposal_id;

  insert into aires.audit_logs (
    organization_id, actor_user_id, action, entity_type, entity_id, metadata
  ) values (
    p_organization_id,
    p_actor_user_id,
    'financial_proposal.confirmed',
    'expense',
    v_expense_id,
    jsonb_build_object(
      'proposal_id', p_proposal_id,
      'version', 1,
      'idempotency_key', p_idempotency_key
    )
  );

  return jsonb_build_object(
    'entry_id', v_expense_id,
    'proposal_id', p_proposal_id,
    'idempotency_key', p_idempotency_key,
    'already_processed', false,
    'confirmed_at', now()
  );
end;
$$;

revoke all on function aires.confirm_expense_proposal(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.confirm_expense_proposal(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function aires.cancel_financial_proposal(
  p_proposal_id uuid,
  p_actor_user_id uuid,
  p_organization_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_proposal aires.financial_proposals%rowtype;
begin
  if not exists (
    select 1 from aires.organization_members m
    where m.organization_id = p_organization_id
      and m.user_id = p_actor_user_id
      and m.active = true
      and m.role in ('owner', 'admin', 'finance')
  ) then
    raise exception 'insufficient_role';
  end if;

  select * into v_proposal
  from aires.financial_proposals p
  where p.id = p_proposal_id
    and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id
    and p.proposal_type in ('worker_advance', 'expense')
  for update;

  if not found or v_proposal.status <> 'pending' then
    raise exception 'proposal_unavailable';
  end if;
  if v_proposal.expires_at <= now() then
    raise exception 'proposal_expired';
  end if;

  update aires.financial_proposals
  set status = 'cancelled'
  where id = p_proposal_id;

  insert into aires.audit_logs (
    organization_id, actor_user_id, action, entity_type, entity_id, metadata
  ) values (
    p_organization_id,
    p_actor_user_id,
    'financial_proposal.cancelled',
    'financial_proposal',
    p_proposal_id,
    jsonb_build_object('proposal_type', v_proposal.proposal_type)
  );

  return jsonb_build_object('proposal_id', p_proposal_id, 'status', 'cancelled');
end;
$$;

revoke all on function aires.cancel_financial_proposal(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.cancel_financial_proposal(uuid, uuid, uuid)
  to service_role;
