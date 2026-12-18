import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "v1";

function decodeKey(input: string): Buffer {
  if (/^[a-fA-F0-9]{64}$/.test(input)) return Buffer.from(input, "hex");

  try {
    const decoded = Buffer.from(input, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // Fall through to a clear configuration error.
  }

  throw new Error(
    "INTEGRATION_ENCRYPTION_KEY must be 32 bytes encoded as hex or base64",
  );
}

export function encryptSecret(plaintext: string, keyMaterial: string): string {
  const key = decodeKey(keyMaterial);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [PREFIX, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(".");
}

export function decryptSecret(encrypted: string, keyMaterial: string): string {
  const [prefix, ivPart, tagPart, ciphertextPart, ...extra] = encrypted.split(".");
  if (prefix !== PREFIX || !ivPart || !tagPart || !ciphertextPart || extra.length) {
    throw new Error("Invalid encrypted secret format");
  }

  const key = decodeKey(keyMaterial);
  const iv = Buffer.from(ivPart, "base64");
  const tag = Buffer.from(tagPart, "base64");
  const ciphertext = Buffer.from(ciphertextPart, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
