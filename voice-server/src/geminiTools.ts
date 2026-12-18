import type { Content, FunctionCall, Part } from "@google/genai";

export function buildFunctionResponseTurn(
  modelParts: Part[],
  calls: FunctionCall[],
  results: Record<string, unknown>[],
): Content[] {
  if (calls.length === 0 || calls.length !== results.length) {
    throw new Error("Function calls and results must be non-empty and aligned");
  }
  if (!modelParts.some((part) => part.functionCall)) {
    throw new Error("Model function-call content is required");
  }

  const responseParts: Part[] = calls.map((call, index) => {
    if (!call.name) throw new Error("Function call name is required");
    return {
      functionResponse: {
        ...(call.id ? { id: call.id } : {}),
        name: call.name,
        response: results[index],
      },
    };
  });

  return [
    { role: "model", parts: modelParts },
    { role: "user", parts: responseParts },
  ];
}
