import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  callbackDispatchIdentity,
  isValidDispatchBearer,
} from "./callbackDispatch.js";

describe("callback dispatcher authorization and idempotence", () => {
  it("accepts only the configured bearer secret", () => {
    const secret = "dispatch-secret-value-32-characters";
    assert.equal(isValidDispatchBearer(`Bearer ${secret}`, secret), true);
  });

  it("rejects absent and wrong dispatch credentials", () => {
    assert.equal(isValidDispatchBearer(undefined, "a".repeat(32)), false);
    assert.equal(isValidDispatchBearer("Bearer wrong", "a".repeat(32)), false);
    assert.equal(isValidDispatchBearer("Bearer a".repeat(4), undefined), false);
  });

  it("creates deterministic per-callback reservation identity", () => {
    const callback = {
      id: "11111111-1111-4111-8111-111111111111",
      organization_id: "22222222-2222-4222-8222-222222222222",
      phone: "+14155550100",
      callback_purpose: "Service appointment",
      scheduled_callback_at: "2026-12-19T10:00:00.000Z",
      is_demo: false,
    };
    assert.deepEqual(callbackDispatchIdentity(callback), callbackDispatchIdentity(callback));
    assert.match(callbackDispatchIdentity(callback).key, /^callback:/);
    assert.equal(callbackDispatchIdentity(callback).hash.length, 64);
  });
});
