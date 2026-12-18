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
  phoneNumbers?: string[];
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

    const incomingPhoneNumbers = await client.incomingPhoneNumbers.list({ limit: 100 });
    const phoneNumbers = incomingPhoneNumbers
      .filter((number) => number.capabilities.voice)
      .map((number) => number.phoneNumber)
      .filter((number): number is string =>
        typeof number === "string" && /^\+[1-9]\d{1,14}$/.test(number));
    if (config.PUBLIC_VOICE_URL && credentials.webhookSigningSecret) {
      if (!/^https:\/\//.test(config.PUBLIC_VOICE_URL)) {
        throw new Error("PUBLIC_VOICE_URL must use HTTPS");
      }
    }

    return {
      valid: true,
      phoneNumberCount: phoneNumbers.length,
      phoneNumbers,
    };
  } catch (error) {
    return {
      valid: false,
      detail: error instanceof Error ? error.message : "Twilio verification failed",
    };
  }
}
