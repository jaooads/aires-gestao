create table aires.billing_documents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references aires.organizations(id),
  created_by uuid not null references auth.users(id),
  previous_id uuid references aires.billing_documents(id),
  status text not null default 'draft' check (status in ('draft','issued','cancelled','replaced')),
  version integer not null default 1 check (version > 0),
  number integer check (number > 0),
  details jsonb not null,
  issued_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (organization_id, number),
  check ((number is null) = (issued_at is null))
);

create unique index billing_one_draft_per_user
  on aires.billing_documents (organization_id, created_by) where status = 'draft';

create table aires.billing_files (
  document_id uuid primary key references aires.billing_documents(id),
  pdf bytea not null check (octet_length(pdf) between 1 and 2000000)
);

create table aires.billing_commands (
  organization_id uuid not null references aires.organizations(id),
  user_id uuid not null references auth.users(id),
  request_id uuid not null,
  fingerprint text not null,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (organization_id, user_id, request_id)
);

create table aires.billing_settings (
  organization_id uuid primary key references aires.organizations(id),
  monthly_token_limit integer check (monthly_token_limit >= 0),
  issuer_tax_id text check (char_length(issuer_tax_id) <= 25),
  issuer_address text check (char_length(issuer_address) <= 300),
  issuer_phone text check (char_length(issuer_phone) <= 30)
);

alter table aires.billing_documents enable row level security;
alter table aires.billing_files enable row level security;
alter table aires.billing_commands enable row level security;
alter table aires.billing_settings enable row level security;
revoke all on aires.billing_documents, aires.billing_files, aires.billing_commands, aires.billing_settings from public, anon, authenticated, service_role;
grant select on aires.billing_documents, aires.billing_files, aires.billing_settings to service_role;
grant select, insert, update on aires.billing_commands to service_role;

create function aires.change_billing_document(
  p_org uuid, p_actor uuid, p_action text, p_id uuid default null,
  p_version integer default null, p_details jsonb default null,
  p_number integer default null, p_pdf text default null,
  p_issued_at timestamptz default null, p_request uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  doc aires.billing_documents;
  prior aires.billing_documents;
  next_number integer;
  result jsonb;
begin
  if not exists (
    select 1 from aires.organization_members
    where organization_id = p_org and user_id = p_actor and active and role in ('owner', 'admin', 'finance')
  ) then raise exception 'billing_forbidden'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_org::text, 812));

  if p_request is not null then
    select response into result from aires.billing_commands
    where organization_id = p_org and user_id = p_actor and request_id = p_request;
    if not found then raise exception 'billing_conflict'; end if;
    if result is not null then return result; end if;
  end if;

  if p_action = 'create' then
    insert into aires.billing_documents (organization_id, created_by, details)
    values (p_org, p_actor, p_details) returning * into doc;
  else
    select * into doc from aires.billing_documents where id = p_id and organization_id = p_org
      and (status <> 'draft' or created_by = p_actor) for update;
    if not found then raise exception 'billing_not_found'; end if;
    if p_action = 'issue' and doc.number is not null and doc.version = p_version then
      return to_jsonb(doc);
    end if;
    if doc.version is distinct from p_version then raise exception 'billing_conflict'; end if;

    if p_action = 'edit' and doc.status = 'draft' then
      update aires.billing_documents set details = p_details, version = version + 1, updated_at = now()
        where id = doc.id returning * into doc;
    elsif p_action = 'cancel' and doc.status in ('draft','issued') then
      update aires.billing_documents set status = 'cancelled', updated_at = now()
        where id = doc.id returning * into doc;
    elsif p_action = 'correct' and doc.status = 'issued' then
      insert into aires.billing_documents (organization_id, created_by, previous_id, details)
      values (p_org, p_actor, doc.id, doc.details) returning * into doc;
    elsif p_action = 'issue' and doc.status = 'draft' then
      select coalesce(max(number),0) + 1 into next_number
      from aires.billing_documents where organization_id = p_org;
      if next_number is distinct from p_number then raise exception 'billing_number_conflict'; end if;
      if doc.previous_id is not null then
        update aires.billing_documents set status = 'replaced', updated_at = now()
        where id = doc.previous_id and organization_id = p_org and status = 'issued'
        returning * into prior;
        if not found then raise exception 'billing_conflict'; end if;
        insert into aires.audit_logs (organization_id, actor_user_id, action, entity_type, entity_id, metadata)
        values (p_org, p_actor, 'billing.replaced', 'billing_document', prior.id, jsonb_build_object('replacementId', doc.id));
      end if;
      insert into aires.billing_files (document_id, pdf) values (doc.id, decode(p_pdf, 'base64'));
      update aires.billing_documents set status = 'issued', number = p_number,
        details = p_details, issued_at = p_issued_at, updated_at = now()
        where id = doc.id returning * into doc;
    else
      raise exception 'billing_conflict';
    end if;
  end if;

  insert into aires.audit_logs (organization_id, actor_user_id, action, entity_type, entity_id, metadata)
  values (p_org, p_actor, 'billing.' || p_action, 'billing_document', doc.id,
    jsonb_build_object('version', doc.version, 'number', doc.number, 'previousId', doc.previous_id));
  result := to_jsonb(doc);
  if p_request is not null then
    update aires.billing_commands set response = result
    where organization_id = p_org and user_id = p_actor and request_id = p_request;
  end if;
  return result;
end;
$$;

revoke all on function aires.change_billing_document(uuid,uuid,text,uuid,integer,jsonb,integer,text,timestamptz,uuid)
  from public, anon, authenticated;
grant execute on function aires.change_billing_document(uuid,uuid,text,uuid,integer,jsonb,integer,text,timestamptz,uuid)
  to service_role;
