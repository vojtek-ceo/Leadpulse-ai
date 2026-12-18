import twilio from "twilio";
import type { AppConfig } from "./config.js";

export type TwilioCredentials = {
  accountSid: string;
  apiKeySid: string;
  apiKeySecret: string;
  webhookSigningSecret?: string;
};

export type TwilioVerification = {
  valid: boolean;
  detail?: string;
  phoneNumberCount?: number;
};

export async function verifyTwilioCredentials(
  credentials: TwilioCredentials,
  config: AppConfig,
): Promise<TwilioVerification> {
  try {
    const client = twilio(
      credentials.apiKeySid,
      credentials.apiKeySecret,
      { accountSid: credentials.accountSid },
    );
    await client.keys(credentials.apiKeySid).fetch();

    const phoneNumbers = await client.incomingPhoneNumbers.list({ limit: 100 });
    if (config.PUBLIC_VOICE_URL && credentials.webhookSigningSecret) {
      if (!/^https:\/\//.test(config.PUBLIC_VOICE_URL)) {
        throw new Error("PUBLIC_VOICE_URL must use HTTPS");
      }
    }

    return {
      valid: true,
      phoneNumberCount: phoneNumbers.length,
    };
  } catch (error) {
    return {
      valid: false,
      detail: error instanceof Error ? error.message : "Twilio verification failed",
    };
  }
}
