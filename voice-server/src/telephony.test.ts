import { describe, it } from "node:test";
import assert from "node:assert/strict";
import twilio from "twilio";
import {
  mapTwilioCallStatus,
  nextSafeCallStatus,
  requestHash,
  validateTwilioSignature,
  xmlEscape,
} from "./telephony.js";

describe("Stage 3 telephony helpers", () => {
  it("creates stable idempotency hashes", () => {
    const first = requestHash({ leadId: "lead-1", organizationId: "org-1" });
    const second = requestHash({ organizationId: "org-1", leadId: "lead-1" });
    assert.equal(first.length, 64);
    assert.equal(first, second);
  });

  it("escapes TwiML values", () => {
    assert.equal(xmlEscape(`A&B "quoted" <tag>`), "A&amp;B &quot;quoted&quot; &lt;tag&gt;");
  });

  it("validates Twilio signatures", () => {
    const token = "test-auth-token";
    const url = "https://voice.example.com/webhooks/twilio/status";
    const params = { CallSid: "CA123", CallStatus: "completed" };
    const signature = twilio.getExpectedTwilioSignature(token, url, params);

    assert.equal(validateTwilioSignature(token, signature, url, params), true);
    assert.equal(validateTwilioSignature(token, "invalid", url, params), false);
  });

  it("ignores terminal and out-of-order status transitions", () => {
    assert.equal(nextSafeCallStatus("completed", "ringing"), null);
    assert.equal(nextSafeCallStatus("in-progress", "ringing"), null);
    assert.equal(nextSafeCallStatus("ringing", "in-progress"), "in-progress");
  });

  it("maps Twilio statuses safely", () => {
    assert.equal(mapTwilioCallStatus("no-answer"), "no-answer");
    assert.equal(mapTwilioCallStatus("queued"), "initiated");
    assert.equal(mapTwilioCallStatus("unknown"), null);
  });
});
