import type { SupabaseClient } from "@supabase/supabase-js";
import { e164Schema } from "./validators.js";
import { xmlEscape, type ActiveTwilioIntegration } from "./telephony.js";

export type InboundWebhookPayload = {
  callSid: string;
  from: string;
  to: string;
};

export type InboundPhoneResolution =
  | {
      status: "resolved";
      organizationId: string;
      isDemo: boolean;
      integration: ActiveTwilioIntegration;
    }
  | { status: "unknown" }
  | { status: "inactive" }
  | { status: "ambiguous" }
  | { status: "integration_unavailable" }
  | { status: "database_error"; message: string };

export type InboundCallInitialization =
  | {
      status: "created" | "duplicate";
      callId: string;
      organizationId: string;
      leadId: string | null;
      isDemo: boolean;
    }
  | { status: "database_error"; message: string };

export function normalizeTwilioPhoneNumber(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let normalized = value.trim();
  normalized = normalized.replace(/[\s().-]/g, "");
  if (normalized.startsWith("00")) normalized = `+${normalized.slice(2)}`;
  if (/^\d{7,15}$/.test(normalized)) normalized = `+${normalized}`;
  return e164Schema.safeParse(normalized).success ? normalized : null;
}

export function parseInboundWebhookPayload(
  body: Record<string, unknown>,
): InboundWebhookPayload | null {
  const callSid = typeof body.CallSid === "string" ? body.CallSid.trim() : "";
  const from = normalizeTwilioPhoneNumber(body.From);
  const to = normalizeTwilioPhoneNumber(body.To);
  if (!/^CA[a-zA-Z0-9]{32}$/.test(callSid) || !from || !to) return null;
  return { callSid, from, to };
}

export async function resolveInboundPhoneNumber(
  supabase: SupabaseClient,
  phoneNumber: string,
): Promise<InboundPhoneResolution> {
  const { data: mappings, error: mappingError } = await supabase
    .from("organization_phone_numbers")
    .select("organization_id, twilio_integration_id, is_active")
    .eq("phone_number", phoneNumber)
    .limit(2);
  if (mappingError) {
    return { status: "database_error", message: "Could not resolve inbound phone number" };
  }
  if (!mappings || mappings.length === 0) return { status: "unknown" };
  if (mappings.length !== 1) return { status: "ambiguous" };

  const mapping = mappings[0] as {
    organization_id: string;
    twilio_integration_id: string;
    is_active: boolean;
  };
  if (!mapping.is_active) return { status: "inactive" };

  const { data: organization, error: organizationError } = await supabase
    .from("organizations")
    .select("id, is_demo")
    .eq("id", mapping.organization_id)
    .maybeSingle();
  if (organizationError) {
    return { status: "database_error", message: "Could not resolve inbound organization" };
  }
  if (!organization || organization.id !== mapping.organization_id) {
    return { status: "unknown" };
  }

  const { data: integration, error: integrationError } = await supabase
    .from("organization_integrations")
    .select(
      "id, organization_id, mode, status, account_sid, api_key_sid, encrypted_secret, webhook_signing_secret_enc, revoked_at",
    )
    .eq("id", mapping.twilio_integration_id)
    .eq("organization_id", mapping.organization_id)
    .eq("provider", "twilio")
    .eq("status", "connected")
    .is("revoked_at", null)
    .maybeSingle();
  if (integrationError) {
    return { status: "database_error", message: "Could not resolve inbound Twilio integration" };
  }
  if (!integration) return { status: "integration_unavailable" };
  if (integration.organization_id !== mapping.organization_id ||
      integration.mode !== (organization.is_demo ? "demo" : "production")) {
    return { status: "integration_unavailable" };
  }

  return {
    status: "resolved",
    organizationId: mapping.organization_id,
    isDemo: organization.is_demo,
    integration: integration as ActiveTwilioIntegration,
  };
}

export async function initializeInboundCall(
  supabase: SupabaseClient,
  payload: InboundWebhookPayload,
  organizationId: string,
  isDemo: boolean,
  language: string,
): Promise<InboundCallInitialization> {
  const existing = await supabase
    .from("calls")
    .select("id, organization_id, lead_id, is_demo")
    .eq("call_sid", payload.callSid)
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (existing.error) {
    return { status: "database_error", message: "Could not reconcile inbound CallSid" };
  }
  if (existing.data) {
    if (existing.data.organization_id !== organizationId ||
        existing.data.is_demo !== isDemo) {
      return { status: "database_error", message: "Inbound call tenant mismatch" };
    }
    return {
      status: "duplicate",
      callId: existing.data.id,
      organizationId: existing.data.organization_id,
      leadId: existing.data.lead_id,
      isDemo: existing.data.is_demo,
    };
  }

  const lead = await supabase
    .from("leads")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("phone", payload.from)
    .limit(2);
  if (lead.error) {
    return { status: "database_error", message: "Could not resolve inbound caller" };
  }
  if (lead.data && lead.data.length > 1) {
    return { status: "database_error", message: "Inbound caller is ambiguous" };
  }
  const leadId = lead.data?.[0]?.id ?? null;

  const inserted = await supabase
    .from("calls")
    .insert({
      organization_id: organizationId,
      lead_id: leadId,
      call_sid: payload.callSid,
      language,
      status: "ringing",
      is_demo: isDemo,
    })
    .select("id, organization_id, lead_id, is_demo")
    .single();
  if (inserted.error || !inserted.data) {
    return { status: "database_error", message: "Could not initialize inbound call" };
  }

  return {
    status: "created",
    callId: inserted.data.id,
    organizationId: inserted.data.organization_id,
    leadId: inserted.data.lead_id,
    isDemo: inserted.data.is_demo,
  };
}

export function buildInboundConversationRelayTwiML(input: {
  publicVoiceUrl: string;
  callId: string;
  language: string;
  voice: string;
  welcomeGreeting: string;
  relayActionUrl?: string;
}): string {
  const baseUrl = input.publicVoiceUrl.replace(/\/$/, "");
  const relayUrl = `${baseUrl.replace(/^http/, "ws")}/conversation-relay?${new URLSearchParams({
    callId: input.callId,
  }).toString()}`;
  const relayActionUrl = input.relayActionUrl ?? `${baseUrl}/webhooks/twilio/relay-action`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `<Connect action="${xmlEscape(relayActionUrl)}" method="POST">`,
    `<ConversationRelay url="${xmlEscape(relayUrl)}" language="${xmlEscape(input.language)}" voice="${xmlEscape(input.voice)}" welcomeGreeting="${xmlEscape(input.welcomeGreeting)}" applicationReconnect="true">`,
    `<Parameter name="callId" value="${xmlEscape(input.callId)}"/>`,
    "</ConversationRelay>",
    "</Connect>",
    "</Response>",
  ].join("");
}
