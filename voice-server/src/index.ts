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

const config = loadConfig();
const supabase = createSupabaseClients(config);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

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
  wsServer.on("connection", (_socket) => {
    log("warn", "conversation_relay_connection_unavailable", {
      reason: "ConversationRelay handler starts in Stage 4",
    });
  });
}

startup().catch((error) => {
  log("error", "voice_server_startup_refused", {
    reason: error instanceof Error ? error.message : "Unknown startup error",
  });
  process.exit(1);
});
