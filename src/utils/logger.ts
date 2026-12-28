import { emitJobLog } from "./jobLogBus.js";

const REDACTED_KEYS = new Set([
  "x-api-key",
  "api_key",
  "apikey",
  "authorization",
  "supabase_service_role_key",
  "headers",
]);

function sanitizeMeta(meta?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      clean[key] = "[REDACTED]";
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

function formatLine(level: "INFO" | "WARN" | "ERROR", message: string, meta?: Record<string, unknown>): string {
  const ts = new Date().toISOString();
  const safeMeta = sanitizeMeta(meta);
  return safeMeta
    ? `[${ts}] [${level}] ${message} ${JSON.stringify(safeMeta)}`
    : `[${ts}] [${level}] ${message}`;
}

export const logger = {
  info(message: string, meta?: Record<string, unknown>): void {
    const safeMeta = sanitizeMeta(meta);
    console.log(formatLine("INFO", message, safeMeta));
    emitJobLog("INFO", message, safeMeta);
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    const safeMeta = sanitizeMeta(meta);
    console.warn(formatLine("WARN", message, safeMeta));
    emitJobLog("WARN", message, safeMeta);
  },
  error(message: string, meta?: Record<string, unknown>): void {
    const safeMeta = sanitizeMeta(meta);
    console.error(formatLine("ERROR", message, safeMeta));
    emitJobLog("ERROR", message, safeMeta);
  },
};
