import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  callbackDispatchIdentity,
  isValidDispatchBearer,
} from "./callbackDispatch.js";
import { ApplicationWebhookIdempotency } from "./webhookIdempotency.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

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

  it("executes simultaneous duplicate webhooks once", async () => {
    const idempotency = new ApplicationWebhookIdempotency();
    let executions = 0;
    const operation = () => {
      executions += 1;
      return Promise.resolve("completed");
    };
    const results = await Promise.all([
      idempotency.runOnce("relay-action:CA123", operation),
      idempotency.runOnce("relay-action:CA123", operation),
      idempotency.runOnce("relay-action:CA123", operation),
    ]);
    assert.equal(executions, 1);
    assert.equal(results.filter((result) => result.executed).length, 1);
  });

  it("returns the completed result for later duplicate webhook", async () => {
    const idempotency = new ApplicationWebhookIdempotency();
    await idempotency.runOnce("terminal:CA123:completed", async () => "same-result");
    const duplicate = await idempotency.runOnce(
      "terminal:CA123:completed",
      async () => "must-not-execute",
    );
    assert.equal(duplicate.executed, false);
    assert.equal(duplicate.value, "same-result");
  });

  it("consolidated SQL package contains guarded RPC and webhook reservation signatures", async () => {
    const sql = await readFile(
      path.resolve("..", "supabase", "migrations", "20261218_complete_sql_consolidation.sql"),
      "utf8",
    );
    assert.match(sql, /create or replace function public\.mark_do_not_call_atomic/);
    assert.match(sql, /create or replace function public\.book_slot_atomic_guarded/);
    assert.match(sql, /create or replace function public\.schedule_callback_atomic_guarded/);
    assert.match(sql, /create or replace function public\.reserve_webhook_event_atomic/);
    assert.match(sql, /create or replace view public\.webhook_duplicate_audit_review/);
    assert.match(sql, /consent_status IS DISTINCT FROM 'granted'/);
    assert.match(sql, /from public\.conversation_sessions[\s\S]*for update/);
    assert.match(sql, /v_session\.generation <> p_generation/);
    assert.match(sql, /state = 'abandoned'/);
    assert.match(sql, /interval '15 minutes'/);
    assert.match(sql, /and state = 'in_progress'/);
  });
});
