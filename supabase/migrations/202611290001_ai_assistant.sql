-- Read-only Aires assistant: short-lived context and aggregate usage controls.
create table aires.ai_assistant_conversations (
  organization_id uuid not null references aires.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  messages jsonb not null default '[]'::jsonb,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (organization_id, user_id),
  check (jsonb_typeof(messages) = 'array')
);

create table aires.ai_assistant_usage_daily (
  organization_id uuid not null references aires.organizations(id) on delete cascade,
  usage_date date not null default current_date,
  request_count integer not null default 0 check (request_count >= 0),
  tool_call_count integer not null default 0 check (tool_call_count >= 0),
  input_tokens bigint not null default 0 check (input_tokens >= 0),
  output_tokens bigint not null default 0 check (output_tokens >= 0),
  updated_at timestamptz not null default now(),
  primary key (organization_id, usage_date)
);

create index ai_assistant_conversations_expires_at_idx
  on aires.ai_assistant_conversations(expires_at);

alter table aires.ai_assistant_conversations enable row level security;
alter table aires.ai_assistant_usage_daily enable row level security;

revoke all on aires.ai_assistant_conversations, aires.ai_assistant_usage_daily
  from public, anon, authenticated;
grant all privileges on aires.ai_assistant_conversations, aires.ai_assistant_usage_daily
  to service_role;

create or replace function aires.record_ai_assistant_usage(
  p_organization_id uuid,
  p_request_count integer,
  p_tool_call_count integer,
  p_input_tokens bigint,
  p_output_tokens bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_request_count < 0 or p_tool_call_count < 0 or p_input_tokens < 0 or p_output_tokens < 0 then
    raise exception 'invalid_ai_usage';
  end if;

  insert into aires.ai_assistant_usage_daily (
    organization_id, usage_date, request_count, tool_call_count,
    input_tokens, output_tokens, updated_at
  ) values (
    p_organization_id, current_date, p_request_count, p_tool_call_count,
    p_input_tokens, p_output_tokens, now()
  )
  on conflict (organization_id, usage_date) do update set
    request_count = aires.ai_assistant_usage_daily.request_count + excluded.request_count,
    tool_call_count = aires.ai_assistant_usage_daily.tool_call_count + excluded.tool_call_count,
    input_tokens = aires.ai_assistant_usage_daily.input_tokens + excluded.input_tokens,
    output_tokens = aires.ai_assistant_usage_daily.output_tokens + excluded.output_tokens,
    updated_at = now();
end;
$$;

revoke all on function aires.record_ai_assistant_usage(uuid, integer, integer, bigint, bigint)
  from public, anon, authenticated;
grant execute on function aires.record_ai_assistant_usage(uuid, integer, integer, bigint, bigint)
  to service_role;
