begin;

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

commit;
