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
  organizationId?: string;
  callId: string;
  callSid?: string;
  accountSid?: string;
  language: string;
  voice?: string;
};

type Session = {
  socket: WebSocket;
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
  abortController: AbortController | null;
  recentPrompts: Set<string>;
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
  const setupCallSid = typeof parameters.callSid === "string"
    ? parameters.callSid
    : typeof message.callSid === "string"
      ? message.callSid
      : "";
  const accountSid = typeof parameters.accountSid === "string"
    ? parameters.accountSid
    : typeof message.accountSid === "string"
      ? message.accountSid
      : "";
  const language = typeof parameters.language === "string" ? parameters.language : "en-US";
  const voice = typeof parameters.voice === "string" ? parameters.voice : undefined;
  if (!callId && !setupCallSid) return null;
  return {
    organizationId: organizationId || undefined,
    callId: callId || setupCallSid,
    language,
    voice,
    ...(setupCallSid ? { callSid: setupCallSid } : {}),
    ...(accountSid ? { accountSid } : {}),
  };
}

function sendText(socket: WebSocket, token: string, last = false) {
  if (socket.readyState !== socket.OPEN) return;
  socket.send(JSON.stringify({ type: "text", token, last }));
}

export function isCurrentGeneration(
  sessionGeneration: number,
  generation: number,
  interrupted: boolean,
  aborted: boolean,
): boolean {
  return !interrupted && !aborted && sessionGeneration === generation;
}

export function createExecutionTimeout(milliseconds = 25_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), milliseconds);
  timeout.unref();
  return {
    controller,
    clear: () => clearTimeout(timeout),
  };
}

export function cleanupConversationRelaySocket(
  socket: WebSocket,
  supabase?: SupabaseClient,
) {
  const session = socketSessions.get(socket);
  if (!session) return;
  session.generation += 1;
  session.interrupted = true;
  session.abortController?.abort();
  if (supabase) {
    void supabase.rpc("set_conversation_generation", {
      p_organization_id: session.organizationId,
      p_call_id: session.callId,
      p_generation: session.generation,
      p_interrupted: true,
    });
  }
  if (sessions.get(session.callId) === session) {
    sessions.delete(session.callId);
  }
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
    if (socketSessions.has(socket)) {
      socket.close(1008, "Duplicate setup");
      return;
    }

    try {
      const { data: call, error: callError } = await supabase
        .from("calls")
        .select("id, organization_id, lead_id, call_sid, language, is_demo")
        .eq("id", setup.callId)
        .maybeSingle();
      if (callError || !call) {
        socket.close(1008, "Call context rejected");
        return;
      }
      if (setup.organizationId && setup.organizationId !== call.organization_id) {
        socket.close(1008, "Call tenant mismatch");
        return;
      }
      if (setup.callSid && call.call_sid && setup.callSid !== call.call_sid) {
        socket.close(1008, "CallSid tenant mismatch");
        return;
      }
      const organizationId = call.organization_id;
      const locale = localeSchema.parse(setup.language || call.language);
      const voice = setup.voice ? voiceSchema.parse(setup.voice) : null;

      const mode = call.is_demo ? "demo" : "production";
      if (setup.accountSid) {
        const { data: twilioIntegration, error: twilioError } = await supabase
          .from("organization_integrations")
          .select("account_sid")
          .eq("organization_id", organizationId)
          .eq("provider", "twilio")
          .eq("mode", mode)
          .eq("status", "connected")
          .is("revoked_at", null)
          .maybeSingle();
        if (twilioError || !twilioIntegration ||
            twilioIntegration.account_sid !== setup.accountSid) {
          socket.close(1008, "Account context rejected");
          return;
        }
      }
      const { error: generationError } = await supabase.rpc(
        "set_conversation_generation",
        {
          p_organization_id: organizationId,
          p_call_id: setup.callId,
          p_generation: 0,
          p_interrupted: false,
        },
      );
      if (generationError) {
        socket.close(1011, "Could not initialize conversation execution state");
        return;
      }
      const { data: persistedSession, error: persistedSessionError } = await supabase
        .from("conversation_sessions")
        .select("generation, interrupted")
        .eq("organization_id", organizationId)
        .eq("call_id", setup.callId)
        .maybeSingle();
      if (persistedSessionError || !persistedSession) {
        socket.close(1011, "Could not recover conversation execution state");
        return;
      }
      const { data: geminiIntegration, error: geminiError } = await supabase
        .from("organization_integrations")
        .select("encrypted_secret, status")
        .eq("organization_id", organizationId)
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
          .eq("id", organizationId)
          .maybeSingle(),
        supabase
          .from("agent_configs")
          .select("agent_name, welcome_greeting, allowed_facts_json")
          .eq("organization_id", organizationId)
          .eq("language", locale)
          .eq("is_active", true)
          .maybeSingle(),
        call.lead_id
          ? supabase
              .from("leads")
              .select("consent_status, callback_purpose, status")
              .eq("id", call.lead_id)
              .eq("organization_id", organizationId)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);

      if (organizationResult.error || !organizationResult.data ||
          organizationResult.data.is_demo !== call.is_demo ||
          (organizationResult.data.is_demo && config.APP_ENV === "production")) {
        socket.close(1008, "Organization demo boundary rejected");
        return;
      }
      if (agentResult.error) {
        socket.close(1008, "Agent configuration unavailable");
        return;
      }
      if (!agentResult.data) {
        socket.close(1008, "Active agent configuration not found");
        return;
      }
      if (leadResult.error) {
        socket.close(1008, "Lead context unavailable");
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
      let consentStatus = leadResult.data?.consent_status ?? "unknown";
      if (leadResult.data?.status === "Do Not Call") consentStatus = "do_not_call";
      const session: Session = {
        socket,
        organizationId,
        callId: setup.callId,
        leadId: call.lead_id,
        isDemo: call.is_demo,
        language: locale,
        voice,
        consentStatus,
        state,
        history: [],
        generation: persistedSession.generation,
        interrupted: false,
        abortController: null,
        recentPrompts: new Set<string>(),
      };
      const existingSession = sessions.get(setup.callId);
      if (existingSession && existingSession !== session) {
        existingSession.generation += 1;
        existingSession.abortController?.abort();
        if (existingSession.socket.readyState === existingSession.socket.OPEN) {
          existingSession.socket.close(1012, "Call reconnected");
        }
      }
      sessions.set(setup.callId, session);
      socketSessions.set(socket, session);

      const greeting = agentResult.data?.welcome_greeting ||
        "Hello. How can I help you today?";
      sendText(socket, greeting, true);
      log("info", "conversation_relay_setup", {
        organizationId,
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
    session.abortController?.abort();
    void supabase.rpc("set_conversation_generation", {
      p_organization_id: session.organizationId,
      p_call_id: session.callId,
      p_generation: session.generation,
      p_interrupted: true,
    }).then(({ error }) => {
      if (error) log("warn", "conversation_generation_interrupt_persist_failed", {
        organizationId: session.organizationId,
        callId: session.callId,
      });
    });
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
    session.generation += 1;
    session.abortController?.abort();
    void supabase.rpc("set_conversation_generation", {
      p_organization_id: session.organizationId,
      p_call_id: session.callId,
      p_generation: session.generation,
      p_interrupted: true,
    });
    if (sessions.get(session.callId) === session) sessions.delete(session.callId);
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
  if (message.last === false ||
      message.turnState === "start" ||
      message.turnState === "interim") return;
  const promptKey = `${utterance.trim().toLowerCase()}:${String(message.last ?? "true")}`;
  if (session.recentPrompts.has(promptKey)) return;
  session.recentPrompts.add(promptKey);
  setTimeout(() => session.recentPrompts.delete(promptKey), 2500).unref();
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
  session.abortController?.abort();
  const executionTimeout = createExecutionTimeout();
  const abortController = executionTimeout.controller;
  session.abortController = abortController;
  onStateChange?.(session.state);

  const { error: statePersistenceError } = await supabase.rpc(
    "set_conversation_state",
    {
      p_organization_id: session.organizationId,
      p_call_id: session.callId,
      p_generation: generation,
      p_interrupted: false,
      p_state_json: session.state,
    },
  );
  if (statePersistenceError) {
    executionTimeout.clear();
    log("error", "conversation_state_persist_failed", {
      organizationId: session.organizationId,
      callId: session.callId,
      generation,
    });
    sendText(socket, session.language === "cs-CZ"
      ? "Mohu pomoci, ale spojení není stabilní."
      : "I can help, but the call context is temporarily unavailable.", true);
    return;
  }

  try {
  if (session.state.do_not_call_requested) {
    if (!isCurrentGeneration(session.generation, generation, session.interrupted, abortController.signal.aborted)) {
      executionTimeout.clear();
      return;
    }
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
        executionContext: {
          sessionId: session.callId,
          generation,
          signal: abortController.signal,
          isCurrent: () => isCurrentGeneration(
            session.generation,
            generation,
            session.interrupted,
            abortController.signal.aborted,
          ),
        },
      },
      "mark_do_not_call",
      { source: "conversation", evidenceRef: `call:${session.callId}` },
    );
    if (isCurrentGeneration(
      session.generation,
      generation,
      session.interrupted,
      abortController.signal.aborted,
    )) {
      sendText(socket, session.language === "cs-CZ"
        ? "Rozumím. Už vás nebudeme znovu kontaktovat."
        : "Understood. We will not call you again.", true);
    }
    executionTimeout.clear();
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
    executionTimeout.clear();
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

    let emitted = "";
    let completed = false;
    for (let toolRound = 0; toolRound < 4; toolRound += 1) {
      const stream = await ai.models.generateContentStream({
        model: config.GEMINI_MODEL,
        contents: session.history,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: toolDeclarations }],
          abortSignal: abortController.signal,
        },
      });

      const modelParts: Part[] = [];
      const calls: FunctionCall[] = [];
      const seenCalls = new Set<string>();
      for await (const chunk of stream) {
        if (!isCurrentGeneration(
          session.generation,
          generation,
          session.interrupted,
          abortController.signal.aborted,
        )) break;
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
        if (text && isCurrentGeneration(
          session.generation,
          generation,
          session.interrupted,
          abortController.signal.aborted,
        )) {
          emitted += text;
          sendText(socket, text, false);
        }
      }

      if (!isCurrentGeneration(
        session.generation,
        generation,
        session.interrupted,
        abortController.signal.aborted,
      )) return;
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
        if (!isCurrentGeneration(
          session.generation,
          generation,
          session.interrupted,
          abortController.signal.aborted,
        )) return;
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

    if (isCurrentGeneration(
      session.generation,
      generation,
      session.interrupted,
      abortController.signal.aborted,
    )) {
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
    if (isCurrentGeneration(
      session.generation,
      generation,
      session.interrupted,
      abortController.signal.aborted,
    )) {
      sendText(socket, session.language === "cs-CZ"
        ? "Mám přerušení spojení. Mohu to zkusit znovu."
        : "I hit a temporary issue. I can try again.", true);
    }
  } finally {
    executionTimeout.clear();
  }
}
