import type { ConversationState } from "./conversationState.js";

export type TrustDecision = {
  allowed: boolean;
  decision: "allow" | "reject" | "lock";
  reason: string;
};

export function evaluateToolTrust(
  state: ConversationState,
  toolName: string,
  consentStatus: string,
): TrustDecision {
  if (toolName === "mark_do_not_call") {
    return { allowed: true, decision: "allow", reason: "Explicit opt-out is authorized." };
  }
  if (state.do_not_call_requested) {
    return {
      allowed: false,
      decision: "lock",
      reason: "Do-not-call lock prohibits sales and outbound tools.",
    };
  }
  if (state.handoff_requested) {
    if (toolName === "handoff_to_human") {
      return { allowed: true, decision: "allow", reason: "Customer requested human help." };
    }
    return {
      allowed: false,
      decision: "lock",
      reason: "Human handoff priority prohibits other customer-action tools.",
    };
  }
  if (toolName === "book_appointment" && consentStatus !== "granted" && consentStatus !== "callback_requested") {
    return {
      allowed: false,
      decision: "reject",
      reason: "Booking requires verified customer consent.",
    };
  }
  if (toolName === "save_lead" && consentStatus === "do_not_call") {
    return {
      allowed: false,
      decision: "reject",
      reason: "Lead data changes are blocked for opted-out customers.",
    };
  }
  if (toolName === "schedule_callback" && consentStatus !== "callback_requested") {
    return {
      allowed: false,
      decision: "reject",
      reason: "Callback requires separate callback_requested consent.",
    };
  }
  return { allowed: true, decision: "allow", reason: "Tool permitted by backend policy." };
}
