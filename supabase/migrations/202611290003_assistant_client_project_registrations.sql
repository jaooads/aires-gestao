create table if not exists aires.clients (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references aires.organizations(id),
  name text not null check (char_length(trim(name)) between 2 and 120),
  phone text check (phone is null or char_length(trim(phone)) <= 30),
  address text check (address is null or char_length(trim(address)) <= 300),
  active boolean not null default true,
  proposal_id uuid references aires.financial_proposals(id),
  idempotency_key uuid,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists clients_organization_id_idx on aires.clients(organization_id);
create unique index if not exists clients_org_normalized_name_unique
  on aires.clients(organization_id, lower(trim(name))) where active = true;
create unique index if not exists clients_proposal_id_unique
  on aires.clients(proposal_id) where proposal_id is not null;
create unique index if not exists clients_org_idempotency_unique
  on aires.clients(organization_id, idempotency_key) where idempotency_key is not null;

alter table aires.projects
  add column if not exists client_id uuid references aires.clients(id),
  add column if not exists proposal_id uuid references aires.financial_proposals(id),
  add column if not exists idempotency_key uuid;

create unique index if not exists projects_proposal_id_unique
  on aires.projects(proposal_id) where proposal_id is not null;
create unique index if not exists projects_org_idempotency_unique
  on aires.projects(organization_id, idempotency_key) where idempotency_key is not null;

insert into aires.clients (organization_id, name)
select distinct on (p.organization_id, lower(trim(p.client_name)))
  p.organization_id, trim(p.client_name)
from aires.projects p
where trim(p.client_name) <> ''
  and lower(trim(p.client_name)) <> lower('Cliente não informado')
order by p.organization_id, lower(trim(p.client_name)), p.created_at
on conflict do nothing;

update aires.projects p
set client_id = c.id
from aires.clients c
where p.client_id is null
  and c.organization_id = p.organization_id
  and lower(trim(c.name)) = lower(trim(p.client_name));

alter table aires.clients enable row level security;
grant all privileges on aires.clients to service_role;
grant select on aires.clients to authenticated;
create policy clients_select on aires.clients for select to authenticated
  using ((select aires_private.is_org_member(organization_id)));

alter table aires.financial_proposals
  drop constraint if exists financial_proposals_proposal_type_check;
alter table aires.financial_proposals
  add constraint financial_proposals_proposal_type_check check (
    proposal_type in (
      'worker_advance', 'expense', 'client_registration',
      'project_registration', 'client_project_registration'
    )
  );

create or replace function aires.confirm_registration_proposal(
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
  v_existing_client aires.clients%rowtype;
  v_existing_project aires.projects%rowtype;
  v_client jsonb;
  v_project jsonb;
  v_client_id uuid;
  v_project_id uuid;
  v_contract_id uuid;
  v_client_name text;
  v_project_name text;
  v_pricing_model text;
  v_contract_amount bigint;
  v_hourly_rate bigint;
  v_confirmed_at timestamptz;
begin
  if not exists (
    select 1 from aires.organization_members m
    where m.organization_id = p_organization_id
      and m.user_id = p_actor_user_id
      and m.active = true
      and m.role in ('owner', 'admin', 'finance')
  ) then raise exception 'insufficient_role'; end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_organization_id::text || p_proposal_id::text, 0)
  );

  select * into v_proposal
  from aires.financial_proposals p
  where p.id = p_proposal_id
    and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id
    and p.proposal_type in (
      'client_registration', 'project_registration', 'client_project_registration'
    )
  for update;

  if not found then raise exception 'proposal_unavailable'; end if;

  select * into v_existing_project from aires.projects p where p.proposal_id = p_proposal_id;
  if found then
    return jsonb_build_object(
      'entry_id', v_existing_project.id, 'proposal_id', p_proposal_id,
      'idempotency_key', v_existing_project.idempotency_key,
      'already_processed', true, 'confirmed_at', v_proposal.confirmed_at
    );
  end if;
  select * into v_existing_client from aires.clients c where c.proposal_id = p_proposal_id;
  if found and v_proposal.proposal_type = 'client_registration' then
    return jsonb_build_object(
      'entry_id', v_existing_client.id, 'proposal_id', p_proposal_id,
      'idempotency_key', v_existing_client.idempotency_key,
      'already_processed', true, 'confirmed_at', v_proposal.confirmed_at
    );
  end if;

  if exists (
    select 1 from aires.clients c
    where c.organization_id = p_organization_id
      and c.idempotency_key = p_idempotency_key
      and c.proposal_id is distinct from p_proposal_id
  ) or exists (
    select 1 from aires.projects p
    where p.organization_id = p_organization_id
      and p.idempotency_key = p_idempotency_key
      and p.proposal_id is distinct from p_proposal_id
  ) then raise exception 'idempotency_conflict'; end if;

  if v_proposal.status <> 'pending' then raise exception 'proposal_unavailable'; end if;
  if v_proposal.expires_at <= now() then raise exception 'proposal_expired'; end if;
  if coalesce((v_proposal.payload->>'version')::integer, 0) <> 1 then
    raise exception 'proposal_version_invalid';
  end if;

  v_client := v_proposal.payload->'client';
  v_project := v_proposal.payload->'project';
  v_client_name := trim(v_client->>'name');
  if char_length(v_client_name) not between 2 and 120 then
    raise exception 'invalid_client';
  end if;

  if v_client->>'mode' = 'existing' then
    v_client_id := (v_client->>'id')::uuid;
    if not exists (
      select 1 from aires.clients c
      where c.id = v_client_id and c.organization_id = p_organization_id and c.active = true
    ) then raise exception 'invalid_client'; end if;
  elsif v_client->>'mode' = 'create' then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_organization_id::text || lower(v_client_name), 0)
    );
    if exists (
      select 1 from aires.clients c
      where c.organization_id = p_organization_id
        and c.active = true and lower(trim(c.name)) = lower(v_client_name)
    ) then raise exception 'duplicate_client'; end if;
    insert into aires.clients (
      organization_id, name, phone, address, proposal_id, idempotency_key, created_by
    ) values (
      p_organization_id, v_client_name, nullif(trim(v_client->>'phone'), ''),
      nullif(trim(v_client->>'address'), ''), p_proposal_id, p_idempotency_key, p_actor_user_id
    ) returning id into v_client_id;

    insert into aires.audit_logs (
      organization_id, actor_user_id, action, entity_type, entity_id, metadata
    ) values (
      p_organization_id, p_actor_user_id, 'client.created', 'client', v_client_id,
      jsonb_build_object('proposal_id', p_proposal_id)
    );
  else raise exception 'invalid_client'; end if;

  if v_proposal.proposal_type <> 'client_registration' then
    v_project_name := trim(v_project->>'name');
    if char_length(v_project_name) not between 2 and 120 then
      raise exception 'invalid_project';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_organization_id::text || lower(v_project_name), 0)
    );
    if exists (
      select 1 from aires.projects p
      where p.organization_id = p_organization_id
        and lower(trim(p.name)) = lower(v_project_name)
    ) then raise exception 'duplicate_project'; end if;

    insert into aires.projects (
      organization_id, name, client_id, client_name, address, description,
      status, active, expected_cost_cents, starts_on, ends_on,
      proposal_id, idempotency_key
    ) values (
      p_organization_id, v_project_name, v_client_id, v_client_name,
      nullif(trim(v_project->>'address'), ''), nullif(trim(v_project->>'description'), ''),
      'planning', true, 0, nullif(v_project->>'startsOn', '')::date,
      nullif(v_project->>'endsOn', '')::date, p_proposal_id, p_idempotency_key
    ) returning id into v_project_id;

    insert into aires.audit_logs (
      organization_id, actor_user_id, action, entity_type, entity_id, metadata
    ) values (
      p_organization_id, p_actor_user_id, 'project.created', 'project', v_project_id,
      jsonb_build_object('proposal_id', p_proposal_id, 'client_id', v_client_id)
    );

    v_pricing_model := nullif(v_project->>'pricingModel', '');
    if v_pricing_model is not null then
      if v_pricing_model not in ('fixed_contract', 'stage', 'hourly') then
        raise exception 'invalid_pricing_model';
      end if;
      v_contract_amount := nullif(v_project->>'contractedAmountCents', '')::bigint;
      v_hourly_rate := nullif(v_project->>'hourlyRateCents', '')::bigint;
      if v_pricing_model = 'fixed_contract' and coalesce(v_contract_amount, 0) <= 0 then
        raise exception 'invalid_contract_amount';
      end if;
      if v_pricing_model = 'hourly' and coalesce(v_hourly_rate, 0) <= 0 then
        raise exception 'invalid_hourly_rate';
      end if;
      insert into aires.contracts (
        organization_id, project_id, name, pricing_model, contracted_amount_cents,
        hourly_rate_cents, starts_on, ends_on, active, expected_cost_cents
      ) values (
        p_organization_id, v_project_id, 'Contrato principal',
        v_pricing_model::aires.contract_pricing_model, v_contract_amount,
        v_hourly_rate, nullif(v_project->>'startsOn', '')::date,
        nullif(v_project->>'endsOn', '')::date, true, 0
      ) returning id into v_contract_id;

      insert into aires.audit_logs (
        organization_id, actor_user_id, action, entity_type, entity_id, metadata
      ) values (
        p_organization_id, p_actor_user_id, 'contract.created', 'contract', v_contract_id,
        jsonb_build_object('proposal_id', p_proposal_id, 'project_id', v_project_id)
      );
    end if;
  end if;

  v_confirmed_at := now();
  update aires.financial_proposals
  set status = 'confirmed', confirmed_at = v_confirmed_at
  where id = p_proposal_id;

  return jsonb_build_object(
    'entry_id', coalesce(v_project_id, v_client_id), 'proposal_id', p_proposal_id,
    'idempotency_key', p_idempotency_key, 'already_processed', false,
    'confirmed_at', v_confirmed_at
  );
end;
$$;

revoke all on function aires.confirm_registration_proposal(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.confirm_registration_proposal(uuid, uuid, uuid, uuid)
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
  ) then raise exception 'insufficient_role'; end if;

  select * into v_proposal
  from aires.financial_proposals p
  where p.id = p_proposal_id
    and p.organization_id = p_organization_id
    and p.created_by = p_actor_user_id
    and p.proposal_type in (
      'worker_advance', 'expense', 'client_registration',
      'project_registration', 'client_project_registration'
    )
  for update;

  if not found or v_proposal.status <> 'pending' then raise exception 'proposal_unavailable'; end if;
  if v_proposal.expires_at <= now() then raise exception 'proposal_expired'; end if;

  update aires.financial_proposals set status = 'cancelled' where id = p_proposal_id;
  insert into aires.audit_logs (
    organization_id, actor_user_id, action, entity_type, entity_id, metadata
  ) values (
    p_organization_id, p_actor_user_id, 'assistant_proposal.cancelled',
    'financial_proposal', p_proposal_id,
    jsonb_build_object('proposal_type', v_proposal.proposal_type)
  );
  return jsonb_build_object('proposal_id', p_proposal_id, 'status', 'cancelled');
end;
$$;

revoke all on function aires.cancel_financial_proposal(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function aires.cancel_financial_proposal(uuid, uuid, uuid)
  to service_role;
