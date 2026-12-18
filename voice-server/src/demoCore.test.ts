import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { demoScenarios } from "./demoCore.js";
import { toolDeclarations } from "./toolLayer.js";
import { updateFromUtterance, createConversationState } from "./conversationState.js";

describe("Demo Playground and Test Center", () => {
  it("provides the required comprehensive scenario coverage", () => {
    const ids = demoScenarios.map((scenario) => scenario.id);
    for (const required of [
      "cz-conversation",
      "intent",
      "interruption",
      "topic-change",
      "context",
      "incomplete",
      "complaint",
      "objection",
      "callback",
      "booking",
      "correction",
      "manipulation",
      "dnc",
      "tool-security",
      "service-error",
    ]) {
      assert.equal(ids.includes(required), true);
    }
  });

  it("uses the shared conversation state for booking and DNC", () => {
    const booking = updateFromUtterance(createConversationState(), "Chci si rezervovat termín na opravu");
    assert.equal(booking.original_customer_goal, "book_appointment");
    assert.equal(booking.booking_intent_confirmed, true);

    const dnc = updateFromUtterance(createConversationState(), "Přestaňte mi volat");
    assert.equal(dnc.do_not_call_requested, true);
    assert.equal(dnc.active_task, "opt_out");
  });

  it("exposes the existing tool declarations to demo Gemini calls", () => {
    const names = toolDeclarations.map((tool) => tool.name);
    assert.deepEqual(names, [
      "get_available_slots",
      "book_appointment",
      "save_lead",
      "schedule_callback",
      "handoff_to_human",
      "mark_do_not_call",
    ]);
  });
});
