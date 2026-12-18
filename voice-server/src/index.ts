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
  syncOrganizationPhoneNumbers,
  xmlEscape,
} from "./telephony.js";
import { e164Schema } from "./validators.js";
import {
  cleanupConversationRelaySocket,
  handleConversationRelay,
} from "./conversationRelay.js";
import { dispatchDueCallbacks, isValidDispatchBearer } from "./callbackDispatch.js";
import {
  buildInboundConversationRelayTwiML,
  initializeInboundCall,
  parseInboundWebhookPayload,
  resolveInboundPhoneNumber,
} from "./inbound.js";
import { createRateLimitMiddleware } from "./httpRateLimit.js";
import {
  demoScenarios,
  runDemoScenario,
  runDemoTurn,
} from "./demoCore.js";
import { ApplicationWebhookIdempotency } from "./webhookIdempotency.js";

const config = loadConfig();
const supabase = createSupabaseClients(config);
const relayActionIdempotency = new ApplicationWebhookIdempotency();
const terminalStatusIdempotency = new ApplicationWebhookIdempotency();

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: false }));
app.use(createRateLimitMiddleware());

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    appEnv: config.APP_ENV,
    outboundCallsEnabled: config.ENABLE_OUTBOUND_CALLS === "true",
  });

  app.post("/api/demo/conversation", async (req, res) => {
    const resolved = await resolveOrganization(req, config, supabase.authenticated);
    if (!resolved.isDemo) {
      throw new HttpError(403, "Playground requires a demo organization");
    }
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!message) throw new HttpError(400, "Message is required");
    const locale = localeSchema.safeParse(req.body?.locale ?? "en-US");
    if (!locale.success) throw new HttpError(400, "Unsupported demo locale");
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    const state = req.body?.state && typeof req.body.state === "object"
      ? req.body.state
      : undefined;
    const result = await runDemoTurn(supabase.service, config, {
      organizationId: resolved.organizationId,
      locale: locale.data,
      message,
      history,
      state,
    });
    res.json(result);
  });

  app.post("/api/demo/tests/run", async (req, res) => {
    const resolved = await resolveOrganization(req, config, supabase.authenticated);
    if (!resolved.isDemo) {
      throw new HttpError(403, "Test Center requires a demo organization");
    }
    const locale = localeSchema.safeParse(req.body?.locale ?? "en-US");
    if (!locale.success) throw new HttpError(400, "Unsupported demo locale");
    const scenarioId = typeof req.body?.scenarioId === "string"
      ? req.body.scenarioId
      : null;
    const category = typeof req.body?.category === "string"
      ? req.body.category
      : null;
    const selected = scenarioId
      ? demoScenarios.filter((scenario) => scenario.id === scenarioId)
      : category
        ? demoScenarios.filter((scenario) =>
            scenario.category.toLowerCase() === category.toLowerCase())
        : demoScenarios;
    if (selected.length === 0) throw new HttpError(404, "Demo scenario not found");

    const results = [];
    for (const scenario of selected) {
      results.push(await runDemoScenario(supabase.service, config, {
        organizationId: resolved.organizationId,
        locale: locale.data,
        scenario,
      }));
    }
    const passed = results.filter((result) => result.passed).length;
    res.json({
      passed,
      failed: results.length - passed,
      total: results.length,
      successRate: results.length === 0 ? 0 : passed / results.length,
      results,
    });
  });
});

app.post("/internal/callbacks/dispatch", async (req, res) => {
  if (!config.CALLBACK_DISPATCH_SECRET) {
    throw new HttpError(503, "Callback dispatcher is not configured");
  }
  if (!isValidDispatchBearer(
    req.header("authorization") ?? undefined,
    config.CALLBACK_DISPATCH_SECRET,
  )) {
    throw new HttpError(401, "Callback dispatch authorization failed");
  }
  if (config.ENABLE_OUTBOUND_CALLS !== "true") {
    throw new HttpError(403, "Outbound calls are disabled");
  }

  const batchSize = typeof req.body?.batchSize === "number" ? req.body.batchSize : 20;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50) {
    throw new HttpError(400, "batchSize must be an integer from 1 to 50");
  }
  res.json(await dispatchDueCallbacks(supabase.service, config, batchSize));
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
}).superRefine((value, context) => {
  if (value.mode === "production" && !value.webhookSigningSecret) {
    context.addIssue({
      code: "custom",
      path: ["webhookSigningSecret"],
      message: "Production Twilio credentials require the webhook auth token",
    });
  }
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

  if (verification.valid && verification.phoneNumbers) {
    try {
      await syncOrganizationPhoneNumbers(
        supabase.service,
        resolved.organizationId,
        integration.id,
        verification.phoneNumbers,
      );
    } catch (error) {
      log("error", "inbound_phone_registry_sync_failed", {
        organizationId: resolved.organizationId,
        integrationId: integration.id,
        reason: error instanceof Error ? error.message : "Unknown registry error",
      });
      throw new HttpError(503, "Twilio integration stored but phone registry sync failed");
    }
  }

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
  if (verification.valid && verification.phoneNumbers) {
    try {
      await syncOrganizationPhoneNumbers(
        supabase.service,
        resolved.organizationId,
        integration.id,
        verification.phoneNumbers,
      );
    } catch (error) {
      throw new HttpError(503, "Twilio verification succeeded but phone registry sync failed");
    }
  }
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

  const phoneRegistryUpdate = await supabase.service
    .from("organization_phone_numbers")
    .update({ is_active: false })
    .eq("organization_id", resolved.organizationId)
    .eq("twilio_integration_id", integration.id);
  if (phoneRegistryUpdate.error) {
    throw new HttpError(500, "Could not deactivate inbound phone mappings");
  }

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

app.post(["/webhooks/twilio/voice", "/voice/incoming"], async (req, res) => {
  const payload = parseInboundWebhookPayload(req.body as Record<string, unknown>);
  if (!payload) throw new HttpError(400, "Invalid inbound Twilio call parameters");

  let resolution: Awaited<ReturnType<typeof resolveInboundPhoneNumber>>;
  try {
    resolution = await Promise.race([
      resolveInboundPhoneNumber(supabase.service, payload.to),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Inbound organization resolution timed out")), 10_000)),
    ]);
  } catch (error) {
    log("error", "inbound_phone_resolution_timeout", {
      callSid: payload.callSid,
      reason: error instanceof Error ? error.message : "Database timeout",
    });
    throw new HttpError(504, "Inbound organization resolution timed out");
  }

  let signingSecret: string | null = null;
  if (resolution.status === "resolved") {
    try {
      signingSecret = getTwilioWebhookSecret(resolution.integration, config);
    } catch (error) {
      log("error", "inbound_webhook_secret_missing", {
        organizationId: resolution.organizationId,
        callSid: payload.callSid,
      });
      throw new HttpError(422, "Inbound Twilio webhook secret unavailable");
    }
  } else if (resolution.status === "database_error") {
    throw new HttpError(503, "Inbound organization database unavailable");
  } else {
    signingSecret = config.TWILIO_WEBHOOK_AUTH_TOKEN || config.TWILIO_AUTH_TOKEN || null;
  }

  if (!config.PUBLIC_VOICE_URL) {
    throw new HttpError(500, "Voice server public URL is not configured");
  }
  if (!signingSecret) {
    throw new HttpError(403, "Twilio webhook signing secret unavailable");
  }
  const signatureUrl = `${config.PUBLIC_VOICE_URL.replace(/\/$/, "")}${req.originalUrl}`;
  if (!validateTwilioSignature(
    signingSecret,
    req.header("x-twilio-signature"),
    signatureUrl,
    req.body,
  )) {
    throw new HttpError(403, "Invalid Twilio signature");
  }

  if (resolution.status === "unknown") throw new HttpError(404, "Unknown inbound phone number");
  if (resolution.status === "inactive") throw new HttpError(404, "Inbound phone number is inactive");
  if (resolution.status === "ambiguous") throw new HttpError(409, "Inbound phone number is ambiguous");
  if (resolution.status !== "resolved") {
    throw new HttpError(422, "Inbound Twilio integration unavailable");
  }

  if (config.APP_ENV === "production" && resolution.isDemo) {
    throw new HttpError(403, "Demo organizations are disabled in production");
  }

  const { data: organization, error: organizationError } = await supabase.service
    .from("organizations")
    .select("default_language")
    .eq("id", resolution.organizationId)
    .maybeSingle();
  if (organizationError) throw new HttpError(503, "Could not resolve inbound organization");
  if (!organization) throw new HttpError(404, "Inbound organization not found");

  const language = localeSchema.parse(organization.default_language);
  const { data: agent, error: agentError } = await supabase.service
    .from("agent_configs")
    .select("welcome_greeting, voice")
    .eq("organization_id", resolution.organizationId)
    .eq("language", language)
    .eq("is_active", true)
    .maybeSingle();
  if (agentError) throw new HttpError(503, "Could not resolve inbound agent configuration");
  if (!agent) throw new HttpError(422, "Inbound agent configuration unavailable");

  const voice = agent.voice ? voiceSchema.parse(agent.voice) : "Polly.Matthew-Neural";
  const welcomeGreeting = agent.welcome_greeting ||
    "Hello. How can I help you today?";

  let initialization: Awaited<ReturnType<typeof initializeInboundCall>>;
  try {
    initialization = await Promise.race([
      initializeInboundCall(
        supabase.service,
        payload,
        resolution.organizationId,
        resolution.isDemo,
        language,
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Inbound call initialization timed out")), 10_000)),
    ]);
  } catch (error) {
    log("error", "inbound_call_initialization_timeout", {
      organizationId: resolution.organizationId,
      callSid: payload.callSid,
    });
    throw new HttpError(504, "Inbound call initialization timed out");
  }
  if (initialization.status === "database_error") {
    throw new HttpError(503, initialization.message);
  }
  if (initialization.organizationId !== resolution.organizationId ||
      initialization.isDemo !== resolution.isDemo) {
    throw new HttpError(409, "Inbound call-to-organization binding mismatch");
  }

  const xml = buildInboundConversationRelayTwiML({
    publicVoiceUrl: config.PUBLIC_VOICE_URL,
    callId: initialization.callId,
    language,
    voice,
    welcomeGreeting,
  });
  res.type("text/xml").send(xml);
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
  const relayParameters = new URLSearchParams({ callId });
  const relayUrl = `${config.PUBLIC_VOICE_URL!.replace(/^http/, "ws").replace(/\/$/, "")}/conversation-relay?${relayParameters.toString()}`;
  const relayActionUrl = `${config.PUBLIC_VOICE_URL!.replace(/\/$/, "")}/webhooks/twilio/relay-action`;
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `<Connect action="${xmlEscape(relayActionUrl)}" method="POST">`,
    `<ConversationRelay url="${xmlEscape(relayUrl)}" language="${xmlEscape(validatedLanguage)}" voice="${xmlEscape(validatedVoice)}" welcomeGreeting="${xmlEscape(welcomeGreeting)}" applicationReconnect="true">`,
    `<Parameter name="callId" value="${xmlEscape(callId)}"/>`,
    "</ConversationRelay>",
    "</Connect>",
    "</Response>",
  ].join("");

  res.type("text/xml").send(xml);
});

app.post("/webhooks/twilio/relay-action", async (req, res) => {
  const callSid = typeof req.body.CallSid === "string" ? req.body.CallSid : "";
  if (!callSid || !config.PUBLIC_VOICE_URL) {
    throw new HttpError(400, "Invalid ConversationRelay action");
  }

  const { data: call, error: callError } = await supabase.service
    .from("calls")
    .select("id, organization_id, lead_id, language, is_demo")
    .eq("call_sid", callSid)
    .maybeSingle();
  if (callError) throw new HttpError(500, "Could not resolve handoff call");
  if (!call) throw new HttpError(404, "Call not found");

  const integration = await getActiveTwilioIntegration(
    supabase.service,
    call.organization_id,
    call.is_demo ? "demo" : "production",
  );
  if (!integration) throw new HttpError(422, "Twilio integration unavailable");
  const signingSecret = getTwilioWebhookSecret(integration, config);
  const signatureUrl = `${config.PUBLIC_VOICE_URL.replace(/\/$/, "")}${req.originalUrl}`;
  if (!validateTwilioSignature(
    signingSecret,
    req.header("x-twilio-signature"),
    signatureUrl,
    req.body,
  )) {
    throw new HttpError(403, "Invalid Twilio signature");
  }

  let handoffData: Record<string, unknown> = {};
  if (typeof req.body.HandoffData === "string") {
    try {
      const parsedHandoff = JSON.parse(req.body.HandoffData);
      if (parsedHandoff && typeof parsedHandoff === "object") {
        handoffData = parsedHandoff as Record<string, unknown>;
      }
    } catch {
      throw new HttpError(400, "Invalid handoff data");
    }
  }

  const isHandoff = handoffData.reasonCode === "live-agent-handoff";
  let destination: string | null = null;
  if (isHandoff) {
    const { data: agent, error: agentError } = await supabase.service
      .from("agent_configs")
      .select("handoff_phone")
      .eq("organization_id", call.organization_id)
      .eq("language", call.language)
      .eq("is_active", true)
      .maybeSingle();
    if (agentError) throw new HttpError(500, "Could not load handoff configuration");
    const parsedPhone = e164Schema.safeParse(agent?.handoff_phone);
    if (parsedPhone.success) destination = parsedPhone.data;
  }

  const transferAvailable = isHandoff && destination !== null;
  const xml = transferAvailable
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="25" answerOnBridge="true">${xmlEscape(destination)}</Dial></Response>`
    : isHandoff && call.language === "cs-CZ"
      ? '<?xml version="1.0" encoding="UTF-8"?><Response><Say language="cs-CZ">Lidská pomoc nyní není dostupná. Na shledanou.</Say><Hangup/></Response>'
      : isHandoff
        ? '<?xml version="1.0" encoding="UTF-8"?><Response><Say language="en-US">A person is not available right now. Goodbye.</Say><Hangup/></Response>'
        : '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

  const auditResult = transferAvailable
    ? { transferStarted: true }
    : { transferStarted: false, reason: isHandoff ? "No valid handoff destination configured" : "Conversation ended" };
  await relayActionIdempotency.runOnce(
    `relay-action:${callSid}:${isHandoff ? "handoff" : "ended"}`,
    async () => {
      const eventKey = `relay-action:${isHandoff ? "handoff" : "ended"}`;
      const { data: reservation, error: reservationError } =
        await supabase.service.rpc("reserve_webhook_event_atomic", {
          p_organization_id: call.organization_id,
          p_call_id: call.id,
          p_event_key: eventKey,
          p_event_type: isHandoff ? "human_handoff_transfer" : "conversation_relay_ended",
        });
      if (reservationError) throw new Error("Could not reserve relay webhook event");
      const reserved = reservation as Record<string, unknown> | null;
      if (!reserved || reserved.reserved !== true) return;

      const { data: existingAudit, error: existingAuditError } =
        await supabase.service
          .from("trust_events")
          .select("id")
          .eq("organization_id", call.organization_id)
          .eq("call_id", call.id)
          .eq("event_type", isHandoff ? "human_handoff_transfer" : "conversation_relay_ended")
          .limit(1)
          .maybeSingle();
      if (existingAuditError) throw new Error("Could not reconcile relay action audit");
      if (existingAudit) {
        await supabase.service.rpc("complete_webhook_event", {
          p_organization_id: call.organization_id,
          p_call_id: call.id,
          p_event_key: `relay-action:${isHandoff ? "handoff" : "ended"}`,
          p_response_json: auditResult,
        });
        return;
      }

      const [eventResult, toolResult] = await Promise.all([
        supabase.service.from("trust_events").insert({
          organization_id: call.organization_id,
          call_id: call.id,
          lead_id: call.lead_id,
          event_type: isHandoff ? "human_handoff_transfer" : "conversation_relay_ended",
          decision: transferAvailable ? "accepted" : "unavailable",
          reason: transferAvailable ? "Twilio Connect action routed to configured human." : auditResult.reason ?? null,
          metadata_json: { destinationConfigured: destination !== null },
        }),
        supabase.service.from("tool_executions").insert({
          organization_id: call.organization_id,
          call_id: call.id,
          tool_name: "handoff_to_human.dispatch",
          arguments_json: { handoffRequested: isHandoff },
          result_json: auditResult,
          duration_ms: 0,
        }),
      ]);
      if (eventResult.error || toolResult.error) {
        throw new Error("Could not persist handoff audit");
      }
      await supabase.service.rpc("complete_webhook_event", {
        p_organization_id: call.organization_id,
        p_call_id: call.id,
        p_event_key: `relay-action:${isHandoff ? "handoff" : "ended"}`,
        p_response_json: auditResult,
      });
    },
  );

  res.type("text/xml").send(xml);
});

app.post("/webhooks/twilio/status", async (req, res) => {
  const callSid = typeof req.body.CallSid === "string" ? req.body.CallSid : "";
  if (!callSid) throw new HttpError(400, "CallSid is required");

  const { data: call, error } = await supabase.service
    .from("calls")
    .select("id, organization_id, lead_id, status, is_demo")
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
    if (call.status === mappedStatus && call.lead_id) {
      await finalizeCallbackStatus(call.organization_id, call.id, call.lead_id, mappedStatus);
    }
    res.sendStatus(204);
    return;
  }

  const durationSec = typeof req.body.CallDuration === "string"
    ? Number(req.body.CallDuration)
    : null;
  const update: Record<string, unknown> = { status: nextStatus };
  if (Number.isFinite(durationSec)) update.duration_sec = durationSec;

  const { error: updateError } = await supabase.service
    .from("calls")
    .update(update)
    .eq("id", call.id)
    .eq("organization_id", call.organization_id);
  if (updateError) throw new HttpError(500, "Could not update call status");
  if (call.lead_id) {
    await finalizeCallbackStatus(call.organization_id, call.id, call.lead_id, nextStatus);
  }
  res.sendStatus(204);
});

async function finalizeCallbackStatus(
  organizationId: string,
  callId: string,
  leadId: string,
  status: string,
) {
  const callbackStatus = status === "completed"
    ? "completed"
    : ["failed", "busy", "no-answer", "canceled"].includes(status)
      ? "failed"
      : null;
  if (!callbackStatus) return;

  await terminalStatusIdempotency.runOnce(
    `terminal:${callId}:${callbackStatus}`,
    async () => {
      const eventKey = `terminal:${callbackStatus}`;
      const { data: reservation, error: reservationError } =
        await supabase.service.rpc("reserve_webhook_event_atomic", {
          p_organization_id: organizationId,
          p_call_id: callId,
          p_event_key: eventKey,
          p_event_type: "callback_call_terminal",
        });
      if (reservationError) throw new Error("Could not reserve terminal webhook event");
      const reserved = reservation as Record<string, unknown> | null;
      if (!reserved || reserved.reserved !== true) return;

      const { data: existingTerminal, error: terminalLookupError } =
        await supabase.service
          .from("trust_events")
          .select("id")
          .eq("organization_id", organizationId)
          .eq("call_id", callId)
          .eq("event_type", "callback_call_terminal")
          .limit(1)
          .maybeSingle();
      if (terminalLookupError) throw new Error("Could not reconcile callback terminal audit");
      if (existingTerminal) {
        await supabase.service.rpc("complete_webhook_event", {
          p_organization_id: organizationId,
          p_call_id: callId,
          p_event_key: `terminal:${callbackStatus}`,
          p_response_json: { callbackStatus },
        });
        return;
      }

  const { data: lead, error } = await supabase.service
    .from("leads")
    .update({ callback_status: callbackStatus })
    .eq("id", leadId)
    .eq("organization_id", organizationId)
    .eq("consent_status", "callback_requested")
    .eq("callback_status", "dispatched")
    .select("id")
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not finalize callback status");
  if (!lead) return;

  const [eventResult, toolResult] = await Promise.all([
    supabase.service.from("trust_events").insert({
      organization_id: organizationId,
      call_id: callId,
      lead_id: leadId,
      event_type: "callback_call_terminal",
      decision: callbackStatus,
      reason: "Twilio reported terminal callback call status.",
      metadata_json: { callbackStatus },
    }),
    supabase.service.from("tool_executions").insert({
      organization_id: organizationId,
      call_id: callId,
      tool_name: "schedule_callback.status",
      arguments_json: {},
      result_json: { callbackStatus },
      duration_ms: 0,
    }),
  ]);
  if (eventResult.error || toolResult.error) {
    throw new HttpError(500, "Could not persist callback status audit");
  }
      await supabase.service.rpc("complete_webhook_event", {
        p_organization_id: organizationId,
        p_call_id: callId,
        p_event_key: `terminal:${callbackStatus}`,
        p_response_json: { callbackStatus },
      });
    },
  );
}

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
  const wsServer = new WebSocketServer({
    server,
    path: "/conversation-relay",
    verifyClient: (info, done) => {
      void (async () => {
        try {
          if (!config.PUBLIC_VOICE_URL) return false;
          const requestUrl = new URL(
            info.req.url ?? "",
            config.PUBLIC_VOICE_URL,
          );
          const organizationId = requestUrl.searchParams.get("organizationId");
          const callId = requestUrl.searchParams.get("callId");
          if (!callId) return false;

          const { data: call, error } = await supabase.service
            .from("calls")
            .select("id, organization_id, is_demo")
            .eq("id", callId)
            .maybeSingle();
          if (error || !call ||
              (organizationId && organizationId !== call.organization_id) ||
              (call.is_demo && config.APP_ENV === "production")) return false;

          const integration = await getActiveTwilioIntegration(
            supabase.service,
            call.organization_id,
            call.is_demo ? "demo" : "production",
          );
          if (!integration) return false;
          const authToken = getTwilioWebhookSecret(integration, config);
          const signedUrl =
            `${config.PUBLIC_VOICE_URL.replace(/^http/, "ws").replace(/\/$/, "")}${info.req.url ?? ""}`;
          const signatureHeader = info.req.headers["x-twilio-signature"];
          const signature = Array.isArray(signatureHeader)
            ? signatureHeader[0]
            : signatureHeader;
          return validateTwilioSignature(authToken, signature, signedUrl, {});
        } catch (error) {
          log("warn", "conversation_relay_handshake_rejected", {
            reason: error instanceof Error ? error.message : "Verification failed",
          });
          return false;
        }
      })().then((valid) => {
        if (valid) done(true);
        else done(false, 403, "Invalid Twilio signature or call context");
      }).catch(() => done(false, 403, "Invalid Twilio signature or call context"));
    },
  });
  wsServer.on("connection", (socket) => {
    socket.on("message", (rawMessage) => {
      void handleConversationRelay(socket, rawMessage, config, supabase.service);
    });
    socket.on("close", () => {
      cleanupConversationRelaySocket(socket, supabase.service);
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
