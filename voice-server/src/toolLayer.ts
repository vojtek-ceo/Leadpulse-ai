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
  consentStatus: string;
  state: ConversationState;
};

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
  await supabase.from("tool_executions").insert({
    organization_id: context.organizationId,
    call_id: context.callId,
    tool_name: toolName,
    arguments_json: args,
    result_json: result,
    duration_ms: durationMs,
  });
  await supabase.from("trust_events").insert({
    organization_id: context.organizationId,
    call_id: context.callId,
    lead_id: context.leadId,
    event_type: "tool_execution",
    decision: result.allowed === false ? "rejected" : "executed",
    reason: typeof result.reason === "string" ? result.reason : null,
    metadata_json: { toolName },
  });
}

export async function executeTool(
  supabase: SupabaseClient,
  config: AppConfig,
  context: ToolContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  const trust = evaluateToolTrust(context.state, toolName, context.consentStatus);
  if (!trust.allowed) {
    const result = { allowed: false, reason: trust.reason, decision: trust.decision };
    await audit(supabase, context, toolName, args, result, Date.now() - started);
    return result;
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
        const { data, error } = await supabase.rpc("book_slot_atomic", {
          p_organization_id: context.organizationId,
          p_slot_id: slotId,
          p_lead_id: context.leadId,
          p_call_id: context.callId,
          p_notes: typeof args.notes === "string" ? args.notes : null,
        });
        if (error) throw error;
        result = { allowed: true, confirmed: true, appointmentId: data };

        if (context.leadId) {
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
              if (integration && config.TWILIO_FROM_PHONE_NUMBER) {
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
        const { error } = await supabase
          .from("leads")
          .update(updates)
          .eq("id", context.leadId)
          .eq("organization_id", context.organizationId);
        if (error) throw error;
        result = { allowed: true, saved: true };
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
        if (!scheduledCallbackAt || !callbackPurpose) throw new Error("Callback details are required");
        const { error } = await supabase
          .from("leads")
          .update({
            scheduled_callback_at: scheduledCallbackAt,
            callback_purpose: callbackPurpose,
            callback_status: "scheduled",
          })
          .eq("id", context.leadId)
          .eq("organization_id", context.organizationId)
          .eq("consent_status", "callback_requested");
        if (error) throw error;
        result = { allowed: true, scheduled: true };
      }
    } else if (toolName === "handoff_to_human") {
      context.state.handoff_requested = true;
      context.state.active_task = "handoff";
      await supabase.from("trust_events").insert({
        organization_id: context.organizationId,
        call_id: context.callId,
        lead_id: context.leadId,
        event_type: "human_handoff_requested",
        decision: "accepted",
        reason: typeof args.reason === "string" ? args.reason : "Customer requested help",
        metadata_json: { liveTransfer: false, notificationOnly: true },
      });
      result = {
        allowed: true,
        handoffRequested: true,
        liveTransfer: false,
        notificationScheduled: true,
      };
    } else if (toolName === "mark_do_not_call") {
      if (!context.leadId) {
        result = { allowed: false, reason: "No lead is associated with this call." };
      } else {
        await supabase
          .from("leads")
          .update({ consent_status: "do_not_call", status: "Do Not Call" })
          .eq("id", context.leadId)
          .eq("organization_id", context.organizationId);
        await supabase.from("consent_audit").insert({
          organization_id: context.organizationId,
          lead_id: context.leadId,
          consent_status: "do_not_call",
          source: typeof args.source === "string" ? args.source : "conversation",
          purpose: "outbound_calls",
          evidence_ref: typeof args.evidenceRef === "string" ? args.evidenceRef : "voice-request",
        });
        context.state.do_not_call_requested = true;
        context.state.active_task = "opt_out";
        result = { allowed: true, doNotCall: true };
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
