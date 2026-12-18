import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import twilio from "twilio";
import {
  buildInboundConversationRelayTwiML,
  initializeInboundCall,
  normalizeTwilioPhoneNumber,
  parseInboundWebhookPayload,
  resolveInboundPhoneNumber,
} from "./inbound.js";
import { validateTwilioSignature } from "./telephony.js";
import { syncOrganizationPhoneNumbers } from "./telephony.js";

function fakeSupabase(tables: Record<string, {
  data?: unknown;
  error?: { message: string } | null;
}>): SupabaseClient {
  return {
    from(table: string) {
      const result = tables[table] ?? { data: null, error: null };
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = () => chain;
      chain.is = () => chain;
      chain.limit = (count: number) => Promise.resolve({
        data: Array.isArray(result.data) ? result.data.slice(0, count) : result.data,
        error: result.error ?? null,
      });
      chain.maybeSingle = () => Promise.resolve({
        data: result.data,
        error: result.error ?? null,
      });
      chain.insert = () => chain;
      chain.update = () => chain;
      chain.single = () => Promise.resolve({
        data: result.data,
        error: result.error ?? null,
      });
      return chain;
    },
  } as unknown as SupabaseClient;
}

describe("Inbound Twilio foundation", () => {
  it("normalizes and validates called and caller phone numbers", () => {
    assert.equal(normalizeTwilioPhoneNumber("+420 777 123 456"), "+420777123456");
    assert.equal(normalizeTwilioPhoneNumber("00420777123456"), "+420777123456");
    assert.equal(normalizeTwilioPhoneNumber("invalid"), null);
  });

  it("extracts a valid inbound webhook payload", () => {
    assert.deepEqual(parseInboundWebhookPayload({
      CallSid: "CA1234567890abcdef1234567890abcdef",
      From: "+420777123456",
      To: "+420601123456",
    }), {
      callSid: "CA1234567890abcdef1234567890abcdef",
      from: "+420777123456",
      to: "+420601123456",
    });
  });

  it("rejects missing or malformed inbound webhook fields", () => {
    assert.equal(parseInboundWebhookPayload({
      CallSid: "short",
      From: "+420777123456",
      To: "+420601123456",
    }), null);
    assert.equal(parseInboundWebhookPayload({
      CallSid: "CA1234567890abcdef1234567890abcdef",
      From: "bad",
      To: "+420601123456",
    }), null);
  });

  it("validates and rejects Twilio signatures", () => {
    const token = "test-auth-token";
    const url = "https://voice.example.com/webhooks/twilio/voice";
    const params = {
      CallSid: "CA1234567890abcdef1234567890abcdef",
      From: "+420777123456",
      To: "+420601123456",
    };
    const signature = twilio.getExpectedTwilioSignature(token, url, params);
    assert.equal(validateTwilioSignature(token, signature, url, params), true);
    assert.equal(validateTwilioSignature(token, "invalid", url, params), false);
  });

  it("resolves exactly one active organization and integration", async () => {
    const supabase = fakeSupabase({
      organization_phone_numbers: {
        data: [{
          organization_id: "org-a",
          twilio_integration_id: "int-a",
          is_active: true,
        }],
      },
      organizations: {
        data: { id: "org-a", is_demo: false },
      },
      organization_integrations: {
        data: {
          id: "int-a",
          organization_id: "org-a",
          mode: "production",
          status: "connected",
          account_sid: "AC123",
          api_key_sid: "SK123",
          encrypted_secret: "encrypted",
          webhook_signing_secret_enc: "webhook",
          revoked_at: null,
        },
      },
    });
    const result = await resolveInboundPhoneNumber(supabase, "+420601123456");
    assert.equal(result.status, "resolved");
    if (result.status === "resolved") {
      assert.equal(result.organizationId, "org-a");
      assert.equal(result.isDemo, false);
    }
  });

  it("returns unknown for an unregistered number", async () => {
    const supabase = fakeSupabase({
      organization_phone_numbers: { data: [] },
    });
    assert.deepEqual(
      await resolveInboundPhoneNumber(supabase, "+420601123456"),
      { status: "unknown" },
    );
  });

  it("returns inactive for a disabled number", async () => {
    const supabase = fakeSupabase({
      organization_phone_numbers: {
        data: [{
          organization_id: "org-a",
          twilio_integration_id: "int-a",
          is_active: false,
        }],
      },
    });
    assert.deepEqual(
      await resolveInboundPhoneNumber(supabase, "+420601123456"),
      { status: "inactive" },
    );
  });

  it("rejects ambiguous or cross-tenant integration mappings", async () => {
    const ambiguous = fakeSupabase({
      organization_phone_numbers: {
        data: [
          { organization_id: "org-a", twilio_integration_id: "int-a", is_active: true },
          { organization_id: "org-b", twilio_integration_id: "int-b", is_active: true },
        ],
      },
    });
    assert.deepEqual(
      await resolveInboundPhoneNumber(ambiguous, "+420601123456"),
      { status: "ambiguous" },
    );

    const crossTenant = fakeSupabase({
      organization_phone_numbers: {
        data: [{
          organization_id: "org-a",
          twilio_integration_id: "int-b",
          is_active: true,
        }],
      },
      organizations: { data: { id: "org-a", is_demo: false } },
      organization_integrations: {
        data: {
          id: "int-b",
          organization_id: "org-b",
          mode: "production",
          status: "connected",
          account_sid: "AC123",
          api_key_sid: "SK123",
          encrypted_secret: "encrypted",
          webhook_signing_secret_enc: "webhook",
          revoked_at: null,
        },
      },
    });
    assert.deepEqual(
      await resolveInboundPhoneNumber(crossTenant, "+420601123456"),
      { status: "integration_unavailable" },
    );
  });

  it("surfaces database failures", async () => {
    const supabase = fakeSupabase({
      organization_phone_numbers: {
        data: null,
        error: { message: "database unavailable" },
      },
    });
    assert.equal(
      (await resolveInboundPhoneNumber(supabase, "+420601123456")).status,
      "database_error",
    );
  });

  it("generates valid bound ConversationRelay TwiML", () => {
    const xml = buildInboundConversationRelayTwiML({
      publicVoiceUrl: "https://voice.example.com",
      callId: "11111111-1111-4111-8111-111111111111",
      language: "cs-CZ",
      voice: "Polly.Zuzana-Neural",
      welcomeGreeting: "Dobrý den",
    });
    assert.match(xml, /<Connect action="https:\/\/voice\.example\.com\/webhooks\/twilio\/relay-action"/);
    assert.match(xml, /wss:\/\/voice\.example\.com\/conversation-relay\?callId=/);
    assert.match(xml, /<Parameter name="callId"/);
    assert.match(xml, /applicationReconnect="true"/);
    assert.doesNotMatch(xml, /organizationId/);
  });

  it("returns a duplicate CallSid as an existing call without creating another", async () => {
    const supabase = fakeSupabase({
      calls: {
        data: {
          id: "call-a",
          organization_id: "org-a",
          lead_id: null,
          is_demo: false,
        },
      },
    });
    const result = await initializeInboundCall(
      supabase,
      {
        callSid: "CA1234567890abcdef1234567890abcdef",
        from: "+420777123456",
        to: "+420601123456",
      },
      "org-a",
      false,
      "en-US",
    );
    assert.equal(result.status, "duplicate");
  });

  it("rejects a duplicate call result with a tenant mismatch", async () => {
    const supabase = fakeSupabase({
      calls: {
        data: {
          id: "call-a",
          organization_id: "org-b",
          lead_id: null,
          is_demo: false,
        },
      },
    });
    const result = await initializeInboundCall(
      supabase,
      {
        callSid: "CA1234567890abcdef1234567890abcdef",
        from: "+420777123456",
        to: "+420601123456",
      },
      "org-a",
      false,
      "en-US",
    );
    assert.equal(result.status, "database_error");
  });

  it("returns a database failure when inbound call initialization fails", async () => {
    const supabase = fakeSupabase({
      calls: {
        data: null,
        error: { message: "database unavailable" },
      },
    });
    const result = await initializeInboundCall(
      supabase,
      {
        callSid: "CA1234567890abcdef1234567890abcdef",
        from: "+420777123456",
        to: "+420601123456",
      },
      "org-a",
      false,
      "en-US",
    );
    assert.deepEqual(result, {
      status: "database_error",
      message: "Could not reconcile inbound CallSid",
    });
  });

  it("does not transfer a phone number owned by another organization", async () => {
    const supabase = fakeSupabase({
      organization_phone_numbers: {
        data: {
          organization_id: "org-b",
          twilio_integration_id: "int-b",
        },
      },
    });
    const result = await syncOrganizationPhoneNumbers(
      supabase,
      "org-a",
      "int-a",
      ["+420601123456"],
    );
    assert.deepEqual(result, { registered: 0, skipped: 1 });
  });

});
