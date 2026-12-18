export type ConversationState = {
  booking_intent_confirmed: boolean;
  intent_category: "greeting" | "small_talk" | "service_inquiry" | "support_request" | "complaint" | "booking" | "callback" | "handoff" | "opt_out" | "unrelated" | "unknown";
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
    booking_intent_confirmed: false,
    intent_category: "unknown",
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
  next.intent_category = "unknown";

  if (/\b(weather|joke|news|sport|politics|election|movie|game|počasí|zprávy|sport|politika|volby|film|hra)\b/.test(text)) {
    next.intent_category = "unrelated";
  } else if (/^(hi|hello|hey|good (morning|afternoon|evening)|dobrý den|ahoj|dobré ráno|čau)\b/.test(text)) {
    next.intent_category = "greeting";
  } else if (/\b(how are you|what's up|joke|weather|news|capital of|počasí|jak se máš|vtip)\b/.test(text)) {
    next.intent_category = "small_talk";
  } else if (/\b(refund|invoice|billing|broken|error|problem|issue|failed|complaint|vrát|faktura|platba|rozbité|chyba|problém|stížnost|nefunguje)\b/.test(text)) {
    next.intent_category = "complaint";
  } else if (/(\bhelp\b|\bsupport\b|\bassist|technical|trouble|potřebuji pomoc|podpora|technick|nemohu|nefunguje)\b/.test(text)) {
    next.intent_category = "support_request";
  } else if (/\b(service|services|offer|price|pricing|cost|how much|what do you|do you provide|služby|nabízíte|kolik stojí|cen[a-y]|oprava|instalace|údržba)\b/.test(text)) {
    next.intent_category = "service_inquiry";
  }

  if (/\b(stop calling|do not call|don't call|remove me|unsubscribe|přestaňte volat|přestaňte mi volat|nevolejte mi|přestaňte volat mi)\b/.test(text)) {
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
    next.booking_intent_confirmed = /\b(i want to book|please book|book an appointment|make a booking|schedule (an )?appointment|chci si (rezervovat|objednat)|potřebuju (rezervovat|objednat)|chci (rezervovat|objednat)|prosím rezervuj|prosím objednej)\b/.test(text);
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
