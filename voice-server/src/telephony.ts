import twilio from "twilio";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";
import { decryptSecret } from "./crypto.js";

export type ActiveTwilioIntegration = {
  id: string;
  organization_id: string;
  mode: "production" | "demo";
  status: string;
  account_sid: string;
  api_key_sid: string;
  encrypted_secret: string;
  webhook_signing_secret_enc: string | null;
  revoked_at: string | null;
};

export function requestHash(value: unknown): string {
  const canonicalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonicalize);
    if (item && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, nested]) => [key, canonicalize(nested)]),
      );
    }
    return item;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

export function validateTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: Record<string, unknown>,
): boolean {
  if (!signature) return false;
  return twilio.validateRequest(authToken, signature, url, params);
}

export function xmlEscape(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function getActiveTwilioIntegration(
  supabase: SupabaseClient,
  organizationId: string,
  mode: "production" | "demo",
): Promise<ActiveTwilioIntegration | null> {
  const { data, error } = await supabase
    .from("organization_integrations")
    .select(
      "id, organization_id, mode, status, account_sid, api_key_sid, encrypted_secret, webhook_signing_secret_enc, revoked_at",
    )
    .eq("organization_id", organizationId)
    .eq("provider", "twilio")
    .eq("mode", mode)
    .eq("status", "connected")
    .is("revoked_at", null)
    .maybeSingle();
  if (error) throw error;
  return data as ActiveTwilioIntegration | null;
}

export async function syncOrganizationPhoneNumbers(
  supabase: SupabaseClient,
  organizationId: string,
  integrationId: string,
  phoneNumbers: string[],
): Promise<{ registered: number; skipped: number }> {
  let registered = 0;
  let skipped = 0;
  for (const phoneNumber of phoneNumbers) {
    if (!/^\+[1-9]\d{1,14}$/.test(phoneNumber)) {
      skipped += 1;
      continue;
    }

    const existing = await supabase
      .from("organization_phone_numbers")
      .select("organization_id, twilio_integration_id")
      .eq("phone_number", phoneNumber)
      .maybeSingle();
    if (existing.error) throw existing.error;
    if (existing.data && existing.data.organization_id !== organizationId) {
      skipped += 1;
      continue;
    }
    if (existing.data) {
      const updated = await supabase
        .from("organization_phone_numbers")
        .update({
          twilio_integration_id: integrationId,
          is_active: true,
        })
        .eq("organization_id", organizationId)
        .eq("phone_number", phoneNumber);
      if (updated.error) throw updated.error;
      registered += 1;
      continue;
    }

    const inserted = await supabase
      .from("organization_phone_numbers")
      .insert({
        organization_id: organizationId,
        phone_number: phoneNumber,
        twilio_integration_id: integrationId,
        is_active: true,
      })
      .select("id")
      .maybeSingle();
    if (inserted.error) throw inserted.error;
    if (inserted.data) registered += 1;
  }
  return { registered, skipped };
}

export function getTwilioWebhookSecret(
  integration: ActiveTwilioIntegration,
  config: AppConfig,
): string {
  if (integration.webhook_signing_secret_enc) {
    return decryptSecret(integration.webhook_signing_secret_enc, config.INTEGRATION_ENCRYPTION_KEY);
  }
  if (integration.mode === "demo" && config.TWILIO_WEBHOOK_AUTH_TOKEN) {
    return config.TWILIO_WEBHOOK_AUTH_TOKEN;
  }
  throw new Error("Twilio webhook signing secret is not configured");
}

export function createTwilioClient(
  integration: ActiveTwilioIntegration,
  config: AppConfig,
) {
  const apiKeySecret = decryptSecret(
    integration.encrypted_secret,
    config.INTEGRATION_ENCRYPTION_KEY,
  );
  return twilio(integration.api_key_sid, apiKeySecret, {
    accountSid: integration.account_sid,
  });
}

export type CallStatus =
  | "initiated"
  | "ringing"
  | "in-progress"
  | "completed"
  | "failed"
  | "busy"
  | "no-answer"
  | "canceled";

export function mapTwilioCallStatus(status: unknown): CallStatus | null {
  const statusMap: Record<string, CallStatus> = {
    queued: "initiated",
    initiated: "initiated",
    ringing: "ringing",
    "in-progress": "in-progress",
    completed: "completed",
    failed: "failed",
    busy: "busy",
    "no-answer": "no-answer",
    canceled: "canceled",
  };
  return typeof status === "string" ? statusMap[status] ?? null : null;
}

export function nextSafeCallStatus(
  currentStatus: string,
  nextStatus: CallStatus,
): CallStatus | null {
  const rank: Record<string, number> = {
    initiated: 1,
    ringing: 2,
    "in-progress": 3,
    completed: 4,
    failed: 4,
    busy: 4,
    "no-answer": 4,
    canceled: 4,
  };
  const terminalStatuses = new Set([
    "completed",
    "failed",
    "busy",
    "no-answer",
    "canceled",
  ]);
  if (terminalStatuses.has(currentStatus)) return null;
  if ((rank[nextStatus] ?? 0) < (rank[currentStatus] ?? 0)) return null;
  return nextStatus;
}
