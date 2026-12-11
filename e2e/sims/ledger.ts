import { appendFileSync, mkdirSync } from 'node:fs';
import { pseudonym } from './http.js';

/** One request seen by a simulator (or the proxy/DNS), in global order. */
export interface LedgerEntry {
  seq: number;
  ts: string;
  /** Scenario active when the request arrived (informational: async calls may straddle scenarios). */
  scenario: string | null;
  host: string;
  method: string;
  path: string;
  /** Route template, e.g. `POST /v1/charges`; `unknown` when no route matched. */
  route: string;
  status: number;
  /** Entity keys extracted from the request (quoteId, orderId, domain, to, chargeId …). */
  keys: Record<string, string>;
  /** Request validated against the contract. */
  reqOk: boolean;
  issues?: string[];
  unknown?: boolean;
  viaTunnel?: boolean;
  /** Fault applied, if any. */
  fault?: string;
  /** Parsed request body (in memory only; the on-disk copy is scrubbed). */
  body?: unknown;
  /** Extra facts (e.g. authorization present on a download). */
  note?: Record<string, unknown>;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /\b\d{8,15}\b/g;

/** Scrubbed copy for disk / CI artifacts: e-mail addresses and phone numbers pseudonymised, bodies dropped. */
function scrub(e: LedgerEntry): Record<string, unknown> {
  const keys: Record<string, string> = {};
  for (const [k, v] of Object.entries(e.keys))
    keys[k] = v.replace(EMAIL_RE, (m) => pseudonym(m)).replace(PHONE_RE, (m) => pseudonym(m));
  const { body: _body, ...rest } = e;
  return { ...rest, keys };
}

export class Ledger {
  readonly entries: LedgerEntry[] = [];
  scenario: string | null = null;
  private seq = 0;
  constructor(private readonly file: string | null) {
    if (file) mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true });
  }

  add(e: Omit<LedgerEntry, 'seq' | 'ts' | 'scenario'>): LedgerEntry {
    const entry: LedgerEntry = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      scenario: this.scenario,
      ...e,
    };
    this.entries.push(entry);
    if (this.file) {
      try {
        appendFileSync(this.file, `${JSON.stringify(scrub(entry))}\n`);
      } catch {
        // disk issues never break a simulator response
      }
    }
    return entry;
  }

  since(seq: number): LedgerEntry[] {
    return this.entries.filter((e) => e.seq > seq);
  }
}
