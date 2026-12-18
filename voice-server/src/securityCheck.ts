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
        sql.includes("grant execute on function public.cancel_appointment_atomic"),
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
  ];

  return checks;
}
