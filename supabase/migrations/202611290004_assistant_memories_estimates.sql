create table aires.assistant_memories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references aires.organizations(id),
  created_by uuid not null references auth.users(id),
  subject text not null check (char_length(trim(subject)) between 2 and 160),
  memory_type text not null check (memory_type in ('opportunity', 'visit', 'quotation', 'commercial_note')),
  summary text not null check (char_length(trim(summary)) between 2 and 1200),
  client_id uuid references aires.clients(id),
  client_reference text check (client_reference is null or char_length(trim(client_reference)) <= 120),
  location text check (location is null or char_length(trim(location)) <= 300),
  estimated_amount_cents bigint check (estimated_amount_cents is null or estimated_amount_cents >= 0),
  status text not null default 'open' check (status in ('open', 'won', 'lost', 'archived')),
  version integer not null default 1 check (version > 0),
  source_proposal_id uuid unique references aires.financial_proposals(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  deleted_at timestamptz
);
create index assistant_memories_org_status_idx
  on aires.assistant_memories(organization_id, status, updated_at desc);
create index assistant_memories_client_idx
  on aires.assistant_memories(organization_id, client_reference);
create unique index assistant_memories_org_subject_active_unique
  on aires.assistant_memories(organization_id, lower(trim(subject)))
  where deleted_at is null and status <> 'archived';

create table aires.assistant_memory_events (
  id bigint generated always as identity primary key,
  organization_id uuid not null references aires.organizations(id),
  memory_id uuid not null references aires.assistant_memories(id),
  actor_user_id uuid not null references auth.users(id),
  event_type text not null check (event_type in ('created', 'updated', 'archived', 'deleted', 'estimate_saved')),
  version integer not null check (version > 0),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  created_at timestamptz not null default now()
);
create index assistant_memory_events_memory_idx
  on aires.assistant_memory_events(memory_id, version desc);

create table aires.assistant_estimates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references aires.organizations(id),
  memory_id uuid not null references aires.assistant_memories(id),
  version integer not null check (version > 0),
  revenue_cents bigint not null check (revenue_cents >= 0),
  labor_cents bigint not null default 0 check (labor_cents >= 0),
  materials_cents bigint not null default 0 check (materials_cents >= 0),
  equipment_cents bigint not null default 0 check (equipment_cents >= 0),
  transport_cents bigint not null default 0 check (transport_cents >= 0),
  food_cents bigint not null default 0 check (food_cents >= 0),
  outsourced_cents bigint not null default 0 check (outsourced_cents >= 0),
  additional_cents bigint not null default 0 check (additional_cents >= 0),
  taxes_cents bigint not null default 0 check (taxes_cents >= 0),
  contingency_cents bigint not null default 0 check (contingency_cents >= 0),
  contingency_basis_points integer check (
    contingency_basis_points is null or contingency_basis_points between 0 and 10000
  ),
  materials_responsibility text not null check (
    materials_responsibility in ('aires', 'client', 'shared', 'unknown')
  ),
  informed_costs_cents bigint not null check (informed_costs_cents >= 0),
  result_cents bigint not null,
  margin_basis_points integer,
  created_by uuid not null references auth.users(id),
  source_proposal_id uuid unique references aires.financial_proposals(id),
  created_at timestamptz not null default now(),
  unique (memory_id, version)
);
create index assistant_estimates_org_memory_idx
  on aires.assistant_estimates(organization_id, memory_id, version desc);

alter table aires.assistant_memories enable row level security;
alter table aires.assistant_memory_events enable row level security;
alter table aires.assistant_estimates enable row level security;
grant all privileges on aires.assistant_memories, aires.assistant_memory_events,
  aires.assistant_estimates to service_role;
grant usage, select on sequence aires.assistant_memory_events_id_seq to service_role;
grant select on aires.assistant_memories, aires.assistant_memory_events,
  aires.assistant_estimates to authenticated;
create policy assistant_memories_select on aires.assistant_memories for select to authenticated
  using ((select aires_private.is_org_member(organization_id)));
create policy assistant_memory_events_select on aires.assistant_memory_events for select to authenticated
  using ((select aires_private.is_org_member(organization_id)));
create policy assistant_estimates_select on aires.assistant_estimates for select to authenticated
  using ((select aires_private.is_org_member(organization_id)));

alter table aires.financial_proposals
  add column if not exists confirmation_key uuid,
  add column if not exists result_entity_id uuid;
create unique index if not exists financial_proposals_org_confirmation_key_unique
  on aires.financial_proposals(organization_id, confirmation_key)
  where confirmation_key is not null;

alter table aires.financial_proposals
  drop constraint if exists financial_proposals_proposal_type_check;
alter table aires.financial_proposals
  add constraint financial_proposals_proposal_type_check check (
    proposal_type in (
      'worker_advance', 'expense', 'client_registration', 'project_registration',
      'client_project_registration', 'memory_create', 'memory_update',
      'memory_archive', 'memory_delete', 'estimate_save'
    )
  );

create or replace function aires.confirm_memory_estimate_proposal(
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
  v_memory aires.assistant_memories%rowtype;
  v_estimate aires.assistant_estimates%rowtype;
  v_payload jsonb;
  v_memory_payload jsonb;
  v_estimate_payload jsonb;
  v_memory_id uuid;
  v_client_id uuid;
  v_result_id uuid;
  v_expected_version integer;
  v_next_version integer;
  v_revenue bigint;
  v_labor bigint;
  v_materials bigint;
  v_equipment bigint;
  v_transport bigint;
  v_food bigint;
  v_outsourced bigint;
  v_additional bigint;
  v_taxes bigint;
  v_contingency bigint;
  v_contingency_bps integer;
  v_known_costs bigint;
  v_result bigint;
  v_margin integer;
  v_materials_responsibility text;
  v_confirmed_at timestamptz;
begin
  if not exists (
    select 1 from aires.organization_members m
    where m.organization_id = p_organization_id
      and m.user_id = p_actor_user_id and m.active = true
      and m.role in ('owner', 'admin', 'finance')
  ) then raise exception 'insufficient_role'; end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_organization_id::text || p_proposal_id::text, 0)
  );
  select * into v_proposal from aires.financial_proposals p
  where p.id = p_proposal_id and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id
    and p.proposal_type in (
      'memory_create', 'memory_update', 'memory_archive', 'memory_delete', 'estimate_save'
    )
  for update;
  if not found then raise exception 'proposal_unavailable'; end if;
  if v_proposal.status = 'confirmed' and v_proposal.result_entity_id is not null then
    return jsonb_build_object(
      'entry_id', v_proposal.result_entity_id, 'proposal_id', p_proposal_id,
      'idempotency_key', v_proposal.confirmation_key,
      'already_processed', true, 'confirmed_at', v_proposal.confirmed_at
    );
  end if;
  if exists (
    select 1 from aires.financial_proposals p
    where p.organization_id = p_organization_id and p.confirmation_key = p_idempotency_key
      and p.id <> p_proposal_id
  ) then raise exception 'idempotency_conflict'; end if;
  if v_proposal.status <> 'pending' then raise exception 'proposal_unavailable'; end if;
  if v_proposal.expires_at <= now() then raise exception 'proposal_expired'; end if;
  v_payload := v_proposal.payload;
  if coalesce((v_payload->>'version')::integer, 0) <> 1 then
    raise exception 'proposal_version_invalid';
  end if;
  v_memory_payload := v_payload->'memory';
  v_estimate_payload := v_payload->'estimate';
  v_client_id := nullif(v_payload->>'clientId', '')::uuid;
  if v_client_id is not null and not exists (
    select 1 from aires.clients c where c.id = v_client_id
      and c.organization_id = p_organization_id and c.active = true
  ) then raise exception 'invalid_client'; end if;

  if v_proposal.proposal_type = 'memory_create' then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_organization_id::text || lower(trim(v_memory_payload->>'subject')), 0
      )
    );
    if exists (
      select 1 from aires.assistant_memories m
      where m.organization_id = p_organization_id and m.deleted_at is null
        and m.status <> 'archived'
        and lower(trim(m.subject)) = lower(trim(v_memory_payload->>'subject'))
    ) then raise exception 'duplicate_memory'; end if;
    insert into aires.assistant_memories (
      organization_id, created_by, subject, memory_type, summary, client_id, client_reference,
      location, estimated_amount_cents, status, source_proposal_id
    ) values (
      p_organization_id, p_actor_user_id, trim(v_memory_payload->>'subject'),
      v_memory_payload->>'type', trim(v_memory_payload->>'summary'), v_client_id,
      nullif(trim(v_memory_payload->>'clientReference'), ''),
      nullif(trim(v_memory_payload->>'location'), ''),
      nullif(v_memory_payload->>'estimatedAmountCents', '')::bigint,
      coalesce(nullif(v_memory_payload->>'businessStatus', ''), 'open'), p_proposal_id
    ) returning * into v_memory;
    v_memory_id := v_memory.id;
    insert into aires.assistant_memory_events (
      organization_id, memory_id, actor_user_id, event_type, version, snapshot
    ) values (
      p_organization_id, v_memory_id, p_actor_user_id, 'created', 1, to_jsonb(v_memory)
    );
  else
    v_memory_id := (v_payload->>'memoryId')::uuid;
    select * into v_memory from aires.assistant_memories m
    where m.id = v_memory_id and m.organization_id = p_organization_id
      and m.deleted_at is null
    for update;
    if not found then raise exception 'memory_unavailable'; end if;
    v_expected_version := (v_payload->>'expectedMemoryVersion')::integer;
    if v_memory.version <> v_expected_version then raise exception 'memory_version_conflict'; end if;

    if v_proposal.proposal_type = 'memory_update' then
      update aires.assistant_memories set
        subject = trim(v_memory_payload->>'subject'),
        memory_type = v_memory_payload->>'type',
        summary = trim(v_memory_payload->>'summary'),
        client_id = v_client_id,
        client_reference = nullif(trim(v_memory_payload->>'clientReference'), ''),
        location = nullif(trim(v_memory_payload->>'location'), ''),
        estimated_amount_cents = nullif(v_memory_payload->>'estimatedAmountCents', '')::bigint,
        status = v_memory_payload->>'businessStatus', version = version + 1, updated_at = now()
      where id = v_memory_id returning * into v_memory;
      insert into aires.assistant_memory_events (
        organization_id, memory_id, actor_user_id, event_type, version, snapshot
      ) values (
        p_organization_id, v_memory_id, p_actor_user_id, 'updated', v_memory.version,
        to_jsonb(v_memory)
      );
    elsif v_proposal.proposal_type = 'memory_archive' then
      update aires.assistant_memories set
        status = 'archived', archived_at = now(), version = version + 1, updated_at = now()
      where id = v_memory_id returning * into v_memory;
      insert into aires.assistant_memory_events (
        organization_id, memory_id, actor_user_id, event_type, version, snapshot
      ) values (
        p_organization_id, v_memory_id, p_actor_user_id, 'archived', v_memory.version,
        to_jsonb(v_memory)
      );
    elsif v_proposal.proposal_type = 'memory_delete' then
      update aires.assistant_memories set
        status = 'archived', archived_at = coalesce(archived_at, now()), deleted_at = now(),
        version = version + 1, updated_at = now()
      where id = v_memory_id returning * into v_memory;
      insert into aires.assistant_memory_events (
        organization_id, memory_id, actor_user_id, event_type, version, snapshot
      ) values (
        p_organization_id, v_memory_id, p_actor_user_id, 'deleted', v_memory.version,
        to_jsonb(v_memory)
      );
    elsif v_proposal.proposal_type = 'estimate_save' then
      v_revenue := coalesce((v_estimate_payload->>'revenueCents')::bigint, 0);
      v_labor := coalesce((v_estimate_payload->'costs'->>'laborCents')::bigint, 0);
      v_materials := coalesce((v_estimate_payload->'costs'->>'materialsCents')::bigint, 0);
      v_equipment := coalesce((v_estimate_payload->'costs'->>'equipmentCents')::bigint, 0);
      v_transport := coalesce((v_estimate_payload->'costs'->>'transportCents')::bigint, 0);
      v_food := coalesce((v_estimate_payload->'costs'->>'foodCents')::bigint, 0);
      v_outsourced := coalesce((v_estimate_payload->'costs'->>'outsourcedCents')::bigint, 0);
      v_additional := coalesce((v_estimate_payload->'costs'->>'additionalCents')::bigint, 0);
      v_taxes := coalesce((v_estimate_payload->'costs'->>'taxesCents')::bigint, 0);
      v_contingency := coalesce((v_estimate_payload->>'contingencyCents')::bigint, 0);
      v_contingency_bps := nullif(v_estimate_payload->>'contingencyBasisPoints', '')::integer;
      v_materials_responsibility := v_estimate_payload->>'materialsResponsibility';
      if least(v_revenue, v_labor, v_materials, v_equipment, v_transport, v_food,
        v_outsourced, v_additional, v_taxes, v_contingency) < 0 then
        raise exception 'invalid_estimate_value';
      end if;
      if greatest(v_revenue, v_labor, v_materials, v_equipment, v_transport, v_food,
        v_outsourced, v_additional, v_taxes, v_contingency) > 100000000000 then
        raise exception 'invalid_estimate_value';
      end if;
      if v_materials_responsibility not in ('aires', 'client', 'shared', 'unknown') then
        raise exception 'invalid_materials_responsibility';
      end if;
      if v_contingency_bps is not null then
        if v_contingency_bps not between 0 and 10000 or v_contingency > 0 then
          raise exception 'invalid_contingency';
        end if;
        v_contingency := round(v_revenue * v_contingency_bps / 10000.0);
      end if;
      v_known_costs := v_labor + case when v_materials_responsibility = 'client' then 0 else v_materials end
        + v_equipment + v_transport + v_food + v_outsourced + v_additional + v_taxes;
      v_result := v_revenue - v_known_costs - v_contingency;
      v_margin := case when v_revenue = 0 then null
        else round(v_result * 10000.0 / v_revenue)::integer end;
      select coalesce(max(e.version), 0) + 1 into v_next_version
      from aires.assistant_estimates e where e.memory_id = v_memory_id;
      insert into aires.assistant_estimates (
        organization_id, memory_id, version, revenue_cents, labor_cents, materials_cents,
        equipment_cents, transport_cents, food_cents, outsourced_cents, additional_cents,
        taxes_cents, contingency_cents, contingency_basis_points, materials_responsibility,
        informed_costs_cents, result_cents, margin_basis_points, created_by, source_proposal_id
      ) values (
        p_organization_id, v_memory_id, v_next_version, v_revenue, v_labor, v_materials,
        v_equipment, v_transport, v_food, v_outsourced, v_additional, v_taxes,
        v_contingency, v_contingency_bps, v_materials_responsibility, v_known_costs,
        v_result, v_margin, p_actor_user_id, p_proposal_id
      ) returning * into v_estimate;
      v_result_id := v_estimate.id;
      update aires.assistant_memories set
        estimated_amount_cents = v_revenue, version = version + 1, updated_at = now()
      where id = v_memory_id returning * into v_memory;
      insert into aires.assistant_memory_events (
        organization_id, memory_id, actor_user_id, event_type, version, snapshot
      ) values (
        p_organization_id, v_memory_id, p_actor_user_id, 'estimate_saved', v_memory.version,
        jsonb_build_object('memory', to_jsonb(v_memory), 'estimate', to_jsonb(v_estimate))
      );
    end if;
  end if;

  v_result_id := coalesce(v_result_id, v_memory_id);
  v_confirmed_at := now();
  update aires.financial_proposals set
    status = 'confirmed', confirmed_at = v_confirmed_at,
    confirmation_key = p_idempotency_key, result_entity_id = v_result_id
  where id = p_proposal_id;
  insert into aires.audit_logs (
    organization_id, actor_user_id, action, entity_type, entity_id, metadata
  ) values (
    p_organization_id, p_actor_user_id, 'assistant_memory.confirmed',
    case when v_proposal.proposal_type = 'estimate_save' then 'estimate' else 'assistant_memory' end,
    v_result_id, jsonb_build_object('proposal_id', p_proposal_id, 'type', v_proposal.proposal_type)
  );
  return jsonb_build_object(
    'entry_id', v_result_id, 'proposal_id', p_proposal_id,
    'idempotency_key', p_idempotency_key, 'already_processed', false,
    'confirmed_at', v_confirmed_at
  );
end;
$$;
revoke all on function aires.confirm_memory_estimate_proposal(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.confirm_memory_estimate_proposal(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function aires.cancel_financial_proposal(
  p_proposal_id uuid, p_actor_user_id uuid, p_organization_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_proposal aires.financial_proposals%rowtype;
begin
  if not exists (
    select 1 from aires.organization_members m where m.organization_id = p_organization_id
      and m.user_id = p_actor_user_id and m.active = true
      and m.role in ('owner', 'admin', 'finance')
  ) then raise exception 'insufficient_role'; end if;
  select * into v_proposal from aires.financial_proposals p
  where p.id = p_proposal_id and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id and p.proposal_type in (
      'worker_advance', 'expense', 'client_registration', 'project_registration',
      'client_project_registration', 'memory_create', 'memory_update',
      'memory_archive', 'memory_delete', 'estimate_save'
    ) for update;
  if not found or v_proposal.status <> 'pending' then raise exception 'proposal_unavailable'; end if;
  if v_proposal.expires_at <= now() then raise exception 'proposal_expired'; end if;
  update aires.financial_proposals set status = 'cancelled' where id = p_proposal_id;
  insert into aires.audit_logs (
    organization_id, actor_user_id, action, entity_type, entity_id, metadata
  ) values (
    p_organization_id, p_actor_user_id, 'assistant_proposal.cancelled',
    'financial_proposal', p_proposal_id, jsonb_build_object('proposal_type', v_proposal.proposal_type)
  );
  return jsonb_build_object('proposal_id', p_proposal_id, 'status', 'cancelled');
end;
$$;
revoke all on function aires.cancel_financial_proposal(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.cancel_financial_proposal(uuid, uuid, uuid) to service_role;
