import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { FunctionCall, Part } from "@google/genai";
import { buildFunctionResponseTurn } from "./geminiTools.js";

describe("Gemini function response protocol", () => {
  it("adds model function calls followed by matching user function responses", () => {
    const calls: FunctionCall[] = [
      { id: "call-1", name: "get_available_slots", args: { from: "2026-12-19" } },
      { id: "call-2", name: "save_lead", args: { fullName: "Caller" } },
    ];
    const modelParts: Part[] = calls.map((functionCall) => ({ functionCall }));
    const exchange = buildFunctionResponseTurn(modelParts, calls, [
      { allowed: true, slots: [] },
      { allowed: true, saved: true },
    ]);

    assert.equal(exchange[0].role, "model");
    assert.deepEqual(exchange[0].parts, modelParts);
    assert.equal(exchange[1].role, "user");
    assert.deepEqual(exchange[1].parts?.map((part) => part.functionResponse?.id), [
      "call-1",
      "call-2",
    ]);
    assert.deepEqual(
      exchange[1].parts?.map((part) => part.functionResponse?.response),
      [{ allowed: true, slots: [] }, { allowed: true, saved: true }],
    );
  });

  it("supports API function calls without a call id", () => {
    const call: FunctionCall = { name: "mark_do_not_call", args: {} };
    const exchange = buildFunctionResponseTurn(
      [{ functionCall: call }],
      [call],
      [{ allowed: true }],
    );
    assert.equal(exchange[1].parts?.[0].functionResponse?.name, "mark_do_not_call");
    assert.equal(exchange[1].parts?.[0].functionResponse?.id, undefined);
  });

  it("rejects misaligned calls and results", () => {
    assert.throws(() =>
      buildFunctionResponseTurn(
        [{ functionCall: { name: "save_lead" } }],
        [{ name: "save_lead" }],
        [],
      ),
    );
  });
});
