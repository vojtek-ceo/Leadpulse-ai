import { z } from "zod";

export const SUPPORTED_LOCALES = ["en-US", "cs-CZ"] as const;
export const SUPPORTED_VOICES = [
  "Polly.Matthew-Neural",
  "Polly.Joanna-Neural",
  "Polly.Livy-Neural",
  "Polly.Zuzana-Neural",
] as const;

export const localeSchema = z.enum(SUPPORTED_LOCALES);
export const voiceSchema = z.enum(SUPPORTED_VOICES);
export const e164Schema = z.string().regex(/^\+[1-9]\d{1,14}$/);
export const organizationIdSchema = z.uuid();

export function validateLocale(locale: string): string {
  return localeSchema.parse(locale);
}

export function validateVoice(voice: string): string {
  return voiceSchema.parse(voice);
}
