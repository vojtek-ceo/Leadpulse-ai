-- Leadpulse AI core tenant database schema
-- Safe to execute repeatedly on a fresh or existing Supabase/Postgres database.

create extension if not exists pgcrypto;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null,
  industry text,
  default_language text not null default 'en-US',
  timezone text not null default 'UTC',
  is_demo boolean not null default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint organizations_name_not_blank check (btrim(name) <> ''),
  constraint organizations_slug_not_blank check (btrim(slug) <> ''),
  constraint organizations_language_allowed check (default_language in ('en-US', 'cs-CZ')),
  constraint organizations_timezone_not_blank check (btrim(timezone) <> ''),
  constraint organizations_id_demo_unique unique (id, is_demo),
  constraint organizations_slug_demo_unique unique (slug, is_demo)
);
create index if not exists organizations_demo_idx on public.organizations (is_demo);
drop trigger if exists organizations_set_updated_at on public.organizations;
create trigger organizations_set_updated_at
before update on public.organizations
for each row execute function public.set_updated_at();

create table if not exists public.organization_members (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null,
  role text not null default 'member',
  created_at timestamptz not null default timezone('utc', now()),
  constraint organization_members_role_check check (role in ('owner', 'admin', 'member')),
  constraint organization_members_org_user_unique unique (organization_id, user_id)
);
create index if not exists organization_members_user_idx
  on public.organization_members (user_id);

create table if not exists public.organization_integrations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null,
  mode text not null,
  status text not null default 'disconnected',
  account_sid text,
  api_key_sid text,
  encrypted_secret text,
  webhook_signing_secret_enc text,
  key_hint text,
  last_error text,
  last_verified_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint organization_integrations_provider_check check (provider in ('twilio', 'gemini')),
  constraint organization_integrations_mode_check check (mode in ('production', 'demo')),
  constraint organization_integrations_status_check
    check (status in ('disconnected', 'pending', 'connected', 'error')),
  constraint organization_integrations_id_org_unique unique (id, organization_id)
);
create unique index if not exists organization_integrations_active_unique
  on public.organization_integrations (organization_id, provider, mode)
  where revoked_at is null;
create index if not exists organization_integrations_org_idx
  on public.organization_integrations (organization_id);
drop trigger if exists organization_integrations_set_updated_at on public.organization_integrations;
create trigger organization_integrations_set_updated_at
before update on public.organization_integrations
for each row execute function public.set_updated_at();

create table if not exists public.organization_phone_numbers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  phone_number text not null,
  twilio_integration_id uuid not null,
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint organization_phone_numbers_e164_check
    check (phone_number ~ '^[+][1-9][0-9]{1,14}$'),
  constraint organization_phone_numbers_org_integration_fk
    foreign key (twilio_integration_id, organization_id)
    references public.organization_integrations(id, organization_id)
    on delete restrict,
  constraint organization_phone_numbers_org_fk
    foreign key (organization_id)
    references public.organizations(id)
    on delete cascade
);
create unique index if not exists organization_phone_numbers_phone_unique
  on public.organization_phone_numbers (phone_number);
create index if not exists organization_phone_numbers_org_idx
  on public.organization_phone_numbers (organization_id);
create index if not exists organization_phone_numbers_active_idx
  on public.organization_phone_numbers (phone_number, is_active)
  where is_active = true;
drop trigger if exists organization_phone_numbers_set_updated_at on public.organization_phone_numbers;
create trigger organization_phone_numbers_set_updated_at
before update on public.organization_phone_numbers
for each row execute function public.set_updated_at();

create table if not exists public.integration_audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete restrict,
  integration_id uuid,
  actor_user_id uuid,
  action text not null,
  details_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  constraint integration_audit_action_check
    check (action in ('connected', 'verified', 'rotated', 'disconnected', 'failed')),
  constraint integration_audit_integration_tenant_fk
    foreign key (integration_id, organization_id)
    references public.organization_integrations(id, organization_id)
    on delete restrict,
  constraint integration_audit_details_object_check
    check (jsonb_typeof(details_json) = 'object')
);
create index if not exists integration_audit_org_created_idx
  on public.integration_audit_logs (organization_id, created_at desc);
create index if not exists integration_audit_integration_idx
  on public.integration_audit_logs (integration_id);

create table if not exists public.agent_configs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  agent_name text not null default 'Alex',
  language text not null default 'en-US',
  voice text,
  welcome_greeting text,
  system_prompt_override text,
  services_summary text,
  qualification_goals text,
  objection_guidelines text,
  handoff_guidelines text,
  allowed_facts_json jsonb not null default '[]'::jsonb,
  sms_confirmation_template text,
  handoff_phone text,
  is_active boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint agent_configs_language_check check (language in ('en-US', 'cs-CZ')),
  constraint agent_configs_agent_name_not_blank check (btrim(agent_name) <> ''),
  constraint agent_configs_allowed_facts_array_check
    check (jsonb_typeof(allowed_facts_json) = 'array')
);
create unique index if not exists agent_configs_active_org_language_unique
  on public.agent_configs (organization_id, language)
  where is_active = true;
create index if not exists agent_configs_org_idx
  on public.agent_configs (organization_id);
drop trigger if exists agent_configs_set_updated_at on public.agent_configs;
create trigger agent_configs_set_updated_at
before update on public.agent_configs
for each row execute function public.set_updated_at();

create table if not exists public.leads (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  full_name text,
  company text,
  phone text,
  service_interest text,
  budget_notes text,
  urgency text,
  status text not null default 'New',
  consent_status text not null default 'unknown',
  qualification_score integer,
  next_action text,
  scheduled_callback_at timestamptz,
  callback_purpose text,
  callback_status text,
  is_demo boolean not null default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint leads_status_check
    check (status in ('New', 'Contacted', 'Qualified', 'Booked', 'Follow-up', 'Lost', 'Do Not Call')),
  constraint leads_consent_status_check
    check (consent_status in ('unknown', 'granted', 'callback_requested', 'do_not_call')),
  constraint leads_qualification_score_check
    check (qualification_score is null or (qualification_score >= 0 and qualification_score <= 100)),
  constraint leads_callback_status_check
    check (callback_status is null or callback_status in ('scheduled', 'dispatched', 'completed', 'failed')),
  constraint leads_callback_consistency_check
    check (
      (consent_status = 'callback_requested' and scheduled_callback_at is not null
       and btrim(coalesce(callback_purpose, '')) <> '')
      or consent_status <> 'callback_requested'
    ),
  constraint leads_org_demo_fk
    foreign key (organization_id, is_demo)
    references public.organizations(id, is_demo)
    on delete restrict,
  constraint leads_id_org_unique unique (id, organization_id)
);
create index if not exists leads_org_status_idx
  on public.leads (organization_id, status);
create index if not exists leads_org_phone_idx
  on public.leads (organization_id, phone);
create index if not exists leads_callback_due_idx
  on public.leads (scheduled_callback_at)
  where consent_status = 'callback_requested' and callback_status = 'scheduled';
drop trigger if exists leads_set_updated_at on public.leads;
create trigger leads_set_updated_at
before update on public.leads
for each row execute function public.set_updated_at();

create table if not exists public.consent_audit (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  lead_id uuid not null,
  consent_status text not null,
  source text not null,
  purpose text,
  evidence_ref text,
  recorded_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now()),
  constraint consent_audit_status_check
    check (consent_status in ('unknown', 'granted', 'callback_requested', 'do_not_call')),
  constraint consent_audit_lead_org_fk
    foreign key (lead_id, organization_id)
    references public.leads(id, organization_id)
    on delete restrict
);
create index if not exists consent_audit_org_lead_idx
  on public.consent_audit (organization_id, lead_id, recorded_at desc);

create table if not exists public.calls (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  lead_id uuid,
  call_sid text,
  language text not null default 'en-US',
  status text not null default 'initiated',
  duration_sec integer,
  outcome text,
  summary text,
  error_message text,
  avg_latency_ms integer,
  is_demo boolean not null default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint calls_language_check check (language in ('en-US', 'cs-CZ')),
  constraint calls_status_check
    check (status in ('initiated', 'ringing', 'in-progress', 'completed', 'failed', 'busy', 'no-answer', 'canceled')),
  constraint calls_duration_check check (duration_sec is null or duration_sec >= 0),
  constraint calls_lead_org_fk
    foreign key (lead_id, organization_id)
    references public.leads(id, organization_id)
    on delete set null (lead_id),
  constraint calls_org_demo_fk
    foreign key (organization_id, is_demo)
    references public.organizations(id, is_demo)
    on delete restrict,
  constraint calls_id_org_unique unique (id, organization_id)
);
create unique index if not exists calls_org_call_sid_unique
  on public.calls (organization_id, call_sid)
  where call_sid is not null;
create unique index if not exists calls_call_sid_unique
  on public.calls (call_sid)
  where call_sid is not null;
create index if not exists calls_org_status_idx
  on public.calls (organization_id, status);
drop trigger if exists calls_set_updated_at on public.calls;
create trigger calls_set_updated_at
before update on public.calls
for each row execute function public.set_updated_at();

create table if not exists public.conversation_sessions (
  organization_id uuid not null,
  call_id uuid not null,
  generation bigint not null default 0,
  interrupted boolean not null default false,
  state_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint conversation_sessions_state_object_check
    check (jsonb_typeof(state_json) = 'object'),
  constraint conversation_sessions_org_call_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete cascade,
  constraint conversation_sessions_org_call_unique
    unique (organization_id, call_id)
);
alter table public.conversation_sessions enable row level security;

create table if not exists public.call_idempotency_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  idempotency_key text not null,
  lead_id uuid,
  call_id uuid,
  request_hash text not null,
  state text not null default 'in_progress',
  response_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint call_idempotency_state_check
    check (state in ('in_progress', 'ambiguous', 'completed', 'failed')),
  constraint call_idempotency_org_key_unique unique (organization_id, idempotency_key),
  constraint call_idempotency_lead_org_fk
    foreign key (lead_id, organization_id)
    references public.leads(id, organization_id)
    on delete set null (lead_id),
  constraint call_idempotency_call_org_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete set null (call_id),
  constraint call_idempotency_response_object_check
    check (jsonb_typeof(response_json) = 'object')
);
create index if not exists call_idempotency_org_state_idx
  on public.call_idempotency_keys (organization_id, state);
drop trigger if exists call_idempotency_keys_set_updated_at on public.call_idempotency_keys;
create trigger call_idempotency_keys_set_updated_at
before update on public.call_idempotency_keys
for each row execute function public.set_updated_at();

create table if not exists public.transcript_turns (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  call_id uuid not null,
  speaker text not null,
  text text not null,
  latency_ms integer,
  interrupted boolean not null default false,
  created_at timestamptz not null default timezone('utc', now()),
  constraint transcript_turns_speaker_check check (speaker in ('caller', 'agent', 'system')),
  constraint transcript_turns_latency_check check (latency_ms is null or latency_ms >= 0),
  constraint transcript_turns_call_org_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete cascade
);
create index if not exists transcript_turns_call_created_idx
  on public.transcript_turns (call_id, created_at);
create index if not exists transcript_turns_org_created_idx
  on public.transcript_turns (organization_id, created_at);

create table if not exists public.availability_slots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  is_booked boolean not null default false,
  booked_by_lead_id uuid,
  booked_call_id uuid,
  is_demo boolean not null default false,
  created_at timestamptz not null default timezone('utc', now()),
  constraint availability_slots_time_check check (ends_at > starts_at),
  constraint availability_slots_lead_org_restrict_fk
    foreign key (booked_by_lead_id, organization_id)
    references public.leads(id, organization_id)
    on delete restrict,
  constraint availability_slots_call_org_fk
    foreign key (booked_call_id, organization_id)
    references public.calls(id, organization_id)
    on delete set null (booked_call_id),
  constraint availability_slots_org_demo_fk
    foreign key (organization_id, is_demo)
    references public.organizations(id, is_demo)
    on delete restrict,
  constraint availability_slots_id_org_unique unique (id, organization_id),
  constraint availability_slots_booking_consistency_check
    check (
      (is_booked = true and booked_by_lead_id is not null)
      or (is_booked = false and booked_by_lead_id is null)
    )
);
create index if not exists availability_slots_org_available_idx
  on public.availability_slots (organization_id, starts_at)
  where is_booked = false;
create index if not exists availability_slots_org_booked_idx
  on public.availability_slots (organization_id, is_booked);
create unique index if not exists availability_slots_org_time_unique
  on public.availability_slots (organization_id, starts_at, ends_at);

create table if not exists public.appointments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  slot_id uuid not null,
  lead_id uuid not null,
  call_id uuid,
  twilio_message_sid text,
  status text not null default 'confirmed',
  notes text,
  created_at timestamptz not null default timezone('utc', now()),
  constraint appointments_status_check
    check (status in ('confirmed', 'canceled', 'completed')),
  constraint appointments_slot_org_fk
    foreign key (slot_id, organization_id)
    references public.availability_slots(id, organization_id)
    on delete restrict,
  constraint appointments_lead_org_fk
    foreign key (lead_id, organization_id)
    references public.leads(id, organization_id)
    on delete restrict,
  constraint appointments_call_org_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete set null (call_id)
);
create unique index if not exists appointments_confirmed_slot_unique
  on public.appointments (organization_id, slot_id)
  where status = 'confirmed';
create unique index if not exists appointments_confirmed_lead_unique
  on public.appointments (organization_id, lead_id)
  where status = 'confirmed';
create index if not exists appointments_org_status_idx
  on public.appointments (organization_id, status);

create table if not exists public.tool_executions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  call_id uuid,
  tool_name text not null,
  arguments_json jsonb not null default '{}'::jsonb,
  result_json jsonb,
  duration_ms integer,
  created_at timestamptz not null default timezone('utc', now()),
  constraint tool_executions_call_org_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete cascade,
  constraint tool_executions_duration_check check (duration_ms is null or duration_ms >= 0),
  constraint tool_executions_arguments_object_check
    check (jsonb_typeof(arguments_json) = 'object')
);
create index if not exists tool_executions_org_call_idx
  on public.tool_executions (organization_id, call_id, created_at);

create table if not exists public.trust_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete restrict,
  call_id uuid,
  lead_id uuid,
  event_type text not null,
  decision text not null,
  reason text,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  constraint trust_events_call_org_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete set null (call_id),
  constraint trust_events_lead_org_fk
    foreign key (lead_id, organization_id)
    references public.leads(id, organization_id)
    on delete set null (lead_id),
  constraint trust_events_metadata_object_check
    check (jsonb_typeof(metadata_json) = 'object')
);
create index if not exists trust_events_org_created_idx
  on public.trust_events (organization_id, created_at desc);
create index if not exists trust_events_call_idx
  on public.trust_events (call_id);

create table if not exists public.webhook_idempotency_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  call_id uuid not null,
  event_key text not null,
  event_type text not null,
  state text not null default 'in_progress',
  response_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint webhook_idempotency_call_org_fk
    foreign key (call_id, organization_id)
    references public.calls(id, organization_id)
    on delete cascade,
  constraint webhook_idempotency_state_check
    check (state in ('in_progress', 'completed', 'failed', 'abandoned')),
  constraint webhook_idempotency_response_object_check
    check (jsonb_typeof(response_json) = 'object'),
  constraint webhook_idempotency_org_call_key_unique
    unique (organization_id, call_id, event_key)
);
create index if not exists webhook_idempotency_org_type_idx
  on public.webhook_idempotency_keys (organization_id, event_type);
alter table public.webhook_idempotency_keys enable row level security;

alter table public.trust_events
  drop constraint if exists trust_events_organization_id_fkey;
alter table public.trust_events
  add constraint trust_events_organization_id_fkey
  foreign key (organization_id)
  references public.organizations(id)
  on delete restrict;

-- Re-apply selective SET NULL actions on reruns/older versions without nulling tenant IDs.
alter table public.calls drop constraint if exists calls_lead_org_fk;
alter table public.calls add constraint calls_lead_org_fk
  foreign key (lead_id, organization_id)
  references public.leads(id, organization_id)
  on delete set null (lead_id);

alter table public.call_idempotency_keys drop constraint if exists call_idempotency_lead_org_fk;
alter table public.call_idempotency_keys add constraint call_idempotency_lead_org_fk
  foreign key (lead_id, organization_id)
  references public.leads(id, organization_id)
  on delete set null (lead_id);
alter table public.call_idempotency_keys drop constraint if exists call_idempotency_call_org_fk;
alter table public.call_idempotency_keys add constraint call_idempotency_call_org_fk
  foreign key (call_id, organization_id)
  references public.calls(id, organization_id)
  on delete set null (call_id);

alter table public.availability_slots drop constraint if exists availability_slots_call_org_fk;
alter table public.availability_slots add constraint availability_slots_call_org_fk
  foreign key (booked_call_id, organization_id)
  references public.calls(id, organization_id)
  on delete set null (booked_call_id);

alter table public.appointments drop constraint if exists appointments_call_org_fk;
alter table public.appointments add constraint appointments_call_org_fk
  foreign key (call_id, organization_id)
  references public.calls(id, organization_id)
  on delete set null (call_id);

alter table public.trust_events drop constraint if exists trust_events_call_org_fk;
alter table public.trust_events add constraint trust_events_call_org_fk
  foreign key (call_id, organization_id)
  references public.calls(id, organization_id)
  on delete set null (call_id);
alter table public.trust_events drop constraint if exists trust_events_lead_org_fk;
alter table public.trust_events add constraint trust_events_lead_org_fk
  foreign key (lead_id, organization_id)
  references public.leads(id, organization_id)
  on delete set null (lead_id);

-- Membership helper for tenant RLS. It is SECURITY DEFINER to avoid circular RLS checks.
create or replace function public.create_organization_for_current_user(
  p_name text,
  p_slug text,
  p_industry text default null,
  p_default_language text default 'en-US',
  p_timezone text default 'UTC'
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_organization_id uuid;
begin
  if v_user_id is null then
    raise exception 'authentication is required';
  end if;
  if p_name is null or btrim(p_name) = '' or p_slug is null or btrim(p_slug) = '' then
    raise exception 'organization name and slug are required';
  end if;
  if p_default_language not in ('en-US', 'cs-CZ') then
    raise exception 'unsupported organization language';
  end if;

  insert into public.organizations (
    name, slug, industry, default_language, timezone, is_demo
  )
  values (
    btrim(p_name), lower(btrim(p_slug)), nullif(btrim(p_industry), ''),
    p_default_language, coalesce(nullif(btrim(p_timezone), ''), 'UTC'), false
  )
  returning id into v_organization_id;

  insert into public.organization_members (organization_id, user_id, role)
  values (v_organization_id, v_user_id, 'owner');

  return v_organization_id;
end;
$$;

create or replace function public.is_org_admin(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.organization_members
    where organization_id = p_organization_id
      and user_id = auth.uid()
      and role in ('owner', 'admin')
  );
$$;

create or replace function public.is_org_member(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.organization_members
    where organization_id = p_organization_id
      and user_id = auth.uid()
  );
$$;

revoke execute on function public.is_org_member(uuid) from public, anon;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.is_org_member(uuid) to service_role;
revoke execute on function public.is_org_admin(uuid) from public, anon;
grant execute on function public.is_org_admin(uuid) to authenticated, service_role;
revoke execute on function public.create_organization_for_current_user(text, text, text, text, text)
  from public, anon;
grant execute on function public.create_organization_for_current_user(text, text, text, text, text)
  to authenticated;

alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;
alter table public.organization_integrations enable row level security;
alter table public.organization_phone_numbers enable row level security;
alter table public.integration_audit_logs enable row level security;
alter table public.agent_configs enable row level security;
alter table public.leads enable row level security;
alter table public.consent_audit enable row level security;
alter table public.calls enable row level security;
alter table public.call_idempotency_keys enable row level security;
alter table public.transcript_turns enable row level security;
alter table public.availability_slots enable row level security;
alter table public.appointments enable row level security;
alter table public.conversation_sessions enable row level security;
alter table public.webhook_idempotency_keys enable row level security;
alter table public.tool_executions enable row level security;
alter table public.trust_events enable row level security;

-- Organizations and memberships
drop policy if exists organizations_member_select on public.organizations;
create policy organizations_member_select on public.organizations
  for select to authenticated
  using (public.is_org_member(id));

drop policy if exists organizations_member_insert on public.organizations;

drop policy if exists organizations_owner_update on public.organizations;
create policy organizations_owner_update on public.organizations
  for update to authenticated
  using (public.is_org_admin(id))
  with check (public.is_org_admin(id));

drop policy if exists organization_members_select on public.organization_members;
create policy organization_members_select on public.organization_members
  for select to authenticated
  using (user_id = auth.uid() or public.is_org_admin(organization_id));

drop policy if exists organization_members_insert on public.organization_members;
create policy organization_members_insert on public.organization_members
  for insert to authenticated
  with check (public.is_org_admin(organization_id));

-- Authenticated users may read only rows allowed by the tenant RLS policies.
-- Organization creation and membership writes remain restricted to the RPC.
revoke all privileges on table public.organizations, public.organization_members
  from anon, authenticated;
grant select on table public.organizations, public.organization_members
  to authenticated;

-- Generic tenant-scoped policies for operational tables.
do $$
declare
  table_name text;
  policy_name text;
begin
  foreach table_name in array array[
    'organization_integrations',
    'organization_phone_numbers',
    'agent_configs',
    'leads',
    'consent_audit',
    'calls',
    'call_idempotency_keys',
    'transcript_turns',
    'availability_slots',
    'appointments',
    'conversation_sessions',
    'webhook_idempotency_keys'
  ]
  loop
    policy_name := table_name || '_tenant';
    execute format(
      'drop policy if exists %I on public.%I',
      policy_name,
      table_name
    );
    execute format(
      'create policy %I on public.%I for select to authenticated using (public.is_org_member(organization_id))',
      policy_name,
      table_name
    );
  end loop;
end;
$$;

revoke all privileges on table public.agent_configs, public.leads, public.calls
  from anon, authenticated;
grant select on table public.agent_configs, public.leads, public.calls
  to authenticated;

revoke insert, update, delete on public.consent_audit from anon, authenticated;
revoke insert, update, delete on public.call_idempotency_keys from anon, authenticated;
revoke insert, update, delete on public.transcript_turns from anon, authenticated;
revoke insert, update, delete on public.availability_slots from anon, authenticated;
revoke insert, update, delete on public.appointments from anon, authenticated;

drop policy if exists integration_audit_logs_member_select on public.integration_audit_logs;
create policy integration_audit_logs_member_select on public.integration_audit_logs
  for select to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists tool_executions_member_select on public.tool_executions;
create policy tool_executions_member_select on public.tool_executions
  for select to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists trust_events_member_select on public.trust_events;
create policy trust_events_member_select on public.trust_events
  for select to authenticated
  using (public.is_org_member(organization_id));

revoke insert, update, delete on public.integration_audit_logs from anon, authenticated;
revoke insert, update, delete on public.tool_executions from anon, authenticated;
revoke insert, update, delete on public.trust_events from anon, authenticated;
revoke all on table public.organization_integrations from anon, authenticated;
revoke all privileges on table public.organization_phone_numbers from anon, authenticated;
grant select (id, organization_id, phone_number, twilio_integration_id, is_active, created_at, updated_at)
  on table public.organization_phone_numbers to authenticated;
drop policy if exists organization_phone_numbers_tenant on public.organization_phone_numbers;
create policy organization_phone_numbers_tenant on public.organization_phone_numbers
  for select to authenticated
  using (public.is_org_member(organization_id));

-- Client column privileges protect integration secrets from direct reads and writes.
revoke select (account_sid, api_key_sid, encrypted_secret, webhook_signing_secret_enc)
  on public.organization_integrations from anon, authenticated;
revoke insert (account_sid, api_key_sid, encrypted_secret, webhook_signing_secret_enc)
  on public.organization_integrations from anon, authenticated;
revoke update (account_sid, api_key_sid, encrypted_secret, webhook_signing_secret_enc)
  on public.organization_integrations from anon, authenticated;

-- Atomic booking and cancellation operations are server-only.
create or replace function public.book_slot_atomic(
  p_organization_id uuid,
  p_slot_id uuid,
  p_lead_id uuid,
  p_call_id uuid default null,
  p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_slot public.availability_slots%rowtype;
  v_lead public.leads%rowtype;
  v_appointment_id uuid;
begin
  if p_organization_id is null or p_slot_id is null or p_lead_id is null then
    raise exception 'organization, slot, and lead identifiers are required';
  end if;

  select * into v_slot
  from public.availability_slots
  where id = p_slot_id and organization_id = p_organization_id
  for update;

  if not found then
    raise exception 'slot not found';
  end if;

  if v_slot.is_booked then
    raise exception 'slot is already booked';
  end if;

  select * into v_lead
  from public.leads
  where id = p_lead_id and organization_id = p_organization_id
  for share;

  if not found then
    raise exception 'lead not found';
  end if;

  if v_lead.status = 'Do Not Call'
     or v_lead.consent_status = 'do_not_call' then
    raise exception 'do-not-call lead cannot be booked';
  end if;

  if v_lead.consent_status IS DISTINCT FROM 'granted' then
    raise exception 'booking requires granted consent';
  end if;

  if p_call_id is not null then
    if not exists (
      select 1
      from public.calls
      where id = p_call_id and organization_id = p_organization_id
        and (lead_id is null or lead_id = p_lead_id)
    ) then
      raise exception 'call not found';
    end if;
  end if;

  insert into public.appointments (
    organization_id, slot_id, lead_id, call_id, status, notes
  )
  values (
    p_organization_id, p_slot_id, p_lead_id, p_call_id, 'confirmed', p_notes
  )
  returning id into v_appointment_id;

  update public.availability_slots
  set is_booked = true,
      booked_by_lead_id = p_lead_id,
      booked_call_id = p_call_id
  where id = p_slot_id and organization_id = p_organization_id;

  update public.leads
  set status = 'Booked',
      updated_at = timezone('utc', now())
  where id = p_lead_id and organization_id = p_organization_id;

  return v_appointment_id;
end;
$$;

create or replace function public.cancel_appointment_atomic(
  p_organization_id uuid,
  p_appointment_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_appointment public.appointments%rowtype;
begin
  if p_organization_id is null or p_appointment_id is null then
    raise exception 'organization and appointment identifiers are required';
  end if;

  select * into v_appointment
  from public.appointments
  where id = p_appointment_id and organization_id = p_organization_id
  for update;

  if not found then
    raise exception 'appointment not found';
  end if;

  if v_appointment.status = 'canceled' then
    return false;
  end if;

  if v_appointment.status = 'completed' then
    raise exception 'completed appointments cannot be canceled';
  end if;

  update public.appointments
  set status = 'canceled'
  where id = p_appointment_id and organization_id = p_organization_id;

  update public.availability_slots
  set is_booked = false,
      booked_by_lead_id = null,
      booked_call_id = null
  where id = v_appointment.slot_id
    and organization_id = p_organization_id;

  update public.leads
  set status = 'Follow-up',
      updated_at = timezone('utc', now())
  where id = v_appointment.lead_id
    and organization_id = p_organization_id
    and status = 'Booked';

  return true;
end;
$$;

create or replace function public.reserve_callback_dispatch_atomic(
  p_organization_id uuid,
  p_lead_id uuid,
  p_idempotency_key text,
  p_request_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_lead public.leads%rowtype;
  v_org public.organizations%rowtype;
  v_existing public.call_idempotency_keys%rowtype;
  v_call_id uuid;
begin
  if p_organization_id is null or p_lead_id is null
     or p_idempotency_key is null or length(p_idempotency_key) > 160
     or p_request_hash is null or length(p_request_hash) <> 64 then
    raise exception 'valid callback dispatch identifiers are required';
  end if;

  select * into v_lead
  from public.leads
  where id = p_lead_id and organization_id = p_organization_id
  for update;
  if not found then
    raise exception 'callback lead not found';
  end if;
  if v_lead.consent_status <> 'callback_requested'
     or v_lead.callback_status <> 'scheduled'
     or v_lead.scheduled_callback_at is null
     or v_lead.scheduled_callback_at > timezone('utc', now())
     or btrim(coalesce(v_lead.callback_purpose, '')) = '' then
    raise exception 'callback is not currently authorized and due';
  end if;
  if not exists (
    select 1
    from public.consent_audit ca
    where ca.organization_id = p_organization_id
      and ca.lead_id = p_lead_id
      and ca.consent_status = 'callback_requested'
      and ca.purpose = v_lead.callback_purpose
      and ca.recorded_at <= timezone('utc', now())
  ) then
    raise exception 'matching callback consent audit is required';
  end if;

  select * into v_existing
  from public.call_idempotency_keys
  where organization_id = p_organization_id
    and idempotency_key = p_idempotency_key
  for update;
  if found then
    if v_existing.request_hash <> p_request_hash then
      raise exception 'callback idempotency key request mismatch';
    end if;
    return jsonb_build_object(
      'reserved', false,
      'state', v_existing.state,
      'callId', v_existing.call_id,
      'response', v_existing.response_json
    );
  end if;

  select * into v_org
  from public.organizations
  where id = p_organization_id;
  if not found then
    raise exception 'callback organization not found';
  end if;

  insert into public.calls (
    organization_id, lead_id, language, status, is_demo
  )
  values (
    p_organization_id, p_lead_id, v_org.default_language, 'initiated', v_org.is_demo
  )
  returning id into v_call_id;

  insert into public.call_idempotency_keys (
    organization_id, idempotency_key, lead_id, call_id,
    request_hash, state, response_json
  )
  values (
    p_organization_id, p_idempotency_key, p_lead_id, v_call_id,
    p_request_hash, 'in_progress', '{}'::jsonb
  );

  return jsonb_build_object('reserved', true, 'state', 'in_progress', 'callId', v_call_id);
end;
$$;

create or replace function public.schedule_callback_atomic(
  p_organization_id uuid,
  p_lead_id uuid,
  p_call_id uuid,
  p_scheduled_callback_at timestamptz,
  p_callback_purpose text,
  p_source text default 'conversation',
  p_evidence_ref text default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_lead public.leads%rowtype;
begin
  if p_organization_id is null or p_lead_id is null or p_call_id is null
     or p_scheduled_callback_at is null
     or p_scheduled_callback_at <= timezone('utc', now())
     or p_callback_purpose is null
     or btrim(p_callback_purpose) = ''
     or length(p_callback_purpose) > 240 then
    raise exception 'valid future callback time and purpose are required';
  end if;

  select * into v_lead
  from public.leads
  where id = p_lead_id and organization_id = p_organization_id
  for update;
  if not found then
    raise exception 'callback lead not found';
  end if;
  if v_lead.consent_status = 'do_not_call' or v_lead.status = 'Do Not Call' then
    raise exception 'do-not-call lead cannot schedule a callback';
  end if;
  if not exists (
    select 1 from public.calls
    where id = p_call_id and organization_id = p_organization_id
      and (lead_id is null or lead_id = p_lead_id)
  ) then
    raise exception 'callback call context does not match the lead';
  end if;

  insert into public.consent_audit (
    organization_id, lead_id, consent_status, source, purpose, evidence_ref
  )
  values (
    p_organization_id,
    p_lead_id,
    'callback_requested',
    coalesce(nullif(btrim(p_source), ''), 'conversation'),
    btrim(p_callback_purpose),
    p_evidence_ref
  );

  update public.leads
  set consent_status = 'callback_requested',
      scheduled_callback_at = p_scheduled_callback_at,
      callback_purpose = btrim(p_callback_purpose),
      callback_status = 'scheduled',
      updated_at = timezone('utc', now())
  where id = p_lead_id and organization_id = p_organization_id;
  return true;
end;
$$;

revoke execute on function public.book_slot_atomic(uuid, uuid, uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.cancel_appointment_atomic(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.reserve_callback_dispatch_atomic(uuid, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.book_slot_atomic(uuid, uuid, uuid, uuid, text) to service_role;
grant execute on function public.cancel_appointment_atomic(uuid, uuid) to service_role;
grant execute on function public.reserve_callback_dispatch_atomic(uuid, uuid, text, text)
  to service_role;
revoke execute on function public.schedule_callback_atomic(uuid, uuid, uuid, timestamptz, text, text, text)
  from public, anon, authenticated;
grant execute on function public.schedule_callback_atomic(uuid, uuid, uuid, timestamptz, text, text, text)
  to service_role;

-- Idempotent demo seed data.
do $$
declare
  v_org_id constant uuid := '00000000-0000-4000-8000-000000000001';
begin
  insert into public.organizations (
    id, name, slug, industry, default_language, timezone, is_demo
  )
  values (
    v_org_id,
    'HVAC Demo',
    'hvac-demo',
    'HVAC',
    'en-US',
    'UTC',
    true
  )
  on conflict (id) do update
  set name = excluded.name,
      slug = excluded.slug,
      industry = excluded.industry,
      default_language = excluded.default_language,
      timezone = excluded.timezone,
      is_demo = true;

  insert into public.agent_configs (
    organization_id,
    agent_name,
    language,
    voice,
    welcome_greeting,
    services_summary,
    qualification_goals,
    objection_guidelines,
    handoff_guidelines,
    allowed_facts_json,
    is_active
  )
  values (
    v_org_id,
    'Alex',
    'en-US',
    'Polly.Matthew-Neural',
    'Hello. This is Alex with the HVAC team. How can I help you today?',
    'General HVAC diagnostics, repair, maintenance, and installation information.',
    'Identify the service need, preferred timing, and contact details.',
    'Be respectful, do not pressure, and offer human help when needed.',
    'Notify an employee or arrange a callback when a live transfer is unavailable.',
    '["Services and availability must be verified before they are stated"]'::jsonb,
    true
  )
  on conflict do nothing;

  insert into public.availability_slots (
    organization_id, starts_at, ends_at, is_demo
  )
  select
    v_org_id,
    timestamptz '2035-01-01 09:00:00+00' + ((n - 1) * interval '1 day'),
    timestamptz '2035-01-01 10:00:00+00' + ((n - 1) * interval '1 day'),
    true
  from generate_series(1, 14) as n
  on conflict (organization_id, starts_at, ends_at) do nothing;
end;
$$;
