type LogLevel = "debug" | "info" | "warn" | "error";

const secretKeyPattern =
  /(authorization|cookie|token|secret|password|api[_-]?key|account[_-]?sid)/i;

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        secretKeyPattern.test(key) ? "[REDACTED]" : scrub(item),
      ]),
    );
  }
  return value;
}

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...scrub(fields) as Record<string, unknown>,
  };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
