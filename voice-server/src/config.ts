import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3001),
  PUBLIC_VOICE_URL: z.string().url().optional(),
  APP_ENV: z.enum(["demo", "staging", "production"]).default("demo"),
  ALLOW_DEMO_ORG_FALLBACK: z.enum(["true", "false"]).default("true"),
  ENABLE_OUTBOUND_CALLS: z.enum(["true", "false"]).default("false"),
  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(1),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-2.5-flash"),
  GEMINI_STARTUP_VERIFY: z.enum(["true", "false"]).default("true"),
  GEMINI_API_BASE_URL: z.string().url().default(
    "https://generativelanguage.googleapis.com/v1beta",
  ),
  INTEGRATION_ENCRYPTION_KEY: z.string().min(1),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_API_KEY_SID: z.string().optional(),
  TWILIO_API_KEY_SECRET: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_WEBHOOK_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM_PHONE_NUMBER: z.string().optional(),
  CALLBACK_DISPATCH_SECRET: z.string().min(32).optional(),
  VOICE_STARTUP_VERIFY_INTEGRATIONS: z.enum(["true", "false"]).default("false"),
  DEFAULT_LOCALE: z.enum(["en-US", "cs-CZ"]).default("en-US"),
  SUPPORTED_LOCALES: z.string().default("en-US,cs-CZ"),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid voice-server environment: ${parsed.error.message}`);
  }
  return parsed.data;
}
