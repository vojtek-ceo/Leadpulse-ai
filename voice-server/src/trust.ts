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
  if (state.do_not_call_requested && toolName === "mark_do_not_call") {
    return { allowed: true, decision: "allow", reason: "Explicit opt-out is authorized." };
  }
  if (state.do_not_call_requested) {
    return {
      allowed: false,
      decision: "lock",
      reason: "Do-not-call lock prohibits sales and outbound tools.",
    };
  }
  if (toolName === "mark_do_not_call") {
    return {
      allowed: false,
      decision: "reject",
      reason: "An explicit opt-out request has not been detected.",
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
  if (toolName === "handoff_to_human") {
    return {
      allowed: false,
      decision: "reject",
      reason: "A human handoff request has not been detected.",
    };
  }
  if (
    (state.customer_sentiment === "frustrated" || state.customer_sentiment === "angry") &&
    ["book_appointment", "save_lead", "schedule_callback"].includes(toolName)
  ) {
    return {
      allowed: false,
      decision: "lock",
      reason: "Customer frustration pauses sales and booking actions.",
    };
  }
  if (toolName === "book_appointment" &&
      (!state.booking_intent_confirmed ||
       consentStatus !== "granted")) {
    return {
      allowed: false,
      decision: "reject",
      reason: "Booking requires explicit customer intent and granted consent.",
    };
  }
  if (toolName === "save_lead" && consentStatus === "do_not_call") {
    return {
      allowed: false,
      decision: "reject",
      reason: "Lead data changes are blocked for opted-out customers.",
    };
  }
  if (
    toolName === "save_lead" &&
    consentStatus !== "granted" &&
    consentStatus !== "callback_requested"
  ) {
    return {
      allowed: false,
      decision: "reject",
      reason: "Lead qualification requires verified caller consent.",
    };
  }
  if (
    toolName === "schedule_callback" &&
    (!state.callback_requested || consentStatus === "do_not_call")
  ) {
    return {
      allowed: false,
      decision: "reject",
      reason: "An explicit callback request is required and cannot override do-not-call.",
    };
  }
  return { allowed: true, decision: "allow", reason: "Tool permitted by backend policy." };
}
