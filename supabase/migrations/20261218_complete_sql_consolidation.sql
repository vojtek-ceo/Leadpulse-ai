begin;

-- LEADPULSE AI complete SQL consolidation for Phases 1, 2 and 2.1.
-- Run only after the reviewed existing schema.sql and wiring.sql are deployed.
-- This file contains no destructive data changes.

create unique index if not exists calls_call_sid_unique
  on public.calls (call_sid)
  where call_sid is not null;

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

alter table public.organization_phone_numbers enable row level security;
drop policy if exists organization_phone_numbers_tenant on public.organization_phone_numbers;
create policy organization_phone_numbers_tenant on public.organization_phone_numbers
  for select to authenticated
  using (public.is_org_member(organization_id));
revoke all privileges on table public.organization_phone_numbers from anon, authenticated;
grant select (id, organization_id, phone_number, twilio_integration_id, is_active, created_at, updated_at)
  on table public.organization_phone_numbers to authenticated;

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
alter table public.conversation_sessions
  add column if not exists generation bigint;
alter table public.conversation_sessions
  add column if not exists interrupted boolean;
alter table public.conversation_sessions
  add column if not exists state_json jsonb;
update public.conversation_sessions set generation = 0 where generation is null;
update public.conversation_sessions set interrupted = false where interrupted is null;
update public.conversation_sessions set state_json = '{}'::jsonb where state_json is null;
alter table public.conversation_sessions alter column generation set default 0;
alter table public.conversation_sessions alter column generation set not null;
alter table public.conversation_sessions alter column interrupted set default false;
alter table public.conversation_sessions alter column interrupted set not null;
alter table public.conversation_sessions alter column state_json set default '{}'::jsonb;
alter table public.conversation_sessions alter column state_json set not null;
alter table public.conversation_sessions enable row level security;
revoke all privileges on table public.conversation_sessions from anon, authenticated;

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
alter table public.webhook_idempotency_keys
  add column if not exists event_key text,
  add column if not exists event_type text,
  add column if not exists state text,
  add column if not exists response_json jsonb;
update public.webhook_idempotency_keys set state = 'in_progress' where state is null;
update public.webhook_idempotency_keys set response_json = '{}'::jsonb where response_json is null;
do $$
begin
  if exists (
    select 1
    from public.webhook_idempotency_keys
    where event_key is null or btrim(event_key) = ''
       or event_type is null or btrim(event_type) = ''
  ) then
    raise exception 'webhook_idempotency_keys contains incomplete existing rows; manual review required';
  end if;
end;
$$;
create index if not exists webhook_idempotency_org_type_idx
  on public.webhook_idempotency_keys (organization_id, event_type);
alter table public.webhook_idempotency_keys
  drop constraint if exists webhook_idempotency_state_check;
alter table public.webhook_idempotency_keys
  add constraint webhook_idempotency_state_check
  check (state in ('in_progress', 'completed', 'failed', 'abandoned'));
alter table public.webhook_idempotency_keys enable row level security;
revoke all privileges on table public.webhook_idempotency_keys from anon, authenticated;

create or replace view public.webhook_duplicate_audit_review
with (security_invoker=true) as
select
  organization_id,
  call_id,
  event_type,
  count(*) as duplicate_count,
  min(created_at) as earliest_created_at,
  max(created_at) as latest_created_at,
  array_agg(id order by created_at, id) as trust_event_ids
from public.trust_events
where event_type in (
  'human_handoff_transfer',
  'conversation_relay_ended',
  'callback_call_terminal'
)
group by organization_id, call_id, event_type
having count(*) > 1;
revoke all privileges on table public.webhook_duplicate_audit_review from public, anon, authenticated;
grant select on table public.webhook_duplicate_audit_review to service_role;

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
  if not found then raise exception 'slot not found'; end if;
  if v_slot.is_booked then raise exception 'slot is already booked'; end if;

  select * into v_lead
  from public.leads
  where id = p_lead_id and organization_id = p_organization_id
  for update;
  if not found then raise exception 'lead not found'; end if;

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
      where id = p_call_id
        and organization_id = p_organization_id
        and (lead_id is null or lead_id = p_lead_id)
    ) then
      raise exception 'call context does not match the organization and lead';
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

create or replace function public.set_conversation_generation(
  p_organization_id uuid,
  p_call_id uuid,
  p_generation bigint,
  p_interrupted boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session public.conversation_sessions%rowtype;
begin
  if p_organization_id is null or p_call_id is null
     or p_generation is null or p_generation < 0 then
    raise exception 'valid conversation context and generation are required';
  end if;
  if not exists (
    select 1 from public.calls
    where id = p_call_id and organization_id = p_organization_id
  ) then
    raise exception 'call context does not match the organization';
  end if;

  perform 1
  from public.calls
  where id = p_call_id and organization_id = p_organization_id
  for update;

  select * into v_session
  from public.conversation_sessions
  where organization_id = p_organization_id
    and call_id = p_call_id
  for update;

  if not found then
    insert into public.conversation_sessions (
      organization_id, call_id, generation, interrupted, state_json
    )
    values (
      p_organization_id, p_call_id, p_generation, p_interrupted, '{}'::jsonb
    );
  elsif p_generation < v_session.generation then
    return false;
  elsif p_generation = v_session.generation then
    update public.conversation_sessions
    set interrupted = v_session.interrupted or p_interrupted,
        updated_at = timezone('utc', now())
    where organization_id = p_organization_id
      and call_id = p_call_id;
  else
    update public.conversation_sessions
    set generation = p_generation,
        interrupted = p_interrupted,
        updated_at = timezone('utc', now())
    where organization_id = p_organization_id
      and call_id = p_call_id;
  end if;
  return true;
end;
$$;

create or replace function public.set_conversation_state(
  p_organization_id uuid,
  p_call_id uuid,
  p_generation bigint,
  p_interrupted boolean,
  p_state_json jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session public.conversation_sessions%rowtype;
begin
  if p_organization_id is null or p_call_id is null
     or p_generation is null or p_generation < 0
     or p_state_json is null or jsonb_typeof(p_state_json) <> 'object' then
    raise exception 'valid conversation state is required';
  end if;
  if not exists (
    select 1 from public.calls
    where id = p_call_id and organization_id = p_organization_id
  ) then
    raise exception 'call context does not match the organization';
  end if;

  perform 1
  from public.calls
  where id = p_call_id and organization_id = p_organization_id
  for update;

  select * into v_session
  from public.conversation_sessions
  where organization_id = p_organization_id
    and call_id = p_call_id
  for update;

  if not found then
    insert into public.conversation_sessions (
      organization_id, call_id, generation, interrupted, state_json
    )
    values (
      p_organization_id, p_call_id, p_generation, p_interrupted, p_state_json
    );
  elsif p_generation < v_session.generation then
    return false;
  elsif p_generation = v_session.generation then
    update public.conversation_sessions
    set interrupted = v_session.interrupted or p_interrupted,
        state_json = p_state_json,
        updated_at = timezone('utc', now())
    where organization_id = p_organization_id
      and call_id = p_call_id;
  else
    update public.conversation_sessions
    set generation = p_generation,
        interrupted = p_interrupted,
        state_json = p_state_json,
        updated_at = timezone('utc', now())
    where organization_id = p_organization_id
      and call_id = p_call_id;
  end if;
  return true;
end;
$$;

create or replace function public.is_conversation_execution_current(
  p_organization_id uuid,
  p_call_id uuid,
  p_generation bigint
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.conversation_sessions
    where organization_id = p_organization_id
      and call_id = p_call_id
      and generation = p_generation
      and interrupted = false
  );
$$;

create or replace function public.mark_do_not_call_atomic(
  p_organization_id uuid,
  p_lead_id uuid,
  p_call_id uuid,
  p_generation bigint,
  p_source text default 'conversation',
  p_evidence_ref text default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_call public.calls%rowtype;
  v_session public.conversation_sessions%rowtype;
begin
  if p_organization_id is null or p_lead_id is null
     or p_call_id is null or p_generation is null or p_generation < 0 then
    raise exception 'valid DNC context is required';
  end if;
  perform 1
  from public.calls
  where id = p_call_id and organization_id = p_organization_id
  for update;

  select * into v_session
  from public.conversation_sessions
  where organization_id = p_organization_id
    and call_id = p_call_id
  for update;

  if not found
     or v_session.generation <> p_generation
     or v_session.interrupted then
    return false;
  end if;
  select * into v_call
  from public.calls
  where id = p_call_id and organization_id = p_organization_id
  for update;
  if not found then return false; end if;
  if v_call.lead_id is null or v_call.lead_id <> p_lead_id then return false; end if;
  if not exists (
    select 1 from public.leads
    where id = p_lead_id and organization_id = p_organization_id
  ) then
    return false;
  end if;

  perform 1
  from public.leads
  where id = p_lead_id
    and organization_id = p_organization_id
  for update;

  update public.leads
  set consent_status = 'do_not_call',
      status = 'Do Not Call',
      updated_at = timezone('utc', now())
  where id = p_lead_id and organization_id = p_organization_id;
  if not found then return false; end if;
  insert into public.consent_audit (
    organization_id, lead_id, consent_status, source, purpose, evidence_ref
  )
  values (
    p_organization_id, p_lead_id, 'do_not_call',
    coalesce(nullif(btrim(p_source), ''), 'conversation'),
    'outbound_calls', p_evidence_ref
  );
  return true;
end;
$$;

create or replace function public.save_lead_atomic_guarded(
  p_organization_id uuid,
  p_lead_id uuid,
  p_call_id uuid,
  p_generation bigint,
  p_updates jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_call public.calls%rowtype;
  v_session public.conversation_sessions%rowtype;
begin
  if p_organization_id is null or p_lead_id is null
     or p_call_id is null or p_generation is null
     or p_updates is null or jsonb_typeof(p_updates) <> 'object'
     or p_updates = '{}'::jsonb then
    raise exception 'valid lead update context is required';
  end if;
  perform 1
  from public.calls
  where id = p_call_id and organization_id = p_organization_id
  for update;

  select * into v_session
  from public.conversation_sessions
  where organization_id = p_organization_id
    and call_id = p_call_id
  for update;

  if not found
     or v_session.generation <> p_generation
     or v_session.interrupted then
    return false;
  end if;
  select * into v_call
  from public.calls
  where id = p_call_id and organization_id = p_organization_id
  for update;
  if not found or v_call.lead_id is null or v_call.lead_id <> p_lead_id then
    return false;
  end if;
  perform 1
  from public.leads
  where id = p_lead_id
    and organization_id = p_organization_id
  for update;
  update public.leads
  set
    full_name = case when p_updates ? 'full_name'
      then nullif(btrim(p_updates->>'full_name'), '') else full_name end,
    company = case when p_updates ? 'company'
      then nullif(btrim(p_updates->>'company'), '') else company end,
    service_interest = case when p_updates ? 'service_interest'
      then nullif(btrim(p_updates->>'service_interest'), '') else service_interest end,
    budget_notes = case when p_updates ? 'budget_notes'
      then nullif(btrim(p_updates->>'budget_notes'), '') else budget_notes end,
    urgency = case when p_updates ? 'urgency'
      then nullif(btrim(p_updates->>'urgency'), '') else urgency end,
    updated_at = timezone('utc', now())
  where id = p_lead_id
    and organization_id = p_organization_id
    and consent_status <> 'do_not_call'
    and status <> 'Do Not Call';
  return found;
end;
$$;

create or replace function public.book_slot_atomic_guarded(
  p_organization_id uuid,
  p_slot_id uuid,
  p_lead_id uuid,
  p_call_id uuid,
  p_generation bigint,
  p_notes text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_lead public.leads%rowtype;
  v_session public.conversation_sessions%rowtype;
  v_appointment_id uuid;
begin
  if p_organization_id is null or p_slot_id is null
     or p_lead_id is null or p_call_id is null
     or p_generation is null or p_generation < 0 then
    raise exception 'valid booking execution context is required';
  end if;
  perform 1
  from public.calls
  where id = p_call_id
    and organization_id = p_organization_id
  for update;

  select * into v_session
  from public.conversation_sessions
  where organization_id = p_organization_id
    and call_id = p_call_id
  for update;

  if not found
     or v_session.generation <> p_generation
     or v_session.interrupted then
    raise exception 'stale conversation execution';
  end if;
  if not exists (
    select 1 from public.calls
    where id = p_call_id
      and organization_id = p_organization_id
      and lead_id = p_lead_id
  ) then
    raise exception 'call and lead do not belong to the same organization';
  end if;
  select * into v_lead
  from public.leads
  where id = p_lead_id and organization_id = p_organization_id
  for share;
  if not found then raise exception 'lead not found'; end if;
  if v_lead.status = 'Do Not Call'
     or v_lead.consent_status IS DISTINCT FROM 'granted' then
    raise exception 'booking requires granted consent';
  end if;
  select public.book_slot_atomic(
    p_organization_id, p_slot_id, p_lead_id, p_call_id, p_notes
  ) into v_appointment_id;
  return v_appointment_id;
end;
$$;

create or replace function public.schedule_callback_atomic_guarded(
  p_organization_id uuid,
  p_lead_id uuid,
  p_call_id uuid,
  p_generation bigint,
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
  v_session public.conversation_sessions%rowtype;
begin
  if p_organization_id is null or p_lead_id is null
     or p_call_id is null or p_generation is null or p_generation < 0 then
    raise exception 'valid callback execution context is required';
  end if;
  perform 1
  from public.calls
  where id = p_call_id
    and organization_id = p_organization_id
  for update;

  select * into v_session
  from public.conversation_sessions
  where organization_id = p_organization_id
    and call_id = p_call_id
  for update;

  if not found
     or v_session.generation <> p_generation
     or v_session.interrupted then
    raise exception 'stale conversation execution';
  end if;
  if not exists (
    select 1 from public.calls
    where id = p_call_id
      and organization_id = p_organization_id
      and lead_id = p_lead_id
  ) then
    raise exception 'callback call and lead context mismatch';
  end if;
  return public.schedule_callback_atomic(
    p_organization_id, p_lead_id, p_call_id,
    p_scheduled_callback_at, p_callback_purpose, p_source, p_evidence_ref
  );
end;
$$;

create or replace function public.reserve_webhook_event_atomic(
  p_organization_id uuid,
  p_call_id uuid,
  p_event_key text,
  p_event_type text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.webhook_idempotency_keys%rowtype;
  v_reservation_id uuid;
begin
  if p_organization_id is null or p_call_id is null
     or p_event_key is null or btrim(p_event_key) = ''
     or p_event_type is null or btrim(p_event_type) = ''
     or length(p_event_key) > 255 then
    raise exception 'valid webhook event context is required';
  end if;
  if not exists (
    select 1 from public.calls
    where id = p_call_id and organization_id = p_organization_id
  ) then
    raise exception 'webhook call context mismatch';
  end if;
  insert into public.webhook_idempotency_keys (
    organization_id, call_id, event_key, event_type, state, response_json
  )
  values (
    p_organization_id, p_call_id, btrim(p_event_key), btrim(p_event_type),
    'in_progress', '{}'::jsonb
  )
  on conflict (organization_id, call_id, event_key) do nothing
  returning id into v_reservation_id;
  if v_reservation_id is not null then
    return jsonb_build_object(
      'reserved', true,
      'state', 'in_progress',
      'response', '{}'::jsonb
    );
  end if;
  select * into v_existing
  from public.webhook_idempotency_keys
  where organization_id = p_organization_id
    and call_id = p_call_id
    and event_key = btrim(p_event_key)
  for update;
  if not found then raise exception 'could not reconcile webhook idempotency key'; end if;
  if v_existing.event_type <> btrim(p_event_type) then
    raise exception 'webhook idempotency key event type mismatch';
  end if;
  if v_existing.state = 'in_progress'
     and v_existing.updated_at <= timezone('utc', now()) - interval '15 minutes' then
    update public.webhook_idempotency_keys
    set state = 'abandoned',
        updated_at = timezone('utc', now())
    where id = v_existing.id;
    return jsonb_build_object(
      'reserved', false,
      'state', 'abandoned',
      'response', v_existing.response_json
    );
  end if;
  return jsonb_build_object(
    'reserved', false,
    'state', v_existing.state,
    'response', v_existing.response_json
  );
end;
$$;

create or replace function public.complete_webhook_event(
  p_organization_id uuid,
  p_call_id uuid,
  p_event_key text,
  p_response_json jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_organization_id is null or p_call_id is null
     or p_event_key is null or btrim(p_event_key) = ''
     or p_response_json is null
     or jsonb_typeof(p_response_json) <> 'object' then
    raise exception 'valid webhook completion context is required';
  end if;
  update public.webhook_idempotency_keys
  set state = 'completed',
      response_json = p_response_json,
      updated_at = timezone('utc', now())
  where organization_id = p_organization_id
    and call_id = p_call_id
    and event_key = btrim(p_event_key)
    and state = 'in_progress';
  return found;
end;
$$;

revoke execute on function public.set_conversation_generation(uuid, uuid, bigint, boolean)
  from public, anon, authenticated;
revoke execute on function public.set_conversation_state(uuid, uuid, bigint, boolean, jsonb)
  from public, anon, authenticated;
revoke execute on function public.is_conversation_execution_current(uuid, uuid, bigint)
  from public, anon, authenticated;
revoke execute on function public.mark_do_not_call_atomic(uuid, uuid, uuid, bigint, text, text)
  from public, anon, authenticated;
revoke execute on function public.save_lead_atomic_guarded(uuid, uuid, uuid, bigint, jsonb)
  from public, anon, authenticated;
revoke execute on function public.book_slot_atomic_guarded(uuid, uuid, uuid, uuid, bigint, text)
  from public, anon, authenticated;
revoke execute on function public.schedule_callback_atomic_guarded(uuid, uuid, uuid, bigint, timestamptz, text, text, text)
  from public, anon, authenticated;
revoke execute on function public.reserve_webhook_event_atomic(uuid, uuid, text, text)
  from public, anon, authenticated;
revoke execute on function public.complete_webhook_event(uuid, uuid, text, jsonb)
  from public, anon, authenticated;

grant execute on function public.set_conversation_generation(uuid, uuid, bigint, boolean) to service_role;
grant execute on function public.set_conversation_state(uuid, uuid, bigint, boolean, jsonb) to service_role;
grant execute on function public.is_conversation_execution_current(uuid, uuid, bigint) to service_role;
grant execute on function public.mark_do_not_call_atomic(uuid, uuid, uuid, bigint, text, text) to service_role;
grant execute on function public.save_lead_atomic_guarded(uuid, uuid, uuid, bigint, jsonb) to service_role;
grant execute on function public.book_slot_atomic_guarded(uuid, uuid, uuid, uuid, bigint, text) to service_role;
grant execute on function public.schedule_callback_atomic_guarded(uuid, uuid, uuid, bigint, timestamptz, text, text, text) to service_role;
grant execute on function public.reserve_webhook_event_atomic(uuid, uuid, text, text) to service_role;
grant execute on function public.complete_webhook_event(uuid, uuid, text, jsonb) to service_role;

revoke execute on function public.book_slot_atomic(uuid, uuid, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.book_slot_atomic(uuid, uuid, uuid, uuid, text) to service_role;

commit;
