/**
 * Scenario model of the T2 runner. A scenario is a list of checkpoints:
 *  - `t.check(name, ok)`          expected to hold on main → pass / fail;
 *  - `t.knownBug(name, ok, why)`  encodes the EXPECTED behaviour of a known bug or a pending owner decision;
 *                                 it is expected to fail on main → xfail; if it holds → xpass (WARN).
 * The scenario result is the worst checkpoint: fail > xpass > xfail > pass. A thrown error is a fail.
 */
import type { TestCtx } from './context.js';

/**
 * `default`: production values (+ the owner-decided OT_RC_ADMIN_SETUP_ENABLED). `variant`: OT_WA_REQUIRE_CONTACT_EMAIL
 * =false and the existing-tenant detection on (WORKSPACE_EXISTING_TENANT_MX_SUFFIXES), see e2e/run.sh.
 */
export type Phase = 'default' | 'variant';
export type CheckStatus = 'pass' | 'fail' | 'xfail' | 'xpass';

export interface Checkpoint {
  name: string;
  status: CheckStatus;
  reason?: string;
  detail?: unknown;
}

export interface ScenarioDef {
  id: string;
  /** Bug / decision / finding reference (B1…B7, F1…F8, D1, D2, review item, or a flow name). */
  ref: string;
  tier: 'T2';
  title: string;
  /** Expected behaviour, as asserted. */
  expected: string;
  /** Declared status on main: `pass`, or the known bug that makes it an expected failure. */
  knownBug?: string;
  phases?: Phase[];
  timeoutMs?: number;
  run(t: TestCtx): Promise<void>;
}

export interface ScenarioResult {
  id: string;
  ref: string;
  tier: 'T2';
  title: string;
  expected: string;
  declared: string;
  phase: Phase;
  result: CheckStatus;
  reason: string;
  checkpoints: Checkpoint[];
  durationMs: number;
  error?: string;
}

export class Checks {
  readonly list: Checkpoint[] = [];
  check(name: string, ok: boolean, detail?: unknown): boolean {
    this.list.push({ name, status: ok ? 'pass' : 'fail', ...(detail !== undefined ? { detail } : {}) });
    return ok;
  }
  knownBug(name: string, ok: boolean, reason: string, detail?: unknown): boolean {
    this.list.push({
      name,
      status: ok ? 'xpass' : 'xfail',
      reason,
      ...(detail !== undefined ? { detail } : {}),
    });
    return ok;
  }
}

export function resultOf(checks: Checkpoint[], error?: string): { result: CheckStatus; reason: string } {
  if (error) return { result: 'fail', reason: error };
  // A scenario that recorded nothing proved nothing.
  if (checks.length === 0) return { result: 'fail', reason: 'no checkpoint recorded' };
  const failed = checks.filter((c) => c.status === 'fail');
  if (failed.length) return { result: 'fail', reason: `failed: ${failed.map((c) => c.name).join('; ')}` };
  const xpass = checks.filter((c) => c.status === 'xpass');
  if (xpass.length)
    return {
      result: 'xpass',
      reason: `expected-fail checkpoint now holds: ${xpass.map((c) => c.name).join('; ')}`,
    };
  const xfail = checks.filter((c) => c.status === 'xfail');
  if (xfail.length)
    return { result: 'xfail', reason: [...new Set(xfail.map((c) => c.reason ?? ''))].join(' | ') };
  return { result: 'pass', reason: '' };
}

export type { TestCtx };
