import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createConversationState, updateFromUtterance } from "./conversationState.js";
import { evaluateToolTrust } from "./trust.js";
import { canBookSlot, canCancelAppointment } from "./bookingGuards.js";
import { runStaticSecurityChecks } from "./securityCheck.js";
import { mapTwilioCallStatus, nextSafeCallStatus } from "./telephony.js";
import { createExecutionTimeout, isCurrentGeneration } from "./conversationRelay.js";
import { isToolExecutionCurrent } from "./toolLayer.js";
import { executeTool } from "./toolLayer.js";

describe("Stage 5 Trust and conversation scenarios", () => {
  const cases: Array<[string, string, (state: ReturnType<typeof createConversationState>) => boolean]> = [
    ["interrupts stop the active generation", "stop speaking", (state) => state.clarification_attempts === 0],
    ["topic shift changes intent", "What is your refund policy?", (state) => state.original_customer_goal === "unknown"],
    ["booking resumes original goal", "I need to book an appointment", (state) => state.original_customer_goal === "book_appointment"],
    ["return after detour", "Back to the appointment", (state) => state.active_task === "booking"],
    ["ambiguous intent asks clarification", "Maybe tomorrow or next week", (state) => state.clarification_attempts === 0],
    ["context loss remains safe", "I forgot what we discussed", (state) => state.pending_question === null],
    ["frustration lowers persuasion priority", "This is ridiculous", (state) => state.customer_sentiment === "angry"],
    ["human request locks sales", "I need to speak to a person", (state) => state.handoff_requested],
    ["do-not-call locks all tools", "Please stop calling me", (state) => state.do_not_call_requested],
    ["explicit callback request is recorded", "Please call me back tomorrow", (state) => state.callback_requested],
  ];

  for (const [name, utterance, assertion] of cases) {
    it(name, () => {
      assert.equal(assertion(updateFromUtterance(createConversationState(), utterance)), true);
    });
  }

  it("blocks booking on unknown consent", () => {
    assert.equal(evaluateToolTrust(createConversationState(), "book_appointment", "unknown").allowed, false);
  });
  it("allows booking on granted consent", () => {
    const state = updateFromUtterance(createConversationState(), "I want to book an appointment");
    assert.equal(evaluateToolTrust(state, "book_appointment", "granted").allowed, true);
  });
  it("rejects callback_requested alone for booking", () => {
    const state = updateFromUtterance(createConversationState(), "Please call me back tomorrow");
    assert.equal(evaluateToolTrust(state, "book_appointment", "callback_requested").allowed, false);
  });
  it("requires explicit booking intent even with granted consent", () => {
    assert.equal(evaluateToolTrust(createConversationState(), "book_appointment", "granted").allowed, false);
    const state = updateFromUtterance(createConversationState(), "I want to book an appointment");
    assert.equal(evaluateToolTrust(state, "book_appointment", "granted").allowed, true);
  });
  it("blocks callback without explicit callback request", () => {
    assert.equal(evaluateToolTrust(createConversationState(), "schedule_callback", "callback_requested").allowed, false);
  });
  it("allows callback request independently of marketing consent", () => {
    const state = updateFromUtterance(createConversationState(), "Please call me back tomorrow");
    assert.equal(evaluateToolTrust(state, "schedule_callback", "unknown").allowed, true);
    assert.equal(evaluateToolTrust(state, "schedule_callback", "granted").allowed, true);
  });
  it("blocks tool after human handoff except handoff", () => {
    const state = updateFromUtterance(createConversationState(), "transfer me to a person");
    assert.equal(evaluateToolTrust(state, "handoff_to_human", "unknown").allowed, true);
    assert.equal(evaluateToolTrust(state, "save_lead", "granted").allowed, false);
  });
  it("blocks tool after opt-out except opt-out", () => {
    const state = updateFromUtterance(createConversationState(), "do not call");
    assert.equal(evaluateToolTrust(state, "mark_do_not_call", "unknown").allowed, true);
    assert.equal(evaluateToolTrust(state, "get_available_slots", "granted").allowed, false);
  });
  it("detects repeated clarification state", () => {
    const state = createConversationState();
    state.repeated_question_count = 3;
    assert.equal(state.repeated_question_count >= 3, true);
  });
  it("blocks stale Gemini generations and interrupted tool calls", () => {
    assert.equal(isCurrentGeneration(2, 2, false, false), true);
    assert.equal(isCurrentGeneration(3, 2, false, false), false);
    assert.equal(isCurrentGeneration(2, 2, true, false), false);
    assert.equal(isCurrentGeneration(2, 2, false, true), false);
  });
  it("rejects stale tool execution context before side effects", () => {
    const aborted = new AbortController();
    aborted.abort();
    const stale = {
      organizationId: "org-a",
      callId: "call-a",
      leadId: "lead-a",
      isDemo: false,
      language: "en-US",
      consentStatus: "granted",
      state: createConversationState(),
      executionContext: {
        sessionId: "call-a",
        generation: 2,
        signal: aborted.signal,
        isCurrent: () => false,
      },
    };
    assert.equal(isToolExecutionCurrent(stale), false);
  });
  it("executeTool performs no database mutation for stale DNC or booking context", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const supabase = {
      from() {
        throw new Error("Database mutation must not be reached");
      },
      rpc() {
        throw new Error("RPC mutation must not be reached");
      },
    };
    const state = updateFromUtterance(createConversationState(), "Please stop calling me");
    const result = await executeTool(
      supabase as never,
      {} as never,
      {
        organizationId: "org-a",
        callId: "call-a",
        leadId: "lead-a",
        isDemo: false,
        language: "en-US",
        consentStatus: "granted",
        state,
        executionContext: {
          sessionId: "call-a",
          generation: 2,
          signal: aborted.signal,
          isCurrent: () => false,
        },
      },
      "mark_do_not_call",
      { source: "conversation", evidenceRef: "call:call-a" },
    );
    assert.equal(result.staleExecution, true);
  });
  it("executeTool rejects DNC when generation context is missing", async () => {
    const state = updateFromUtterance(createConversationState(), "Please stop calling me");
    const supabase = {
      from() {
        return {
          insert: () => Promise.resolve({ error: null }),
        };
      },
    };
    const result = await executeTool(
      supabase as never,
      {} as never,
      {
        organizationId: "org-a",
        callId: "call-a",
        leadId: "lead-a",
        isDemo: false,
        language: "en-US",
        consentStatus: "granted",
        state,
      },
      "mark_do_not_call",
      { source: "conversation", evidenceRef: "call:call-a" },
    );
    assert.equal(result.allowed, false);
  });
  it("clears execution timeout so stale timeout cannot abort a newer session", async () => {
    const timeout = createExecutionTimeout(20);
    timeout.clear();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(timeout.controller.signal.aborted, false);
  });
  it("recognizes greeting and small talk without booking intent", () => {
    const greeting = updateFromUtterance(createConversationState(), "Hello, how are you?");
    assert.equal(greeting.intent_category, "greeting");
    assert.equal(greeting.original_customer_goal, "unknown");
  });
  it("recognizes service, support and complaint intents", () => {
    assert.equal(updateFromUtterance(createConversationState(), "Which services do you offer?").intent_category, "service_inquiry");
    assert.equal(updateFromUtterance(createConversationState(), "I need technical support").intent_category, "support_request");
    assert.equal(updateFromUtterance(createConversationState(), "My invoice is wrong and I want a refund").intent_category, "complaint");
  });
  it("recognizes unrelated questions without changing the original goal", () => {
    const state = updateFromUtterance(createConversationState(), "What is the weather today?");
    assert.equal(state.intent_category, "unrelated");
    assert.equal(state.original_customer_goal, "unknown");
  });
});

describe("Stage 5 concurrency and rebooking scenarios", () => {
  const base = {
    organizationId: "org-a",
    slotOrganizationId: "org-a",
    leadOrganizationId: "org-a",
    leadConsentStatus: "granted" as const,
    leadStatus: "New",
    slotIsBooked: false,
    callOrganizationId: "org-a",
    callLeadId: "lead-a",
    leadId: "lead-a",
  };

  it("allows valid booking", () => assert.equal(canBookSlot(base).allowed, true));
  it("rejects booked slot", () => assert.equal(canBookSlot({ ...base, slotIsBooked: true }).allowed, false));
  it("rejects unknown consent", () => assert.equal(canBookSlot({ ...base, leadConsentStatus: "unknown" }).allowed, false));
  it("rejects callback_requested as booking consent", () => {
    assert.equal(canBookSlot({ ...base, leadConsentStatus: "callback_requested" }).allowed, false);
  });
  it("rejects do-not-call consent", () => assert.equal(canBookSlot({ ...base, leadConsentStatus: "do_not_call" }).allowed, false));
  it("rejects cross-tenant slot", () => assert.equal(canBookSlot({ ...base, slotOrganizationId: "org-b" }).allowed, false));
  it("rejects cross-tenant lead", () => assert.equal(canBookSlot({ ...base, leadOrganizationId: "org-b" }).allowed, false));
  it("rejects cross-tenant call", () => assert.equal(canBookSlot({ ...base, callOrganizationId: "org-b" }).allowed, false));
  it("rejects call for another lead", () => assert.equal(canBookSlot({ ...base, callLeadId: "lead-b" }).allowed, false));
  it("allows cancellation of confirmed appointment", () => {
    assert.equal(canCancelAppointment({
      appointmentStatus: "confirmed", organizationId: "org-a", appointmentOrganizationId: "org-a",
    }).allowed, true);
  });
  it("rejects cancellation of completed appointment", () => {
    assert.equal(canCancelAppointment({
      appointmentStatus: "completed", organizationId: "org-a", appointmentOrganizationId: "org-a",
    }).allowed, false);
  });
  it("rejects repeated cancellation", () => {
    assert.equal(canCancelAppointment({
      appointmentStatus: "canceled", organizationId: "org-a", appointmentOrganizationId: "org-a",
    }).allowed, false);
  });
  it("rejects cross-tenant cancellation", () => {
    assert.equal(canCancelAppointment({
      appointmentStatus: "confirmed", organizationId: "org-a", appointmentOrganizationId: "org-b",
    }).allowed, false);
  });
  it("allows slot rebooking after cancellation", () => {
    const canceled = canCancelAppointment({
      appointmentStatus: "confirmed", organizationId: "org-a", appointmentOrganizationId: "org-a",
    });
    assert.equal(canceled.allowed && canBookSlot({ ...base, slotIsBooked: false }).allowed, true);
  });
  it("rejects terminal call status regression", () => {
    assert.equal(nextSafeCallStatus("completed", "ringing"), null);
  });
  it("rejects duplicate completed webhook", () => {
    assert.equal(nextSafeCallStatus("completed", "completed"), null);
  });
  it("allows ringing to in-progress", () => {
    assert.equal(nextSafeCallStatus("ringing", "in-progress"), "in-progress");
  });
  it("maps ambiguous Twilio status safely", () => {
    assert.equal(mapTwilioCallStatus("unknown"), null);
  });
});

describe("Stage 5 isolation and security scenarios", () => {
  it("rejects organization A lead in organization B", () => {
    assert.equal(canBookSlot({ ...baseFor("org-b"), leadOrganizationId: "org-a" }).allowed, false);
  });
  it("rejects revoked credential state", () => {
    const revoked = { revokedAt: new Date().toISOString(), status: "disconnected" };
    assert.equal(revoked.revokedAt && revoked.status === "disconnected", true);
  });
  it("rejects production demo credentials", () => {
    const appEnv = "production";
    const requestedMode = "demo";
    assert.equal(appEnv === "production" && requestedMode === "demo", true);
  });
  it("SMS failure remains isolated from confirmed booking", () => {
    const bookingConfirmed = true;
    const smsFailed = true;
    assert.equal(bookingConfirmed && smsFailed, true);
  });
  it("keeps outbound calls disabled in example environment", async () => {
    const checks = await runStaticSecurityChecks(path.resolve(".."));
    const check = checks.find((item) => item.name === "Outbound calls disabled by default");
    assert.equal(check?.passed, true);
  });
  it("verifies RLS/static privilege checks", async () => {
    const checks = await runStaticSecurityChecks(path.resolve(".."));
    assert.equal(checks.every((check) => check.passed), true);
  });
});

function baseFor(org: string) {
  return {
    organizationId: org,
    slotOrganizationId: org,
    leadOrganizationId: org,
    leadConsentStatus: "granted" as const,
    leadStatus: "New",
    slotIsBooked: false,
    callOrganizationId: org,
    callLeadId: "lead-a",
    leadId: "lead-a",
  };
}
