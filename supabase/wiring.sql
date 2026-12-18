-- LeadPulse enterprise wiring hardening
-- Safe to execute repeatedly in Supabase SQL Editor.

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

revoke execute on function public.is_org_admin(uuid) from public, anon;
grant execute on function public.is_org_admin(uuid) to authenticated, service_role;
revoke execute on function public.is_org_member(uuid) from public, anon;
grant execute on function public.is_org_member(uuid) to authenticated, service_role;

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
  v_slug text;
  v_suffix integer := 0;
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

  v_slug := lower(regexp_replace(btrim(p_slug), '[^a-z0-9]+', '-', 'g'));
  v_slug := trim(both '-' from v_slug);
  if v_slug = '' then
    v_slug := 'organization';
  end if;

  loop
    exit when not exists (
      select 1
      from public.organizations
      where slug = v_slug
        and is_demo = false
    );
    v_suffix := v_suffix + 1;
    v_slug := regexp_replace(v_slug, '-[0-9]+$', '') || '-' || v_suffix::text;
  end loop;

  insert into public.organizations (
    name, slug, industry, default_language, timezone, is_demo
  )
  values (
    btrim(p_name),
    v_slug,
    nullif(btrim(p_industry), ''),
    p_default_language,
    coalesce(nullif(btrim(p_timezone), ''), 'UTC'),
    false
  )
  returning id into v_organization_id;

  insert into public.organization_members (organization_id, user_id, role)
  values (v_organization_id, v_user_id, 'owner');

  return v_organization_id;
end;
$$;

revoke execute on function public.create_organization_for_current_user(text, text, text, text, text)
  from public, anon;
grant execute on function public.create_organization_for_current_user(text, text, text, text, text)
  to authenticated;

create or replace function public.update_lead_status(
  p_organization_id uuid,
  p_lead_id uuid,
  p_status text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'authentication is required';
  end if;
  if not public.is_org_member(p_organization_id) then
    raise exception 'not a member of this organization';
  end if;
  if p_status not in ('New', 'Contacted', 'Qualified', 'Booked', 'Follow-up', 'Lost', 'Do Not Call') then
    raise exception 'invalid lead status';
  end if;

  update public.leads
  set status = p_status,
      consent_status = case when p_status = 'Do Not Call' then 'do_not_call' else consent_status end,
      updated_at = timezone('utc', now())
  where id = p_lead_id
    and organization_id = p_organization_id;

  return found;
end;
$$;

revoke execute on function public.update_lead_status(uuid, uuid, text) from public, anon;
grant execute on function public.update_lead_status(uuid, uuid, text) to authenticated;

create or replace function public.update_agent_config(
  p_organization_id uuid,
  p_language text,
  p_agent_name text,
  p_welcome_greeting text,
  p_services_summary text,
  p_qualification_goals text,
  p_handoff_guidelines text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_config_id uuid;
begin
  if auth.uid() is null then
    raise exception 'authentication is required';
  end if;
  if not public.is_org_admin(p_organization_id) then
    raise exception 'organization owner or admin role required';
  end if;
  if p_language not in ('en-US', 'cs-CZ') then
    raise exception 'unsupported organization language';
  end if;

  insert into public.agent_configs (
    organization_id,
    agent_name,
    language,
    welcome_greeting,
    services_summary,
    qualification_goals,
    handoff_guidelines,
    is_active
  )
  values (
    p_organization_id,
    btrim(p_agent_name),
    p_language,
    nullif(btrim(p_welcome_greeting), ''),
    nullif(btrim(p_services_summary), ''),
    nullif(btrim(p_qualification_goals), ''),
    nullif(btrim(p_handoff_guidelines), ''),
    true
  )
  on conflict (organization_id, language) where is_active = true
  do update set
    agent_name = excluded.agent_name,
    welcome_greeting = excluded.welcome_greeting,
    services_summary = excluded.services_summary,
    qualification_goals = excluded.qualification_goals,
    handoff_guidelines = excluded.handoff_guidelines,
    updated_at = timezone('utc', now())
  returning id into v_config_id;

  return v_config_id;
end;
$$;

revoke execute on function public.update_agent_config(uuid, text, text, text, text, text, text)
  from public, anon;
grant execute on function public.update_agent_config(uuid, text, text, text, text, text, text)
  to authenticated;

-- Re-apply tenant read policies idempotently.
-- Every policy is dropped before it is recreated, including organization_integrations.
alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;
alter table public.integration_audit_logs enable row level security;
alter table public.tool_executions enable row level security;
alter table public.trust_events enable row level security;

drop policy if exists organizations_member_select on public.organizations;
create policy organizations_member_select on public.organizations
  for select to authenticated
  using (public.is_org_member(id));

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
      'alter table public.%I enable row level security',
      table_name
    );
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
end $$;

-- Dashboard reads use these tables; RLS policies below restrict each row to members.
-- All client-side writes use authenticated SECURITY DEFINER RPCs or the voice server.
revoke all privileges on table public.agent_configs, public.leads, public.calls
  from anon, authenticated;
grant select on table public.agent_configs, public.leads, public.calls
  to authenticated;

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
