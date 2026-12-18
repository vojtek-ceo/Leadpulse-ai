import { readFile } from "node:fs/promises";
import path from "node:path";

export type SecurityCheck = {
  name: string;
  passed: boolean;
  detail: string;
};

export async function runStaticSecurityChecks(
  repositoryRoot: string,
): Promise<SecurityCheck[]> {
  const sqlPath = path.join(repositoryRoot, "supabase", "schema.sql");
  const sql = await readFile(sqlPath, "utf8");
  const envExamplePath = path.join(repositoryRoot, "voice-server", ".env.example");
  const envExample = await readFile(envExamplePath, "utf8");

  const checks: SecurityCheck[] = [
    {
      name: "RPC privileges revoked from public and anon",
      passed: [
        "revoke execute on function public.book_slot_atomic",
        "revoke execute on function public.cancel_appointment_atomic",
        "from public, anon, authenticated",
      ].every((fragment) => sql.includes(fragment)),
      detail: "Book/cancel RPC execute privileges must be restricted.",
    },
    {
      name: "RPC service role grants",
      passed: sql.includes("grant execute on function public.book_slot_atomic") &&
        sql.includes("grant execute on function public.cancel_appointment_atomic") &&
        sql.includes("grant execute on function public.reserve_callback_dispatch_atomic") &&
        sql.includes("grant execute on function public.schedule_callback_atomic"),
      detail: "Privileged RPCs should be callable only by the service role.",
    },
    {
      name: "Tenant RLS enabled",
      passed: [
        "organizations",
        "organization_integrations",
        "leads",
        "calls",
        "appointments",
        "trust_events",
      ].every((table) =>
        sql.includes(`alter table public.${table} enable row level security`)),
      detail: "Core tenant tables must enable RLS.",
    },
    {
      name: "Integration secrets denied to clients",
      passed: sql.includes("revoke select (account_sid, api_key_sid, encrypted_secret, webhook_signing_secret_enc)") &&
        sql.includes("from anon, authenticated"),
      detail: "Integration secret columns must not be directly selectable.",
    },
    {
      name: "Outbound calls disabled by default",
      passed: /^ENABLE_OUTBOUND_CALLS=false$/m.test(envExample),
      detail: "The example environment must keep outbound calls disabled.",
    },
    {
      name: "Composite nullable foreign keys preserve tenant IDs",
      passed: [
        "on delete set null (lead_id)",
        "on delete set null (call_id)",
        "on delete set null (booked_call_id)",
      ].every((fragment) => sql.includes(fragment)),
      detail: "Selective SET NULL actions may null only nullable reference IDs.",
    },
    {
      name: "Organization membership is created atomically",
      passed: sql.includes("create_organization_for_current_user") &&
        !sql.includes("with check (is_demo = false)"),
      detail: "Clients must not self-attach to arbitrary organizations.",
    },
    {
      name: "Callback dispatch requires audited consent and idempotency",
      passed: sql.includes("matching callback consent audit is required") &&
        sql.includes("call_idempotency_keys") &&
        sql.includes("reserve_callback_dispatch_atomic") &&
        sql.includes("schedule_callback_atomic"),
      detail: "Callback jobs need a matching consent audit and reservation RPC.",
    },
  ];

  return checks;
}
