import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppConfig } from "./config.js";
import { log } from "./logger.js";
import type { ConversationState } from "./conversationState.js";
import { evaluateToolTrust } from "./trust.js";
import { createTwilioClient, getActiveTwilioIntegration } from "./telephony.js";
import { Type, type FunctionDeclaration } from "@google/genai";

export type ToolContext = {
  organizationId: string;
  callId: string;
  leadId: string | null;
  isDemo: boolean;
  language: string;
  consentStatus: string;
  state: ConversationState;
  executionContext?: ToolExecutionContext;
};

export type ToolExecutionContext = {
  sessionId: string;
  generation: number;
  signal: AbortSignal;
  isCurrent: () => boolean;
};

export function isToolExecutionCurrent(context: ToolContext): boolean {
  const execution = context.executionContext;
  if (!execution) return true;
  return !execution.signal.aborted &&
    execution.sessionId === context.callId &&
    execution.isCurrent();
}

export const toolDeclarations: FunctionDeclaration[] = [
  {
    name: "get_available_slots",
    description: "Get currently available appointments for this organization.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        from: { type: Type.STRING, description: "Optional ISO start time." },
        to: { type: Type.STRING, description: "Optional ISO end time." },
      },
    },
  },
  {
    name: "book_appointment",
    description: "Book a verified availability slot for the caller.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        slotId: { type: Type.STRING },
        notes: { type: Type.STRING },
      },
      required: ["slotId"],
    },
  },
  {
    name: "save_lead",
    description: "Save or update only caller-provided lead information.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fullName: { type: Type.STRING },
        company: { type: Type.STRING },
        serviceInterest: { type: Type.STRING },
        budgetNotes: { type: Type.STRING },
        urgency: { type: Type.STRING },
      },
    },
  },
  {
    name: "schedule_callback",
    description: "Schedule a callback only when callback consent is explicitly recorded.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        scheduledCallbackAt: { type: Type.STRING },
        callbackPurpose: { type: Type.STRING },
      },
      required: ["scheduledCallbackAt", "callbackPurpose"],
    },
  },
  {
    name: "handoff_to_human",
    description: "Request a live human handoff or employee notification.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        reason: { type: Type.STRING },
      },
      required: ["reason"],
    },
  },
  {
    name: "mark_do_not_call",
    description: "Persist the caller's do-not-call and opt-out request.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        source: { type: Type.STRING },
        evidenceRef: { type: Type.STRING },
      },
    },
  },
];

async function audit(
  supabase: SupabaseClient,
  context: ToolContext,
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  durationMs: number,
) {
  const safeArgs = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      ["fullName", "company", "budgetNotes", "callbackPurpose", "reason", "evidenceRef"]
        .includes(key)
        ? "[REDACTED]"
        : value,
    ]),
  );
  const execution = await supabase.from("tool_executions").insert({
    organization_id: context.organizationId,
    call_id: context.callId,
    tool_name: toolName,
    arguments_json: safeArgs,
    result_json: result,
    duration_ms: durationMs,
  });
  if (execution.error) throw new Error("Could not persist tool execution audit");

  const trustEvent = await supabase.from("trust_events").insert({
    organization_id: context.organizationId,
    call_id: context.callId,
    lead_id: context.leadId,
    event_type: "tool_execution",
    decision: result.allowed === false ? "rejected" : "executed",
    reason: typeof result.reason === "string" ? result.reason : null,
    metadata_json: { toolName },
  });
  if (trustEvent.error) throw new Error("Could not persist trust event audit");
}

export async function executeTool(
  supabase: SupabaseClient,
  config: AppConfig,
  context: ToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  if (!isToolExecutionCurrent(context)) {
    return {
      allowed: false,
      reason: "Execution context is stale or cancelled.",
      staleExecution: true,
    };
  }
  const trust = evaluateToolTrust(context.state, toolName, context.consentStatus);
  if (!trust.allowed) {
    const result = { allowed: false, reason: trust.reason, decision: trust.decision };
    await audit(supabase, context, toolName, args, result, Date.now() - started);
    // Continue to common audit handling; no mutation was performed.
  }

  let result: Record<string, unknown>;
  try {
    if (toolName === "get_available_slots") {
      const from = typeof args.from === "string" ? args.from : new Date().toISOString();
      let query = supabase
        .from("availability_slots")
        .select("id, starts_at, ends_at")
        .eq("organization_id", context.organizationId)
        .eq("is_demo", context.isDemo)
        .eq("is_booked", false)
        .gte("starts_at", from)
        .order("starts_at", { ascending: true })
        .limit(20);
      if (typeof args.to === "string") query = query.lte("ends_at", args.to);
      const { data, error } = await query;
      if (error) throw error;
      result = { allowed: true, slots: data ?? [] };
    } else if (toolName === "book_appointment") {
      if (!context.leadId) {
        result = { allowed: false, reason: "A lead must be established before booking." };
      } else {
        const slotId = typeof args.slotId === "string" ? args.slotId : "";
        if (!slotId) throw new Error("slotId is required");
        if (!isToolExecutionCurrent(context)) {
          result = { allowed: false, reason: "Execution context became stale before booking.", staleExecution: true };
        } else {
          const generation = context.executionContext?.generation;
          const rpcName = generation === undefined
            ? "book_slot_atomic"
            : "book_slot_atomic_guarded";
          const rpcParams = generation === undefined
            ? {
                p_organization_id: context.organizationId,
                p_slot_id: slotId,
                p_lead_id: context.leadId,
                p_call_id: context.callId,
                p_notes: typeof args.notes === "string" ? args.notes : null,
              }
            : {
                p_organization_id: context.organizationId,
                p_slot_id: slotId,
                p_lead_id: context.leadId,
                p_call_id: context.callId,
                p_generation: generation,
                p_notes: typeof args.notes === "string" ? args.notes : null,
              };
          const { data, error } = await supabase.rpc(rpcName, rpcParams);
          if (error) throw error;
          result = { allowed: true, confirmed: true, appointmentId: data };
          if (!isToolExecutionCurrent(context)) {
            log("warn", "tool_execution_interrupted_after_booking", {
              organizationId: context.organizationId,
              callId: context.callId,
              toolName,
            });
          }

          if (isToolExecutionCurrent(context)) {
            try {
              const lead = await supabase
                .from("leads")
                .select("phone")
                .eq("id", context.leadId)
                .eq("organization_id", context.organizationId)
                .maybeSingle();
              if (!lead.error && lead.data?.phone) {
                const integration = await getActiveTwilioIntegration(
                  supabase,
                  context.organizationId,
                  context.isDemo ? "demo" : "production",
                );
                if (isToolExecutionCurrent(context) &&
                    integration &&
                    config.TWILIO_FROM_PHONE_NUMBER) {
                  await createTwilioClient(integration, config).messages.create({
                    to: lead.data.phone,
                    from: config.TWILIO_FROM_PHONE_NUMBER,
                    body: "Your appointment request is confirmed.",
                  });
                }
              }
            } catch (error) {
              log("warn", "booking_sms_failed_isolated", {
                organizationId: context.organizationId,
                callId: context.callId,
                reason: error instanceof Error ? error.message : "Unknown SMS error",
              });
              result.smsConfirmed = false;
            }
          }
        }
      }
    } else if (toolName === "save_lead") {
      if (!context.leadId) {
        result = { allowed: false, reason: "No lead is associated with this call." };
      } else {
        const updates: Record<string, unknown> = {};
        for (const [key, value] of [
          ["full_name", args.fullName],
          ["company", args.company],
          ["service_interest", args.serviceInterest],
          ["budget_notes", args.budgetNotes],
          ["urgency", args.urgency],
        ] as const) {
          if (typeof value === "string" && value.trim()) updates[key] = value.trim();
        }
        if (!isToolExecutionCurrent(context) || Object.keys(updates).length === 0) {
          result = Object.keys(updates).length === 0
            ? { allowed: false, reason: "No caller-provided lead fields were supplied." }
            : { allowed: false, reason: "Execution context became stale before lead update.", staleExecution: true };
        } else {
          const generation = context.executionContext?.generation;
          if (generation === undefined) {
            const { error } = await supabase
              .from("leads")
              .update(updates)
              .eq("id", context.leadId)
              .eq("organization_id", context.organizationId);
            if (error) throw error;
            result = { allowed: true, saved: true };
          } else {
            const { data: saved, error } = await supabase.rpc(
              "save_lead_atomic_guarded",
              {
                p_organization_id: context.organizationId,
                p_lead_id: context.leadId,
                p_call_id: context.callId,
                p_generation: generation,
                p_updates: updates,
              },
            );
            if (error) throw error;
            if (saved !== true) {
              result = { allowed: false, reason: "Lead update was rejected by the execution guard.", staleExecution: true };
              // Keep result stale and let common audit handling persist the rejection.
            } else {
              result = { allowed: true, saved: true };
            }
          }
        }
      }
    } else if (toolName === "schedule_callback") {
      if (!context.leadId) {
        result = { allowed: false, reason: "No lead is associated with this call." };
      } else {
        const scheduledCallbackAt = typeof args.scheduledCallbackAt === "string"
          ? args.scheduledCallbackAt
          : "";
        const callbackPurpose = typeof args.callbackPurpose === "string"
          ? args.callbackPurpose.trim()
          : "";
        const scheduledAt = Date.parse(scheduledCallbackAt);
        if (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now() ||
            !callbackPurpose || callbackPurpose.length > 240) {
          throw new Error("A future callback time and purpose are required");
        }
        if (!isToolExecutionCurrent(context)) {
          result = { allowed: false, reason: "Execution context became stale before callback scheduling.", staleExecution: true };
        } else {
          const generation = context.executionContext?.generation;
          const rpcName = generation === undefined
            ? "schedule_callback_atomic"
            : "schedule_callback_atomic_guarded";
          const rpcParams = generation === undefined
            ? {
                p_organization_id: context.organizationId,
                p_lead_id: context.leadId,
                p_call_id: context.callId,
                p_scheduled_callback_at: scheduledCallbackAt,
                p_callback_purpose: callbackPurpose,
                p_source: "conversation",
                p_evidence_ref: `call:${context.callId}`,
              }
            : {
                p_organization_id: context.organizationId,
                p_lead_id: context.leadId,
                p_call_id: context.callId,
                p_generation: generation,
                p_scheduled_callback_at: scheduledCallbackAt,
                p_callback_purpose: callbackPurpose,
                p_source: "conversation",
                p_evidence_ref: `call:${context.callId}`,
              };
          const { data: scheduled, error } = await supabase.rpc(rpcName, rpcParams);
        if (error) throw error;
        result = { allowed: true, scheduled: scheduled === true };
        }
      }
    } else if (toolName === "handoff_to_human") {
      if (!isToolExecutionCurrent(context)) {
        result = { allowed: false, reason: "Execution context became stale before handoff.", staleExecution: true };
      } else {
      context.state.handoff_requested = true;
      context.state.active_task = "handoff";
      const { data: agent, error } = await supabase
        .from("agent_configs")
        .select("handoff_phone")
        .eq("organization_id", context.organizationId)
        .eq("language", context.language)
        .eq("is_active", true)
        .maybeSingle();
      if (error) throw error;
      const destinationConfigured =
        typeof agent?.handoff_phone === "string" &&
        /^\+[1-9]\d{1,14}$/.test(agent.handoff_phone);
      const { error: handoffAuditError } = await supabase.from("trust_events").insert({
        organization_id: context.organizationId,
        call_id: context.callId,
        lead_id: context.leadId,
        event_type: "human_handoff_requested",
        decision: destinationConfigured ? "transfer_queued" : "destination_unavailable",
        reason: "Caller requested human assistance.",
        metadata_json: { destinationConfigured },
      });
      if (handoffAuditError) throw handoffAuditError;
      result = {
        allowed: true,
        handoffRequested: true,
        transferQueued: destinationConfigured,
        transferUnavailable: !destinationConfigured,
      };
      }
    } else if (toolName === "mark_do_not_call") {
      if (!context.leadId) {
        result = { allowed: false, reason: "No lead is associated with this call." };
      } else if (!isToolExecutionCurrent(context)) {
        result = { allowed: false, reason: "Execution context became stale before opt-out.", staleExecution: true };
      } else {
        const generation = context.executionContext?.generation;
        if (generation === undefined) {
          result = {
            allowed: false,
            reason: "DNC requires a generation-bound execution context.",
            staleExecution: true,
          };
        } else {
          const { data: updated, error } = await supabase.rpc(
            "mark_do_not_call_atomic",
            {
              p_organization_id: context.organizationId,
              p_lead_id: context.leadId,
              p_call_id: context.callId,
              p_generation: generation,
              p_source: typeof args.source === "string" ? args.source : "conversation",
              p_evidence_ref: typeof args.evidenceRef === "string"
                ? args.evidenceRef
                : `call:${context.callId}`,
            },
          );
          if (error) throw error;
          if (updated !== true) {
            result = {
              allowed: false,
              reason: "DNC update was rejected by call, lead or generation guard.",
              staleExecution: true,
            };
          } else {
            context.state.do_not_call_requested = true;
            context.state.active_task = "opt_out";
            result = { allowed: true, doNotCall: true };
          }
        }
      }
    } else {
      result = { allowed: false, reason: "Unknown tool." };
    }
  } catch (error) {
    log("error", "stage4_tool_failed", {
      organizationId: context.organizationId,
      callId: context.callId,
      toolName,
      reason: error instanceof Error ? error.message : "Unknown tool error",
    });
    result = {
      allowed: false,
      reason: "Tool execution failed safely.",
      transientFailure: true,
    };
  }

  await audit(supabase, context, toolName, args, result, Date.now() - started);
  return result;
}
