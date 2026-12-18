import type { AppConfig } from "./config.js";
import { log } from "./logger.js";

export type GeminiVerification = {
  valid: boolean;
  model: string;
  streaming: boolean;
  functionCalling: boolean;
  detail?: string;
};

export async function verifyGeminiCapability(
  config: AppConfig,
  apiKey: string,
): Promise<GeminiVerification> {
  const base = config.GEMINI_API_BASE_URL.replace(/\/$/, "");
  const model = encodeURIComponent(config.GEMINI_MODEL);

  const body = {
    contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
    tools: [{
      functionDeclarations: [{
        name: "startup_health_check",
        description: "A read-only startup capability health check.",
        parameters: {
          type: "OBJECT",
          properties: {},
        },
      }],
    }],
  };

  try {
    const generateResponse = await fetch(
      `${base}/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (!generateResponse.ok) {
      const detail = await generateResponse.text();
      return {
        valid: false,
        model: config.GEMINI_MODEL,
        streaming: false,
        functionCalling: false,
        detail: `Gemini generateContent rejected: ${generateResponse.status} ${detail.slice(0, 300)}`,
      };
    }

    const streamResponse = await fetch(
      `${base}/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (!streamResponse.ok) {
      const detail = await streamResponse.text();
      return {
        valid: false,
        model: config.GEMINI_MODEL,
        streaming: false,
        functionCalling: true,
        detail: `Gemini streaming rejected: ${streamResponse.status} ${detail.slice(0, 300)}`,
      };
    }

    await streamResponse.body?.cancel();
    log("info", "gemini_capability_verified", { model: config.GEMINI_MODEL });
    return {
      valid: true,
      model: config.GEMINI_MODEL,
      streaming: true,
      functionCalling: true,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown Gemini verification error";
    return {
      valid: false,
      model: config.GEMINI_MODEL,
      streaming: false,
      functionCalling: false,
      detail,
    };
  }
}
