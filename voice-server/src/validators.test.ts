import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { e164Schema, localeSchema, voiceSchema } from "./validators.js";

describe("voice configuration validators", () => {
  it("accepts supported locales", () => {
    assert.equal(localeSchema.parse("en-US"), "en-US");
    assert.equal(localeSchema.parse("cs-CZ"), "cs-CZ");
  });

  it("rejects unsupported locales and voices", () => {
    assert.throws(() => localeSchema.parse("fr-FR"));
    assert.throws(() => voiceSchema.parse("Polly.Unknown"));
  });

  it("requires E.164 phone numbers", () => {
    assert.equal(e164Schema.parse("+420123456789"), "+420123456789");
    assert.throws(() => e164Schema.parse("420123456789"));
  });
});
