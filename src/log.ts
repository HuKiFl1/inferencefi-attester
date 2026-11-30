const secrets = new Set<string>();
const SECRET_FIELD = /key|secret|password|passphrase|mnemonic|seed|token/i;

/** Remember a secret value so it is scrubbed from every log line, whatever field it ends up in. */
export function registerSecret(value: string): void {
  const v = value.trim();
  if (v.length >= 8) {
    secrets.add(v);
    secrets.add(v.toLowerCase());
    if (/^0x/i.test(v)) secrets.add(v.slice(2).toLowerCase());
  }
}

function scrub(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  return out;
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_FIELD.test(k) && !/^(jobId|leaf|root|eventKey)$/.test(k) ? "[REDACTED]" : redact(v, depth + 1);
    return out;
  }
  return value;
}

export type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

/** JSON-lines logger. Fields that look like secrets and every registered secret value are redacted. */
export function createLogger({ level = "info", write = (line: string) => process.stdout.write(line + "\n") }: { level?: Level; write?: (line: string) => void } = {}): Logger {
  const emit = (l: Level, msg: string, data?: Record<string, unknown>) => {
    if (ORDER[l] < ORDER[level]) return;
    write(scrub(JSON.stringify({ t: new Date().toISOString(), level: l, msg, ...(redact(data ?? {}) as object) })));
  };
  return {
    debug: (m, d) => emit("debug", m, d),
    info: (m, d) => emit("info", m, d),
    warn: (m, d) => emit("warn", m, d),
    error: (m, d) => emit("error", m, d),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
