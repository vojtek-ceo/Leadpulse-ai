# Supabase schema setup and verification

## Apply the schema

1. Confirm the Supabase project uses PostgreSQL 15 or newer. The schema uses
   column-targeted composite foreign-key `ON DELETE SET NULL` actions.
2. In the Supabase Dashboard, open **SQL Editor**, create a new query, paste the
   complete contents of `schema.sql`, and run it using the project owner role.
3. Keep the query result and project migration history with your deployment
   records. Re-running `schema.sql` is supported; it re-applies policies,
   triggers, RPC definitions, selective foreign-key actions, and deterministic
   demo seed rows.
4. Do not run this schema with a client/anon key. Do not place the service-role
   key in the dashboard or browser.

## Verify the live project

Run these checks in SQL Editor after applying the schema:

```sql
-- All application tables should report row_security = true.
select tablename, rowsecurity
from pg_tables
where schemaname = 'public'
  and tablename in (
    'organizations', 'organization_members', 'organization_integrations',
    'integration_audit_logs', 'agent_configs', 'leads', 'consent_audit',
    'calls', 'call_idempotency_keys', 'transcript_turns',
    'availability_slots', 'appointments', 'tool_executions', 'trust_events'
  )
order by tablename;

-- Confirm composite foreign keys only null the nullable reference ID.
select conrelid::regclass as table_name, conname, pg_get_constraintdef(oid)
from pg_constraint
where conname in (
  'calls_lead_org_fk', 'call_idempotency_lead_org_fk',
  'call_idempotency_call_org_fk', 'availability_slots_call_org_fk',
  'appointments_call_org_fk', 'trust_events_call_org_fk',
  'trust_events_lead_org_fk'
)
order by table_name::text, conname;

-- Authenticated users must not execute privileged booking/dispatch RPCs.
select
  has_function_privilege(
    'authenticated',
    'public.book_slot_atomic(uuid,uuid,uuid,uuid,text)',
    'EXECUTE'
  ) as authenticated_can_book,
  has_function_privilege(
    'authenticated',
    'public.cancel_appointment_atomic(uuid,uuid)',
    'EXECUTE'
  ) as authenticated_can_cancel,
  has_function_privilege(
    'authenticated',
    'public.reserve_callback_dispatch_atomic(uuid,uuid,text,text)',
    'EXECUTE'
  ) as authenticated_can_dispatch_callback,
  has_function_privilege(
    'authenticated',
    'public.schedule_callback_atomic(uuid,uuid,uuid,timestamptz,text,text,text)',
    'EXECUTE'
  ) as authenticated_can_schedule_callback,
  has_function_privilege(
    'service_role',
    'public.book_slot_atomic(uuid,uuid,uuid,uuid,text)',
    'EXECUTE'
  ) as service_role_can_book;
-- Expected: the first four values are false; service_role_can_book is true.

-- Authenticated clients must not directly read integration secret columns.
select
  has_column_privilege('authenticated', 'public.organization_integrations', 'encrypted_secret', 'SELECT')
    as authenticated_can_read_secret,
  has_table_privilege('authenticated', 'public.organization_integrations', 'SELECT')
    as authenticated_can_read_integration_table;
-- Expected: both values are false.
```

For tenant isolation, create two test users and two organizations through the
authenticated dashboard/RPC. Sign in as user A and verify the Supabase client
cannot select, update, or create rows belonging to organization B. Repeat with
user B against organization A. Also verify a direct insert into
`organization_members` cannot add the caller to an organization they do not
administer; organization creation should use
`create_organization_for_current_user`.

For booking concurrency, use two independent authenticated sessions against a
test organization and invoke the server-side `book_slot_atomic` with the same
slot at the same time. Exactly one call should succeed. Then cancel the
confirmed appointment through `cancel_appointment_atomic` and verify the slot
can be booked again. These live checks require a controlled test project and
must not use production phone numbers or trigger outbound calls.

## Callback dispatch operations

The voice server exposes `POST /internal/callbacks/dispatch`, intended to be
invoked by a trusted scheduler. Configure a random `CALLBACK_DISPATCH_SECRET`
of at least 32 characters in the voice-server environment and send it as
`Authorization: Bearer <secret>`. The optional JSON body may specify
`{"batchSize":20}` (1–50). Do not expose this endpoint or secret to browsers.

The dispatcher remains disabled unless `ENABLE_OUTBOUND_CALLS=true`; leave it
false until a test organization has verified its callback consent, Twilio
integration, source number, webhook URL, and status callback lifecycle. Calls
are placed through that organization's Twilio account. A result with an
ambiguous state is intentionally not retried automatically; reconcile it
against Twilio before taking action.
