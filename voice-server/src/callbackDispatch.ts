import { timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";
import { getActiveTwilioIntegration, createTwilioClient, requestHash } from "./telephony.js";
import { localeSchema, voiceSchema, e164Schema } from "./validators.js";
import { log } from "./logger.js";

type DueCallback = {
  id: string;
  organization_id: string;
  phone: string | null;
  callback_purpose: string;
  scheduled_callback_at: string;
  is_demo: boolean;
};

export function isValidDispatchBearer(
  authorization: string | undefined,
  expectedSecret: string | undefined,
): boolean {
  if (!authorization?.startsWith("Bearer ") || !expectedSecret) return false;
  const provided = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(expectedSecret);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function callbackDispatchIdentity(callback: DueCallback) {
  const key = `callback:${callback.id}:${Date.parse(callback.scheduled_callback_at)}`;
  const hash = requestHash({
    organizationId: callback.organization_id,
    leadId: callback.id,
    scheduledCallbackAt: callback.scheduled_callback_at,
    callbackPurpose: callback.callback_purpose,
  });
  return { key, hash };
}

async function writeDispatchAudit(
  supabase: SupabaseClient,
  callback: DueCallback,
  callId: string | null,
  decision: string,
  result: Record<string, unknown>,
) {
  const [toolResult, eventResult] = await Promise.all([
    supabase.from("tool_executions").insert({
      organization_id: callback.organization_id,
      call_id: callId,
      tool_name: "schedule_callback.dispatch",
      arguments_json: { leadId: callback.id },
      result_json: result,
      duration_ms: 0,
    }),
    supabase.from("trust_events").insert({
      organization_id: callback.organization_id,
      call_id: callId,
      lead_id: callback.id,
      event_type: "callback_dispatch",
      decision,
      reason: typeof result.reason === "string" ? result.reason : null,
      metadata_json: { callbackRequested: true },
    }),
  ]);
  if (toolResult.error || eventResult.error) {
    throw new Error("Could not persist callback dispatch audit");
  }
}

async function markDispatchFailed(
  supabase: SupabaseClient,
  callback: DueCallback,
  callId: string,
  reason: string,
) {
  const [callUpdate, keyUpdate, leadUpdate] = await Promise.all([
    supabase.from("calls")
      .update({ status: "failed", error_message: reason })
      .eq("id", callId)
      .eq("organization_id", callback.organization_id),
    supabase.from("call_idempotency_keys")
      .update({ state: "failed", response_json: { error: reason } })
      .eq("organization_id", callback.organization_id)
      .eq("call_id", callId),
    supabase.from("leads")
      .update({ callback_status: "failed" })
      .eq("id", callback.id)
      .eq("organization_id", callback.organization_id)
      .eq("callback_status", "scheduled"),
  ]);
  if (callUpdate.error || keyUpdate.error || leadUpdate.error) {
    throw new Error("Could not record callback dispatch failure");
  }
}

export async function dispatchDueCallbacks(
  supabase: SupabaseClient,
  config: AppConfig,
  batchSize = 20,
): Promise<{ dispatched: number; skipped: number; failed: number }> {
  if (config.ENABLE_OUTBOUND_CALLS !== "true") {
    throw new Error("Outbound calls are disabled");
  }

  const { data: dueCallbacks, error } = await supabase
    .from("leads")
    .select("id, organization_id, phone, callback_purpose, scheduled_callback_at, is_demo")
    .eq("consent_status", "callback_requested")
    .eq("callback_status", "scheduled")
    .lte("scheduled_callback_at", new Date().toISOString())
    .order("scheduled_callback_at", { ascending: true })
    .limit(Math.min(Math.max(batchSize, 1), 50));
  if (error) throw new Error("Could not load due callback requests");

  let dispatched = 0;
  let skipped = 0;
  let failed = 0;
  for (const callback of (dueCallbacks ?? []) as DueCallback[]) {
    const identity = callbackDispatchIdentity(callback);
    const { data: reservation, error: reserveError } = await supabase.rpc(
      "reserve_callback_dispatch_atomic",
      {
        p_organization_id: callback.organization_id,
        p_lead_id: callback.id,
        p_idempotency_key: identity.key,
        p_request_hash: identity.hash,
      },
    );
    if (reserveError || !reservation || typeof reservation !== "object") {
      skipped += 1;
      log("warn", "callback_dispatch_reservation_rejected", {
        organizationId: callback.organization_id,
        leadId: callback.id,
      });
      continue;
    }

    const dispatch = reservation as Record<string, unknown>;
    if (dispatch.reserved !== true || typeof dispatch.callId !== "string") {
      skipped += 1;
      continue;
    }
    const callId = dispatch.callId;

    try {
      if (!callback.phone || !e164Schema.safeParse(callback.phone).success) {
        await markDispatchFailed(supabase, callback, callId, "Lead phone is invalid");
        await writeDispatchAudit(supabase, callback, callId, "rejected", { reason: "Invalid phone" });
        failed += 1;
        continue;
      }

      const { data: organization, error: organizationError } = await supabase
        .from("organizations")
        .select("is_demo, default_language")
        .eq("id", callback.organization_id)
        .maybeSingle();
      if (organizationError || !organization ||
          (organization.is_demo && config.APP_ENV === "production")) {
        await markDispatchFailed(supabase, callback, callId, "Organization mode is unavailable");
        await writeDispatchAudit(supabase, callback, callId, "rejected", { reason: "Organization mode rejected" });
        failed += 1;
        continue;
      }

      const mode = organization.is_demo ? "demo" : "production";
      const integration = await getActiveTwilioIntegration(
        supabase,
        callback.organization_id,
        mode,
      );
      if (!integration) {
        await markDispatchFailed(supabase, callback, callId, "Customer Twilio integration unavailable");
        await writeDispatchAudit(supabase, callback, callId, "rejected", { reason: "Twilio integration unavailable" });
        failed += 1;
        continue;
      }

      const client = createTwilioClient(integration, config);
      const numbers = await client.incomingPhoneNumbers.list({ limit: 100 });
      const sourceNumber = numbers.find((number) =>
        number.capabilities.voice && e164Schema.safeParse(number.phoneNumber).success);
      if (!sourceNumber) {
        await markDispatchFailed(supabase, callback, callId, "No voice-enabled customer number");
        await writeDispatchAudit(supabase, callback, callId, "rejected", { reason: "No customer voice number" });
        failed += 1;
        continue;
      }

      const language = localeSchema.parse(organization.default_language);
      const { data: agent, error: agentError } = await supabase
        .from("agent_configs")
        .select("voice")
        .eq("organization_id", callback.organization_id)
        .eq("language", language)
        .eq("is_active", true)
        .maybeSingle();
      if (agentError) throw new Error("Could not load callback voice configuration");
      const voice = agent?.voice ? voiceSchema.parse(agent.voice) : undefined;
      if (!config.PUBLIC_VOICE_URL) {
        await markDispatchFailed(supabase, callback, callId, "Voice server public URL is not configured");
        await writeDispatchAudit(supabase, callback, callId, "rejected", { reason: "Voice server URL unavailable" });
        failed += 1;
        continue;
      }

      const parameters = new URLSearchParams({
        organizationId: callback.organization_id,
        callId,
        language,
      });
      if (voice) parameters.set("voice", voice);
      const baseUrl = config.PUBLIC_VOICE_URL.replace(/\/$/, "");
      const twilioCall = await client.calls.create({
        to: callback.phone,
        from: sourceNumber.phoneNumber,
        url: `${baseUrl}/twiml?${parameters.toString()}`,
        method: "POST",
        statusCallback: `${baseUrl}/webhooks/twilio/status`,
        statusCallbackMethod: "POST",
        statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
      });

      const [callUpdate, keyUpdate, leadUpdate] = await Promise.all([
        supabase.from("calls")
          .update({ call_sid: twilioCall.sid, status: "ringing" })
          .eq("id", callId)
          .eq("organization_id", callback.organization_id),
        supabase.from("call_idempotency_keys")
          .update({
            state: "completed",
            response_json: { status: "dispatched", callId, callSid: twilioCall.sid },
          })
          .eq("organization_id", callback.organization_id)
          .eq("call_id", callId),
        supabase.from("leads")
          .update({ callback_status: "dispatched" })
          .eq("id", callback.id)
          .eq("organization_id", callback.organization_id)
          .eq("callback_status", "scheduled"),
      ]);
      if (callUpdate.error || keyUpdate.error || leadUpdate.error) {
        throw new Error("Twilio accepted callback but database reconciliation failed");
      }
      await writeDispatchAudit(supabase, callback, callId, "dispatched", {
        dispatched: true,
        callSid: twilioCall.sid,
      });
      dispatched += 1;
    } catch (error) {
      const { error: stateError } = await supabase
        .from("call_idempotency_keys")
        .update({
          state: "ambiguous",
          response_json: { error: "Callback dispatch outcome is ambiguous" },
        })
        .eq("organization_id", callback.organization_id)
        .eq("call_id", callId);
      if (stateError) throw new Error("Could not preserve ambiguous callback state");
      await writeDispatchAudit(supabase, callback, callId, "ambiguous", {
        reason: "Callback dispatch requires reconciliation",
      });
      log("error", "callback_dispatch_ambiguous", {
        organizationId: callback.organization_id,
        callId,
        errorType: error instanceof Error ? error.name : "Unknown",
      });
      failed += 1;
    }
  }
  return { dispatched, skipped, failed };
}
