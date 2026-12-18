import type { WebSocket } from "ws";
import { GoogleGenAI, type Content, type FunctionCall, type Part } from "@google/genai";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";
import { decryptSecret } from "./crypto.js";
import {
  createConversationState,
  updateFromUtterance,
  type ConversationState,
} from "./conversationState.js";
import { buildAlexPrompt } from "./prompts/alex.js";
import { executeTool, toolDeclarations, type ToolContext } from "./toolLayer.js";
import { localeSchema, voiceSchema } from "./validators.js";
import { log } from "./logger.js";
import { buildFunctionResponseTurn } from "./geminiTools.js";

type RelaySetup = {
  organizationId: string;
  callId: string;
  language: string;
  voice?: string;
};

type Session = {
  organizationId: string;
  callId: string;
  leadId: string | null;
  isDemo: boolean;
  language: string;
  voice: string | null;
  consentStatus: string;
  state: ConversationState;
  history: Content[];
  generation: number;
  interrupted: boolean;
};

const sessions = new Map<string, Session>();
const socketSessions = new WeakMap<WebSocket, Session>();

export function readSetupPayload(message: Record<string, unknown>): RelaySetup | null {
  const custom = message.customParameters;
  const parameters = custom && typeof custom === "object"
    ? custom as Record<string, unknown>
    : message;
  const organizationId = typeof parameters.organizationId === "string"
    ? parameters.organizationId
    : typeof parameters.organization_id === "string"
      ? parameters.organization_id
      : "";
  const callId = typeof parameters.callId === "string"
    ? parameters.callId
    : typeof parameters.call_id === "string"
      ? parameters.call_id
      : "";
  const language = typeof parameters.language === "string" ? parameters.language : "en-US";
  const voice = typeof parameters.voice === "string" ? parameters.voice : undefined;
  if (!organizationId || !callId) return null;
  return { organizationId, callId, language, voice };
}

function sendText(socket: WebSocket, token: string, last = false) {
  if (socket.readyState !== socket.OPEN) return;
  socket.send(JSON.stringify({ type: "text", token, last }));
}

export async function handleConversationRelay(
  socket: WebSocket,
  rawMessage: WebSocket.RawData,
  config: AppConfig,
  supabase: SupabaseClient,
) {
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(rawMessage.toString()) as Record<string, unknown>;
  } catch {
    log("warn", "conversation_relay_invalid_json", {});
    return;
  }

  const type = typeof message.type === "string" ? message.type : "";

  if (type === "setup") {
    const setup = readSetupPayload(message);
    if (!setup) {
      socket.close(1008, "Missing tenant call context");
      return;
    }

    try {
      const { data: call, error: callError } = await supabase
        .from("calls")
        .select("id, organization_id, lead_id, call_sid, language, is_demo")
        .eq("id", setup.callId)
        .eq("organization_id", setup.organizationId)
        .maybeSingle();
      if (callError || !call) {
        socket.close(1008, "Call context rejected");
        return;
      }
      const locale = localeSchema.parse(setup.language || call.language);
      const voice = setup.voice ? voiceSchema.parse(setup.voice) : null;

      const mode = call.is_demo ? "demo" : "production";
      const { data: geminiIntegration, error: geminiError } = await supabase
        .from("organization_integrations")
        .select("encrypted_secret, status")
        .eq("organization_id", setup.organizationId)
        .eq("provider", "gemini")
        .eq("mode", mode)
        .eq("status", "connected")
        .is("revoked_at", null)
        .maybeSingle();
      if (geminiError || !geminiIntegration?.encrypted_secret) {
        socket.close(1008, "Organization Gemini integration unavailable");
        return;
      }

      const [organizationResult, agentResult, leadResult] = await Promise.all([
        supabase
          .from("organizations")
          .select("name, is_demo")
          .eq("id", setup.organizationId)
          .maybeSingle(),
        supabase
          .from("agent_configs")
          .select("agent_name, welcome_greeting, allowed_facts_json")
          .eq("organization_id", setup.organizationId)
          .eq("language", locale)
          .eq("is_active", true)
          .maybeSingle(),
        call.lead_id
          ? supabase
              .from("leads")
              .select("consent_status, callback_purpose")
              .eq("id", call.lead_id)
              .eq("organization_id", setup.organizationId)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);

      if (organizationResult.error || !organizationResult.data ||
          organizationResult.data.is_demo !== call.is_demo ||
          (organizationResult.data.is_demo && config.APP_ENV === "production")) {
        socket.close(1008, "Organization demo boundary rejected");
        return;
      }

      const allowedFacts = Array.isArray(agentResult.data?.allowed_facts_json)
        ? agentResult.data.allowed_facts_json.filter((item): item is string =>
            typeof item === "string")
        : [];
      const state = createConversationState(allowedFacts);
      if (leadResult.data?.consent_status === "callback_requested" &&
          typeof leadResult.data.callback_purpose === "string") {
        state.current_customer_intent = `Requested callback: ${leadResult.data.callback_purpose}`;
        state.original_customer_goal = "requested_callback";
        state.active_task = "callback";
      }
      const session: Session = {
        organizationId: setup.organizationId,
        callId: setup.callId,
        leadId: call.lead_id,
        isDemo: call.is_demo,
        language: locale,
        voice,
        consentStatus: leadResult.data?.consent_status ?? "unknown",
        state,
        history: [],
        generation: 0,
        interrupted: false,
      };
      sessions.set(setup.callId, session);
      socketSessions.set(socket, session);

      const greeting = agentResult.data?.welcome_greeting ||
        "Hello. How can I help you today?";
      sendText(socket, greeting, true);
      log("info", "conversation_relay_setup", {
        organizationId: setup.organizationId,
        callId: setup.callId,
        language: locale,
        isDemo: call.is_demo,
      });
    } catch (error) {
      log("error", "conversation_relay_setup_failed", {
        reason: error instanceof Error ? error.message : "Unknown setup error",
      });
      socket.close(1011, "Conversation setup failed");
    }
    return;
  }

  const session = socketSessions.get(socket);
  if (!session) {
    log("warn", "conversation_relay_prompt_without_setup", {});
    return;
  }

  if (type === "interrupt") {
    session.generation += 1;
    session.interrupted = true;
    const partialUtterance = typeof message.utteranceUntilInterrupt === "string"
      ? message.utteranceUntilInterrupt.trim()
      : "";
    if (partialUtterance) {
      void supabase.from("transcript_turns").insert({
        organization_id: session.organizationId,
        call_id: session.callId,
        speaker: "caller",
        text: partialUtterance,
        interrupted: true,
      }).then(({ error }) => {
        if (error) {
          log("warn", "interrupted_transcript_persist_failed", {
            organizationId: session.organizationId,
            callId: session.callId,
          });
        }
      });
    }
    return;
  }
  if (type === "stop") {
    sessions.delete(session.callId);
    return;
  }
  if (type === "dtmf") {
    const digit = typeof message.digit === "string" ? message.digit : "";
    if (digit) await processPrompt(socket, config, supabase, session, `DTMF digit ${digit}`, undefined);
    return;
  }
  if (type !== "prompt") return;

  const utterance = typeof message.voicePrompt === "string"
    ? message.voicePrompt
    : typeof message.text === "string"
      ? message.text
      : typeof message.transcript === "string"
        ? message.transcript
        : "";
  if (!utterance.trim()) return;
  await processPrompt(socket, config, supabase, session, utterance.trim(), undefined);
}

async function processPrompt(
  socket: WebSocket,
  config: AppConfig,
  supabase: SupabaseClient,
  session: Session,
  utterance: string,
  onStateChange: ((state: ConversationState) => void) | undefined,
) {
  session.state = updateFromUtterance(session.state, utterance);
  session.interrupted = false;
  const generation = ++session.generation;
  onStateChange?.(session.state);

  if (session.state.do_not_call_requested) {
    await executeTool(
      supabase,
      config,
      {
        organizationId: session.organizationId,
        callId: session.callId,
        leadId: session.leadId,
        isDemo: session.isDemo,
        language: session.language,
        consentStatus: session.consentStatus,
        state: session.state,
      },
      "mark_do_not_call",
      { source: "conversation", evidenceRef: `call:${session.callId}` },
    );
    sendText(socket, session.language === "cs-CZ"
      ? "Rozumím. Už vás nebudeme znovu kontaktovat."
      : "Understood. We will not call you again.", true);
    return;
  }

  const { data: integration, error } = await supabase
    .from("organization_integrations")
    .select("encrypted_secret")
    .eq("organization_id", session.organizationId)
    .eq("provider", "gemini")
    .eq("mode", session.isDemo ? "demo" : "production")
    .eq("status", "connected")
    .is("revoked_at", null)
    .maybeSingle();
  if (error || !integration?.encrypted_secret) {
    sendText(socket, session.language === "cs-CZ"
      ? "Mohu vám pomoci trochu později."
      : "I am unable to process that right now.", true);
    return;
  }

  const apiKey = decryptSecret(integration.encrypted_secret, config.INTEGRATION_ENCRYPTION_KEY);
  const ai = new GoogleGenAI({ apiKey });

  const { data: organization } = await supabase
    .from("organizations")
    .select("name")
    .eq("id", session.organizationId)
    .maybeSingle();
  const { data: agent } = await supabase
    .from("agent_configs")
    .select("agent_name, welcome_greeting")
    .eq("organization_id", session.organizationId)
    .eq("language", session.language)
    .eq("is_active", true)
    .maybeSingle();
  const systemInstruction = buildAlexPrompt({
    organizationName: organization?.name ?? "your organization",
    agentName: agent?.agent_name ?? "Alex",
    language: session.language,
    welcomeGreeting: agent?.welcome_greeting ?? "",
    verifiedFacts: session.state.verified_company_facts,
    state: session.state,
  });

  session.history.push({
    role: "user",
    parts: [{ text: utterance }],
  });
  await supabase.from("transcript_turns").insert({
    organization_id: session.organizationId,
    call_id: session.callId,
    speaker: "caller",
    text: utterance,
    interrupted: false,
  });

  try {
    let emitted = "";
    let completed = false;
    for (let toolRound = 0; toolRound < 4; toolRound += 1) {
      const stream = await ai.models.generateContentStream({
        model: config.GEMINI_MODEL,
        contents: session.history,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: toolDeclarations }],
        },
      });

      const modelParts: Part[] = [];
      const calls: FunctionCall[] = [];
      const seenCalls = new Set<string>();
      for await (const chunk of stream) {
        if (session.generation !== generation || session.interrupted) break;
        const parts = chunk.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (part.functionCall) {
            const call = part.functionCall;
            const key = call.id ?? `${call.name}:${JSON.stringify(call.args ?? {})}`;
            if (!seenCalls.has(key)) {
              seenCalls.add(key);
              modelParts.push(part);
              calls.push(call);
            }
          } else {
            modelParts.push(part);
          }
        }
        if (calls.length > 0) continue;

        const text = chunk.text;
        if (text) {
          emitted += text;
          sendText(socket, text, false);
        }
      }

      if (session.generation !== generation || session.interrupted) return;
      if (calls.length === 0) {
        if (emitted) {
          session.history.push({ role: "model", parts: [{ text: emitted }] });
        }
        completed = true;
        break;
      }

      session.history.push({ role: "model", parts: modelParts });
      const results: Record<string, unknown>[] = [];
      for (const call of calls) {
        const context: ToolContext = {
          organizationId: session.organizationId,
          callId: session.callId,
          leadId: session.leadId,
          isDemo: session.isDemo,
          language: session.language,
          consentStatus: session.consentStatus,
          state: session.state,
        };
        const result = await executeTool(
          supabase,
          config,
          context,
          call.name ?? "",
          call.args ?? {},
        );
        results.push(result);
        if (result.transferQueued === true) {
          if (socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({
              type: "end",
              handoffData: JSON.stringify({
                reasonCode: "live-agent-handoff",
                callReference: session.callId,
              }),
            }));
          }
          sessions.delete(session.callId);
          return;
        }
      }
      session.history.push(
        ...buildFunctionResponseTurn(modelParts, calls, results).slice(1),
      );
    }

    if (session.generation === generation && !session.interrupted) {
      if (!completed) {
        emitted += session.language === "cs-CZ"
          ? "Omlouvám se, tento krok se nepodařilo dokončit. Mohu vám nabídnout lidskou pomoc."
          : "I could not complete that step. I can offer help from a person.";
        sendText(socket, emitted, false);
      }
      if (!emitted) {
        emitted = session.language === "cs-CZ"
          ? "Mohu to ověřit a pomoci vám."
          : "I can verify that and help you.";
      }
      sendText(socket, "", true);
      await supabase.from("transcript_turns").insert({
        organization_id: session.organizationId,
        call_id: session.callId,
        speaker: "agent",
        text: emitted,
        interrupted: false,
      });
    }
  } catch (error) {
    log("error", "conversation_relay_gemini_failed", {
      organizationId: session.organizationId,
      callId: session.callId,
      reason: error instanceof Error ? error.message : "Unknown Gemini error",
    });
    if (session.generation === generation && !session.interrupted) {
      sendText(socket, session.language === "cs-CZ"
        ? "Mám přerušení spojení. Mohu to zkusit znovu."
        : "I hit a temporary issue. I can try again.", true);
    }
  }
}
