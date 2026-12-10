/**
 * Minimal structured JSON logger with mandatory redaction. Every record passes through `redact()`
 * before serialization, so neither PII (emails, phones, names) nor secrets (tokens, keys, signatures)
 * can reach log sinks even if a caller passes them by mistake.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const REDACTED = '[REDACTED]';

/** Keys whose values are always removed, regardless of content (case-insensitive, substring match). */
const SENSITIVE_KEY_PARTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'api-key',
  // Reseller provider account id (auth-userid), finance webhook HMAC values, the reseller provider forward
  // proxy URL.
  'userid',
  'hmac',
  'proxy',
  'signature',
  'credential',
  'private',
  'email',
  'phone',
  'name',
  'handle',
  'contact',
  'address',
  'document',
  'cardholder',
  'body',
  'text',
  'content',
  'message',
];

/** Keys that look sensitive by substring but are safe identifiers we want to keep in logs. */
const SAFE_KEYS = new Set([
  'tool',
  'toolname',
  'msg',
  'event',
  'level',
  'agentid',
  'role',
  'correlationid',
  'outcome',
  'errorcode',
  'orderid',
  'quoteid',
  'chargeid',
  'leadid',
  'caseid',
  'docid',
  'durationms',
  'state',
  'from',
  'to',
  'producttype',
  'sku',
  'band',
  'messageid',
  'documentid',
  'contenthash',
]);

const PATTERNS: Array<[RegExp, string]> = [
  // Reseller-provider-style credentials in query strings / form bodies: api-key=…, auth-userid=…
  [/\b(api-key|auth-userid)=[^&\s"']+/gi, '$1=[REDACTED]'],
  // Credentials embedded in connection strings: scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^:/@\s]+:[^@\s]+@/gi, '$1[REDACTED_CREDENTIALS]@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[REDACTED_JWT]'],
  [/\b(?:pbk|whsec|sk|pk|agt|brd|kp|key)_[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  // Phone-like: optional +, 7+ digits possibly separated by spaces/dashes/dots/parens.
  [/(?<![\w-])\+?\d[\d\s().-]{6,}\d(?![\w-])/g, '[REDACTED_PHONE]'],
];

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase();
  if (SAFE_KEYS.has(k)) return false;
  return SENSITIVE_KEY_PARTS.some((p) => k.includes(p));
}

export function redactString(s: string): string {
  let out = s;
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { errorName: value.name, errorMessage: redactString(value.message) };
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveKey(k) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return '[UNSERIALIZABLE]';
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export type LogSink = (line: string) => void;

export function createLogger(
  opts: { level?: LogLevel; sink?: LogSink; base?: Record<string, unknown> } = {},
): Logger {
  const min = LEVELS[opts.level ?? 'info'];
  const sink: LogSink = opts.sink ?? ((line) => process.stdout.write(`${line}\n`));
  const base = opts.base ?? {};
  const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[level] < min) return;
    const record = redact({ ...base, ...fields }) as Record<string, unknown>;
    sink(JSON.stringify({ time: new Date().toISOString(), level, msg: redactString(msg), ...record }));
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => createLogger({ level: opts.level, sink, base: { ...base, ...fields } }),
  };
}

export const silentLogger: Logger = createLogger({ sink: () => undefined });
