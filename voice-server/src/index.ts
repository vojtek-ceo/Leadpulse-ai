import express, { type NextFunction, type Request, type Response } from "express";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { createSupabaseClients } from "./supabase.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { HttpError, resolveOrganization } from "./orgResolution.js";
import { verifyTwilioCredentials } from "./twilio.js";
import { verifyGeminiCapability } from "./gemini.js";
import { localeSchema, voiceSchema } from "./validators.js";
import { log } from "./logger.js";
import {
  createTwilioClient,
  getActiveTwilioIntegration,
  getTwilioWebhookSecret,
  mapTwilioCallStatus,
  requestHash,
  nextSafeCallStatus,
  validateTwilioSignature,
  xmlEscape,
} from "./telephony.js";
import { e164Schema } from "./validators.js";
import { handleConversationRelay } from "./conversationRelay.js";

const config = loadConfig();
const supabase = createSupabaseClients(config);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: false }));

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    appEnv: config.APP_ENV,
    outboundCallsEnabled: config.ENABLE_OUTBOUND_CALLS === "true",
  });
});

function requireIntegrationAdmin(role: "owner" | "admin" | "member") {
  if (role !== "owner" && role !== "admin") {
    throw new HttpError(403, "Organization owner or admin role required");
  }
}

function masked(value: string | null | undefined, visible = 4): string | null {
  if (!value) return null;
  if (value.length <= visible) return "••••";
  return `••••${value.slice(-visible)}`;
}

const twilioConnectSchema = z.object({
  accountSid: z.string().regex(/^AC[a-zA-Z0-9]{32}$/),
  apiKeySid: z.string().regex(/^SK[a-zA-Z0-9]{32}$/),
  apiKeySecret: z.string().min(16),
  webhookSigningSecret: z.string().min(16).optional(),
  mode: z.enum(["production", "demo"]).default("production"),
});

app.post("/api/integrations/twilio/connect", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  if (config.APP_ENV === "production" && req.body?.mode === "demo") {
    throw new HttpError(403, "Demo credentials cannot be connected in production");
  }

  const parsed = twilioConnectSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid Twilio credentials");

  const verification = await verifyTwilioCredentials(
    {
      accountSid: parsed.data.accountSid,
      apiKeySid: parsed.data.apiKeySid,
      apiKeySecret: parsed.data.apiKeySecret,
      webhookSigningSecret: parsed.data.webhookSigningSecret,
    },
    config,
  );

  await supabase.service
    .from("organization_integrations")
    .update({ revoked_at: new Date().toISOString(), status: "disconnected" })
    .eq("organization_id", resolved.organizationId)
    .eq("provider", "twilio")
    .eq("mode", parsed.data.mode)
    .is("revoked_at", null);

  const { data: integration, error: insertError } = await supabase.service
    .from("organization_integrations")
    .insert({
      organization_id: resolved.organizationId,
      provider: "twilio",
      mode: parsed.data.mode,
      status: verification.valid ? "connected" : "error",
      account_sid: parsed.data.accountSid,
      api_key_sid: parsed.data.apiKeySid,
      encrypted_secret: encryptSecret(parsed.data.apiKeySecret, config.INTEGRATION_ENCRYPTION_KEY),
      webhook_signing_secret_enc: parsed.data.webhookSigningSecret
        ? encryptSecret(parsed.data.webhookSigningSecret, config.INTEGRATION_ENCRYPTION_KEY)
        : null,
      key_hint: `api-key:${masked(parsed.data.apiKeySid, 6)}`,
      last_error: verification.valid ? null : verification.detail ?? "Twilio verification failed",
      last_verified_at: verification.valid ? new Date().toISOString() : null,
    })
    .select("id, organization_id, provider, mode, status, account_sid, api_key_sid, key_hint, last_error, last_verified_at")
    .single();
  if (insertError) throw new HttpError(500, "Could not store Twilio integration");

  await supabase.service.from("integration_audit_logs").insert({
    organization_id: resolved.organizationId,
    integration_id: integration.id,
    actor_user_id: resolved.userId,
    action: verification.valid ? "connected" : "failed",
    details_json: {
      provider: "twilio",
      mode: parsed.data.mode,
      valid: verification.valid,
      phoneNumberCount: verification.phoneNumberCount ?? null,
    },
  });

  res.status(verification.valid ? 200 : 422).json({
    status: integration.status,
    provider: "twilio",
    mode: integration.mode,
    accountSidHint: masked(integration.account_sid),
    apiKeySidHint: masked(integration.api_key_sid),
    keyHint: integration.key_hint,
    lastVerifiedAt: integration.last_verified_at,
    error: verification.valid ? null : "Twilio verification failed",
  });
});

app.post("/api/integrations/twilio/verify", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  const mode = z.enum(["production", "demo"]).catch(resolved.isDemo ? "demo" : "production").parse(req.body?.mode);

  const { data: integration, error } = await supabase.service
    .from("organization_integrations")
    .select("*")
    .eq("organization_id", resolved.organizationId)
    .eq("provider", "twilio")
    .eq("mode", mode)
    .is("revoked_at", null)
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not load Twilio integration");
  if (!integration) throw new HttpError(404, "Twilio integration not connected");

  const secret = decryptSecret(integration.encrypted_secret, config.INTEGRATION_ENCRYPTION_KEY);
  const webhookSigningSecret = integration.webhook_signing_secret_enc
    ? decryptSecret(integration.webhook_signing_secret_enc, config.INTEGRATION_ENCRYPTION_KEY)
    : undefined;
  const verification = await verifyTwilioCredentials({
    accountSid: integration.account_sid,
    apiKeySid: integration.api_key_sid,
    apiKeySecret: secret,
    webhookSigningSecret,
  }, config);

  await supabase.service
    .from("organization_integrations")
    .update({
      status: verification.valid ? "connected" : "error",
      last_error: verification.valid ? null : verification.detail ?? "Twilio verification failed",
      last_verified_at: verification.valid ? new Date().toISOString() : null,
    })
    .eq("id", integration.id);
  await supabase.service.from("integration_audit_logs").insert({
    organization_id: resolved.organizationId,
    integration_id: integration.id,
    actor_user_id: resolved.userId,
    action: verification.valid ? "verified" : "failed",
    details_json: {
      provider: "twilio",
      mode,
      valid: verification.valid,
      phoneNumberCount: verification.phoneNumberCount ?? null,
    },
  });

  res.status(verification.valid ? 200 : 422).json({
    status: verification.valid ? "connected" : "error",
    provider: "twilio",
    mode,
    accountSidHint: masked(integration.account_sid),
    apiKeySidHint: masked(integration.api_key_sid),
    lastVerifiedAt: verification.valid ? new Date().toISOString() : null,
    error: verification.valid ? null : "Twilio verification failed",
  });
});

app.post("/api/integrations/twilio/disconnect", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  const mode = z.enum(["production", "demo"]).catch(resolved.isDemo ? "demo" : "production").parse(req.body?.mode);

  const { data: integration } = await supabase.service
    .from("organization_integrations")
    .select("id")
    .eq("organization_id", resolved.organizationId)
    .eq("provider", "twilio")
    .eq("mode", mode)
    .is("revoked_at", null)
    .maybeSingle();
  if (!integration) throw new HttpError(404, "Twilio integration not connected");

  await supabase.service
    .from("organization_integrations")
    .update({
      status: "disconnected",
      revoked_at: new Date().toISOString(),
      encrypted_secret: null,
      webhook_signing_secret_enc: null,
      last_error: null,
    })
    .eq("id", integration.id);
  await supabase.service.from("integration_audit_logs").insert({
    organization_id: resolved.organizationId,
    integration_id: integration.id,
    actor_user_id: resolved.userId,
    action: "disconnected",
    details_json: { provider: "twilio", mode },
  });

  res.json({ status: "disconnected", provider: "twilio", mode });
});

const geminiConnectSchema = z.object({
  apiKey: z.string().min(16),
  mode: z.enum(["production", "demo"]).default("production"),
});

app.post("/api/integrations/gemini/connect", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  const parsed = geminiConnectSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid Gemini credentials");

  const verification = await verifyGeminiCapability(config, parsed.data.apiKey);

  await supabase.service
    .from("organization_integrations")
    .update({ revoked_at: new Date().toISOString(), status: "disconnected" })
    .eq("organization_id", resolved.organizationId)
    .eq("provider", "gemini")
    .eq("mode", parsed.data.mode)
    .is("revoked_at", null);

  const { data: integration, error } = await supabase.service
    .from("organization_integrations")
    .insert({
      organization_id: resolved.organizationId,
      provider: "gemini",
      mode: parsed.data.mode,
      status: verification.valid ? "connected" : "error",
      encrypted_secret: encryptSecret(parsed.data.apiKey, config.INTEGRATION_ENCRYPTION_KEY),
      key_hint: `gemini-key:${masked(parsed.data.apiKey, 6)}`,
      last_error: verification.valid ? null : verification.detail ?? "Gemini verification failed",
      last_verified_at: verification.valid ? new Date().toISOString() : null,
    })
    .select("id, provider, mode, status, key_hint, last_verified_at")
    .single();
  if (error) throw new HttpError(500, "Could not store Gemini integration");

  await supabase.service.from("integration_audit_logs").insert({
    organization_id: resolved.organizationId,
    integration_id: integration.id,
    actor_user_id: resolved.userId,
    action: verification.valid ? "connected" : "failed",
    details_json: {
      provider: "gemini",
      mode: parsed.data.mode,
      model: verification.model,
      streaming: verification.streaming,
      functionCalling: verification.functionCalling,
    },
  });

  res.status(verification.valid ? 200 : 422).json({
    status: integration.status,
    provider: "gemini",
    mode: integration.mode,
    keyHint: integration.key_hint,
    model: verification.model,
    streaming: verification.streaming,
    functionCalling: verification.functionCalling,
    lastVerifiedAt: integration.last_verified_at,
    error: verification.valid ? null : "Gemini verification failed",
  });
});

app.post("/api/integrations/gemini/verify", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  const mode = z.enum(["production", "demo"]).catch(resolved.isDemo ? "demo" : "production").parse(req.body?.mode);
  const { data: integration, error } = await supabase.service
    .from("organization_integrations")
    .select("*")
    .eq("organization_id", resolved.organizationId)
    .eq("provider", "gemini")
    .eq("mode", mode)
    .is("revoked_at", null)
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not load Gemini integration");
  if (!integration) throw new HttpError(404, "Gemini integration not connected");

  const apiKey = decryptSecret(integration.encrypted_secret, config.INTEGRATION_ENCRYPTION_KEY);
  const verification = await verifyGeminiCapability(config, apiKey);
  await supabase.service
    .from("organization_integrations")
    .update({
      status: verification.valid ? "connected" : "error",
      last_error: verification.valid ? null : verification.detail ?? "Gemini verification failed",
      last_verified_at: verification.valid ? new Date().toISOString() : null,
    })
    .eq("id", integration.id);
  await supabase.service.from("integration_audit_logs").insert({
    organization_id: resolved.organizationId,
    integration_id: integration.id,
    actor_user_id: resolved.userId,
    action: verification.valid ? "verified" : "failed",
    details_json: {
      provider: "gemini",
      mode,
      model: verification.model,
      streaming: verification.streaming,
      functionCalling: verification.functionCalling,
    },
  });

  res.status(verification.valid ? 200 : 422).json({
    status: verification.valid ? "connected" : "error",
    provider: "gemini",
    mode,
    keyHint: integration.key_hint,
    model: verification.model,
    streaming: verification.streaming,
    functionCalling: verification.functionCalling,
    lastVerifiedAt: verification.valid ? new Date().toISOString() : null,
    error: verification.valid ? null : "Gemini verification failed",
  });
});

app.post("/api/integrations/gemini/disconnect", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  const mode = z.enum(["production", "demo"]).catch(resolved.isDemo ? "demo" : "production").parse(req.body?.mode);
  const { data: integration } = await supabase.service
    .from("organization_integrations")
    .select("id")
    .eq("organization_id", resolved.organizationId)
    .eq("provider", "gemini")
    .eq("mode", mode)
    .is("revoked_at", null)
    .maybeSingle();
  if (!integration) throw new HttpError(404, "Gemini integration not connected");

  await supabase.service
    .from("organization_integrations")
    .update({
      status: "disconnected",
      revoked_at: new Date().toISOString(),
      encrypted_secret: null,
      key_hint: null,
      last_error: null,
    })
    .eq("id", integration.id);
  await supabase.service.from("integration_audit_logs").insert({
    organization_id: resolved.organizationId,
    integration_id: integration.id,
    actor_user_id: resolved.userId,
    action: "disconnected",
    details_json: { provider: "gemini", mode },
  });

  res.json({ status: "disconnected", provider: "gemini", mode });
});

const triggerCallSchema = z.object({
  leadId: z.string().uuid(),
  fromPhoneNumber: e164Schema.optional(),
  language: localeSchema.optional(),
  voice: voiceSchema.optional(),
  triggerType: z.enum(["marketing", "callback"]).default("marketing"),
  callbackPurpose: z.string().trim().min(1).max(240).optional(),
  scheduledCallbackAt: z.iso.datetime().optional(),
});

app.post("/api/leads/trigger-call", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  requireIntegrationAdmin(resolved.role);
  if (config.ENABLE_OUTBOUND_CALLS !== "true") {
    throw new HttpError(403, "Outbound calls are disabled");
  }

  const parsed = triggerCallSchema.safeParse(req.body);
  if (!parsed.success) throw new HttpError(400, "Invalid call trigger request");
  const idempotencyKey = req.header("idempotency-key")?.trim();
  if (!idempotencyKey || idempotencyKey.length > 128) {
    throw new HttpError(400, "Idempotency-Key header is required");
  }

  const hash = requestHash({
    organizationId: resolved.organizationId,
    leadId: parsed.data.leadId,
    triggerType: parsed.data.triggerType,
    callbackPurpose: parsed.data.callbackPurpose ?? null,
    scheduledCallbackAt: parsed.data.scheduledCallbackAt ?? null,
  });

  const { data: existingKey, error: existingError } = await supabase.service
    .from("call_idempotency_keys")
    .select("*")
    .eq("organization_id", resolved.organizationId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (existingError) throw new HttpError(500, "Could not reconcile call request");
  if (existingKey) {
    if (existingKey.request_hash !== hash) {
      throw new HttpError(409, "Idempotency key was already used for a different request");
    }
    if (existingKey.state === "completed") {
      res.json(existingKey.response_json);
      return;
    }

    if (existingKey.call_id) {
      const { data: existingCall } = await supabase.service
        .from("calls")
        .select("call_sid, status")
        .eq("id", existingKey.call_id)
        .eq("organization_id", resolved.organizationId)
        .maybeSingle();
      if (existingCall?.call_sid) {
        const mode = resolved.isDemo ? "demo" : "production";
        const integration = await getActiveTwilioIntegration(
          supabase.service,
          resolved.organizationId,
          mode,
        );
        if (!integration) {
          throw new HttpError(409, "Call is ambiguous; reconcile Twilio credentials before retry");
        }
        try {
          const twilioCall = await createTwilioClient(integration, config)
            .calls(existingCall.call_sid)
            .fetch();
          const reconciled = ["completed", "failed", "busy", "no-answer", "canceled"]
            .includes(twilioCall.status)
            ? twilioCall.status
            : "initiated";
          await supabase.service
            .from("calls")
            .update({
              call_sid: twilioCall.sid,
              status: reconciled,
              duration_sec: Number(twilioCall.duration || 0),
            })
            .eq("id", existingKey.call_id)
            .eq("organization_id", resolved.organizationId);
          await supabase.service
            .from("call_idempotency_keys")
            .update({ state: "completed", response_json: existingKey.response_json })
            .eq("id", existingKey.id);
          res.json(existingKey.response_json);
          return;
        } catch {
          throw new HttpError(409, "Call remains ambiguous; reconcile with Twilio before retry");
        }
      }
    }
    throw new HttpError(existingKey.state === "failed" ? 502 : 409,
      existingKey.state === "failed"
        ? "Previous call attempt failed"
        : "Call remains ambiguous; reconcile with Twilio before retry");
  }

  const { data: lead, error: leadError } = await supabase.service
    .from("leads")
    .select("*")
    .eq("id", parsed.data.leadId)
    .eq("organization_id", resolved.organizationId)
    .maybeSingle();
  if (leadError) throw new HttpError(500, "Could not load lead");
  if (!lead) throw new HttpError(404, "Lead not found");
  if (!lead.phone) throw new HttpError(400, "Lead does not have a phone number");
  const phone = e164Schema.safeParse(lead.phone);
  if (!phone.success) throw new HttpError(400, "Lead phone number must use E.164 format");

  if (lead.consent_status === "do_not_call" || lead.status === "Do Not Call") {
    throw new HttpError(403, "Lead is opted out");
  }
  if (lead.consent_status === "unknown") {
    throw new HttpError(403, "Lead consent status is unknown");
  }
  if (parsed.data.triggerType === "marketing" && lead.consent_status !== "granted") {
    throw new HttpError(403, "Marketing call requires granted consent");
  }
  if (parsed.data.triggerType === "callback") {
    if (lead.consent_status !== "callback_requested") {
      throw new HttpError(403, "Callback trigger requires callback_requested consent");
    }
    if (!parsed.data.callbackPurpose || !parsed.data.scheduledCallbackAt) {
      throw new HttpError(400, "Callback purpose and scheduled time are required");
    }
    if (lead.callback_purpose !== parsed.data.callbackPurpose ||
        lead.scheduled_callback_at !== parsed.data.scheduledCallbackAt) {
      throw new HttpError(403, "Callback request does not match lead consent");
    }
  }

  const language = parsed.data.language ?? "en-US";
  const voice = parsed.data.voice;
  const { data: agent } = await supabase.service
    .from("agent_configs")
    .select("voice, welcome_greeting")
    .eq("organization_id", resolved.organizationId)
    .eq("language", language)
    .eq("is_active", true)
    .maybeSingle();
  const selectedVoice = voice ?? agent?.voice;
  if (selectedVoice) voiceSchema.parse(selectedVoice);

  const mode = resolved.isDemo ? "demo" : "production";
  const integration = await getActiveTwilioIntegration(
    supabase.service,
    resolved.organizationId,
    mode,
  );
  if (!integration) {
    throw new HttpError(422, `No active ${mode} Twilio integration`);
  }

  const { data: call, error: callError } = await supabase.service
    .from("calls")
    .insert({
      organization_id: resolved.organizationId,
      lead_id: lead.id,
      call_sid: null,
      language,
      status: "initiated",
      is_demo: resolved.isDemo,
    })
    .select("id")
    .single();
  if (callError) throw new HttpError(500, "Could not initialize call");

  const { data: keyRow, error: keyError } = await supabase.service
    .from("call_idempotency_keys")
    .insert({
      organization_id: resolved.organizationId,
      idempotency_key: idempotencyKey,
      lead_id: lead.id,
      call_id: call.id,
      request_hash: hash,
      state: "in_progress",
      response_json: {},
    })
    .select("id")
    .maybeSingle();
  if (keyError || !keyRow) {
    throw new HttpError(409, "Could not reserve idempotency key; reconcile before retry");
  }

  if (!config.PUBLIC_VOICE_URL) {
    await supabase.service
      .from("call_idempotency_keys")
      .update({ state: "failed", response_json: { error: "PUBLIC_VOICE_URL is not configured" } })
      .eq("id", keyRow.id);
    throw new HttpError(500, "PUBLIC_VOICE_URL is not configured");
  }

  const twimlParams = new URLSearchParams({
    organizationId: resolved.organizationId,
    callId: call.id,
    language,
  });
  if (selectedVoice) twimlParams.set("voice", selectedVoice);
  const twimlUrl = `${config.PUBLIC_VOICE_URL.replace(/\/$/, "")}/twiml?${twimlParams.toString()}`;
  const statusUrl = `${config.PUBLIC_VOICE_URL.replace(/\/$/, "")}/webhooks/twilio/status`;
  const fromNumber = parsed.data.fromPhoneNumber;
  if (!fromNumber) {
    await supabase.service
      .from("calls")
      .update({ status: "failed", error_message: "fromPhoneNumber required" })
      .eq("id", call.id)
      .eq("organization_id", resolved.organizationId);
    await supabase.service
      .from("call_idempotency_keys")
      .update({ state: "failed", response_json: { error: "fromPhoneNumber required" } })
      .eq("id", keyRow.id);
    throw new HttpError(400, "fromPhoneNumber is required");
  }

  try {
    const twilioCall = await createTwilioClient(integration, config).calls.create({
      to: phone.data,
      from: fromNumber,
      url: twimlUrl,
      method: "POST",
      statusCallback: statusUrl,
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
    });
    await supabase.service
      .from("calls")
      .update({ call_sid: twilioCall.sid, status: "ringing" })
      .eq("id", call.id)
      .eq("organization_id", resolved.organizationId);
    const response = {
      status: "initiated",
      organizationId: resolved.organizationId,
      leadId: lead.id,
      callId: call.id,
      callSid: twilioCall.sid,
    };
    await supabase.service
      .from("call_idempotency_keys")
      .update({ state: "completed", response_json: response })
      .eq("id", keyRow.id);
    res.status(202).json(response);
  } catch (error) {
    await supabase.service
      .from("calls")
      .update({
        status: "failed",
        error_message: "Twilio call creation failed",
      })
      .eq("id", call.id)
      .eq("organization_id", resolved.organizationId);
    await supabase.service
      .from("call_idempotency_keys")
      .update({
        state: "ambiguous",
        response_json: { error: "Twilio call creation outcome is ambiguous" },
      })
      .eq("id", keyRow.id);
    log("error", "outbound_call_creation_ambiguous", {
      organizationId: resolved.organizationId,
      callId: call.id,
      reason: error instanceof Error ? error.message : "Unknown Twilio error",
    });
    throw new HttpError(502, "Twilio call outcome is ambiguous; reconcile before retry");
  }
});

app.post("/twiml", async (req, res) => {
  const organizationId = typeof req.body.organizationId === "string"
    ? req.body.organizationId
    : typeof req.query.organizationId === "string"
      ? req.query.organizationId
      : "";
  const callId = typeof req.body.callId === "string"
    ? req.body.callId
    : typeof req.query.callId === "string"
      ? req.query.callId
      : "";
  if (!organizationId || !callId) throw new HttpError(400, "Missing TwiML call context");

  const { data: call, error } = await supabase.service
    .from("calls")
    .select("id, organization_id, language, is_demo")
    .eq("id", callId)
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not resolve call");
  if (!call) throw new HttpError(404, "Call not found");

  const mode = call.is_demo ? "demo" : "production";
  const integration = await getActiveTwilioIntegration(
    supabase.service,
    organizationId,
    mode,
  );
  if (!integration) throw new HttpError(422, "Twilio integration unavailable");
  const signingSecret = getTwilioWebhookSecret(integration, config);
  const signatureUrl = `${config.PUBLIC_VOICE_URL?.replace(/\/$/, "") ?? ""}${req.originalUrl}`;
  if (!config.PUBLIC_VOICE_URL ||
      !validateTwilioSignature(signingSecret, req.header("x-twilio-signature"), signatureUrl, req.body)) {
    throw new HttpError(403, "Invalid Twilio signature");
  }

  const language = typeof req.query.language === "string"
    ? req.query.language
    : typeof req.body.language === "string"
      ? req.body.language
      : call.language;
  const voice = typeof req.query.voice === "string"
    ? req.query.voice
    : typeof req.body.voice === "string"
      ? req.body.voice
      : "Polly.Matthew-Neural";
  let validatedLanguage: string;
  let validatedVoice: string;
  try {
    validatedLanguage = localeSchema.parse(language);
    validatedVoice = voiceSchema.parse(voice);
  } catch {
    throw new HttpError(400, "Unsupported language or voice");
  }

  const welcomeGreeting = typeof req.body.welcomeGreeting === "string"
    ? req.body.welcomeGreeting
    : "Hello. How can I help you today?";
  const relayUrl = `${config.PUBLIC_VOICE_URL!.replace(/^http/, "ws").replace(/\/$/, "")}/conversation-relay`;
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "<Connect>",
    `<ConversationRelay url="${xmlEscape(relayUrl)}" language="${xmlEscape(validatedLanguage)}" voice="${xmlEscape(validatedVoice)}" welcomeGreeting="${xmlEscape(welcomeGreeting)}">`,
    `<Parameter name="organizationId" value="${xmlEscape(organizationId)}"/>`,
    `<Parameter name="callId" value="${xmlEscape(callId)}"/>`,
    "</ConversationRelay>",
    "</Connect>",
    "</Response>",
  ].join("");

  res.type("text/xml").send(xml);
});

app.post("/webhooks/twilio/status", async (req, res) => {
  const callSid = typeof req.body.CallSid === "string" ? req.body.CallSid : "";
  if (!callSid) throw new HttpError(400, "CallSid is required");

  const { data: call, error } = await supabase.service
    .from("calls")
    .select("id, organization_id, status, is_demo")
    .eq("call_sid", callSid)
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not resolve call");
  if (!call) throw new HttpError(404, "Call not found");

  const mode = call.is_demo ? "demo" : "production";
  const integration = await getActiveTwilioIntegration(
    supabase.service,
    call.organization_id,
    mode,
  );
  if (!integration) throw new HttpError(422, "Twilio integration unavailable");
  const signingSecret = getTwilioWebhookSecret(integration, config);
  const signatureUrl = `${config.PUBLIC_VOICE_URL?.replace(/\/$/, "") ?? ""}${req.originalUrl}`;
  if (!config.PUBLIC_VOICE_URL ||
      !validateTwilioSignature(signingSecret, req.header("x-twilio-signature"), signatureUrl, req.body)) {
    throw new HttpError(403, "Invalid Twilio signature");
  }

  const twilioStatus = typeof req.body.CallStatus === "string"
    ? req.body.CallStatus
    : "";
  const mappedStatus = mapTwilioCallStatus(twilioStatus);
  if (!mappedStatus) {
    res.sendStatus(204);
    return;
  }
  const nextStatus = nextSafeCallStatus(call.status, mappedStatus);
  if (!nextStatus) {
    res.sendStatus(204);
    return;
  }

  const durationSec = typeof req.body.CallDuration === "string"
    ? Number(req.body.CallDuration)
    : null;
  const update: Record<string, unknown> = { status: nextStatus };
  if (Number.isFinite(durationSec)) update.duration_sec = durationSec;

  await supabase.service
    .from("calls")
    .update(update)
    .eq("id", call.id)
    .eq("organization_id", call.organization_id);
  res.sendStatus(204);
});

app.get("/api/organizations/:organizationId/agent-config", async (req, res) => {
  const resolved = await resolveOrganization(req, config, supabase.authenticated);
  if (resolved.organizationId !== req.params.organizationId) {
    throw new HttpError(403, "Organization identifier mismatch");
  }
  const language = localeSchema.parse(req.query.language ?? "en-US");
  const { data: agent, error } = await supabase.service
    .from("agent_configs")
    .select("agent_name, language, voice, welcome_greeting")
    .eq("organization_id", resolved.organizationId)
    .eq("language", language)
    .eq("is_active", true)
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not load agent configuration");
  if (!agent) throw new HttpError(404, "Active agent configuration not found");
  if (agent.voice) voiceSchema.parse(agent.voice);

  res.json({
    organizationId: resolved.organizationId,
    agentName: agent.agent_name,
    language: agent.language,
    voice: agent.voice,
    welcomeGreeting: agent.welcome_greeting,
  });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof HttpError) {
    log("warn", "http_request_rejected", { status: error.status, reason: error.message });
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: "Invalid request or configuration" });
    return;
  }
  log("error", "http_request_failed", {
    reason: error instanceof Error ? error.message : "Unknown server error",
  });
  res.status(500).json({ error: "Internal server error" });
});

async function startup() {
  if (config.GEMINI_STARTUP_VERIFY === "true") {
    if (!config.GEMINI_API_KEY) {
      throw new Error("GEMINI_API_KEY is required when GEMINI_STARTUP_VERIFY=true");
    }
    const verification = await verifyGeminiCapability(config, config.GEMINI_API_KEY);
    if (!verification.valid || !verification.streaming || !verification.functionCalling) {
      throw new Error(`Gemini startup capability check failed: ${verification.detail ?? "unsupported model"}`);
    }
  }

  if (config.VOICE_STARTUP_VERIFY_INTEGRATIONS === "true") {
    if (!config.TWILIO_ACCOUNT_SID || !config.TWILIO_API_KEY_SID ||
        !config.TWILIO_API_KEY_SECRET) {
      throw new Error("Twilio platform startup credentials are incomplete");
    }
    const twilio = await verifyTwilioCredentials({
      accountSid: config.TWILIO_ACCOUNT_SID,
      apiKeySid: config.TWILIO_API_KEY_SID,
      apiKeySecret: config.TWILIO_API_KEY_SECRET,
      webhookSigningSecret: config.TWILIO_WEBHOOK_AUTH_TOKEN,
    }, config);
    if (!twilio.valid) {
      throw new Error(`Twilio startup verification failed: ${twilio.detail ?? "unknown error"}`);
    }
  }

  const server = app.listen(config.PORT, () => {
    log("info", "voice_server_started", {
      port: config.PORT,
      appEnv: config.APP_ENV,
      outboundCallsEnabled: config.ENABLE_OUTBOUND_CALLS === "true",
    });
  });
  const wsServer = new WebSocketServer({ server, path: "/conversation-relay" });
  wsServer.on("connection", (socket) => {
    socket.on("message", (rawMessage) => {
      void handleConversationRelay(socket, rawMessage, config, supabase.service);
    });
    socket.on("error", (error) => {
      log("warn", "conversation_relay_socket_error", {
        reason: error instanceof Error ? error.message : "Unknown WebSocket error",
      });
    });
  });
}

startup().catch((error) => {
  log("error", "voice_server_startup_refused", {
    reason: error instanceof Error ? error.message : "Unknown startup error",
  });
  process.exit(1);
});
