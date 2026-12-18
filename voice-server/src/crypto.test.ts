import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decryptSecret, encryptSecret } from "./crypto.js";

describe("integration secret encryption", () => {
  it("round-trips AES-256-GCM ciphertext", () => {
    const key = "11".repeat(32);
    const plaintext = "test-secret";
    const encrypted = encryptSecret(plaintext, key);

    assert.match(encrypted, /^v1\.[A-Za-z0-9+/]+={0,2}\.[A-Za-z0-9+/]+={0,2}\.[A-Za-z0-9+/]+={0,2}$/);
    assert.equal(decryptSecret(encrypted, key), plaintext);
  });

  it("rejects ciphertext altered after encryption", () => {
    const key = "22".repeat(32);
    const encrypted = encryptSecret("test-secret", key);
    const parts = encrypted.split(".");
    parts[3] = `${parts[3].slice(0, -1)}A`;

    assert.throws(() => decryptSecret(parts.join("."), key));
  });

  it("rejects invalid key encodings", () => {
    assert.throws(
      () => encryptSecret("test", "short-key"),
      /INTEGRATION_ENCRYPTION_KEY/,
    );
  });
});
