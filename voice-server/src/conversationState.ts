export type ConversationState = {
  current_customer_intent: string;
  original_customer_goal: string;
  active_task: "booking" | "lead_qualification" | "callback" | "handoff" | "opt_out" | "general";
  pending_question: string | null;
  collected_information: Record<string, unknown>;
  verified_company_facts: string[];
  unresolved_questions: string[];
  appointment_state: "none" | "checking" | "confirmed" | "failed";
  customer_sentiment: "neutral" | "positive" | "frustrated" | "angry";
  handoff_requested: boolean;
  do_not_call_requested: boolean;
  callback_requested: boolean;
  clarification_attempts: number;
  repeated_question_count: number;
};

export function createConversationState(facts: string[] = []): ConversationState {
  return {
    current_customer_intent: "unknown",
    original_customer_goal: "unknown",
    active_task: "general",
    pending_question: null,
    collected_information: {},
    verified_company_facts: facts,
    unresolved_questions: [],
    appointment_state: "none",
    customer_sentiment: "neutral",
    handoff_requested: false,
    do_not_call_requested: false,
    callback_requested: false,
    clarification_attempts: 0,
    repeated_question_count: 0,
  };
}

export function updateFromUtterance(
  state: ConversationState,
  utterance: string,
): ConversationState {
  const text = utterance.toLowerCase();
  const next = { ...state };

  if (/\b(stop calling|do not call|don't call|remove me|unsubscribe|přestaňte volat)\b/.test(text)) {
    next.do_not_call_requested = true;
    next.active_task = "opt_out";
  }
  if (/\b(human|employee|person|representative|live transfer|člověk|operátor|živý)\b/.test(text)) {
    next.handoff_requested = true;
    next.active_task = "handoff";
  }
  if (/\b(call me back|callback|call back|return my call|zavolejte mi zpět|zavolejte zpět|ozvěte se mi)\b/.test(text)) {
    next.callback_requested = true;
    if (!next.handoff_requested && !next.do_not_call_requested) {
      next.active_task = "callback";
    }
  }
  if (/\b(frustrated|angry|ridiculous|terrible|fed up|naštvan|nepochopen|nevolejte)\b/.test(text)) {
    next.customer_sentiment = "angry";
  } else if (/\b(frustrat|unhappy|annoyed|rozzloben)\b/.test(text)) {
    next.customer_sentiment = "frustrated";
  }
  if (/\b(book|appointment|schedule|rezervovat|objednat|termín)\b/.test(text)) {
    if (state.original_customer_goal === "unknown") {
      next.original_customer_goal = "book_appointment";
    }
    if (!next.handoff_requested && !next.do_not_call_requested) {
      next.active_task = "booking";
    }
  }
  next.current_customer_intent = text.slice(0, 160);
  return next;
}
