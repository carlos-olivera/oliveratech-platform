import { mkdirSync, writeFileSync } from 'node:fs';
import { RunState, TestCtx } from './context.js';
import { type Phase, resultOf, type ScenarioDef, type ScenarioResult } from './framework.js';
import { SCENARIOS } from './scenarios/index.js';

/** T2 runner: runs the scenarios of one phase sequentially and writes /e2e-out/runner/report-<phase>.json. */
async function main() {
  const runId = process.env.E2E_RUN_ID ?? 'local';
  const phase = (process.env.E2E_PHASE ?? 'default') as Phase;
  const only = (process.env.E2E_SCENARIOS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const run = new RunState(runId, phase);
  const selected = SCENARIOS.filter(
    (s: ScenarioDef) =>
      (s.phases ?? ['default']).includes(phase) &&
      (only.length === 0 || only.some((p) => s.id.startsWith(p))),
  );
  const results: ScenarioResult[] = [];
  const startedAt = new Date().toISOString();
  let lane = 0;
  for (const s of selected) {
    const t = new TestCtx(run, s.id, lane++);
    const t0 = Date.now();
    let error: string | undefined;
    try {
      const r = (await t.control('POST', '/control/scenario', { id: `${phase}:${s.id}` })) as { seq: number };
      t.startSeq = r.seq;
      await Promise.race([
        s.run(t),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`timeout after ${s.timeoutMs ?? 120_000} ms`)),
            s.timeoutMs ?? 120_000,
          ).unref(),
        ),
      ]);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    await t.control('DELETE', '/control/faults').catch(() => undefined);
    const { result, reason } = resultOf(t.list, error);
    const r: ScenarioResult = {
      id: s.id,
      ref: s.ref,
      tier: s.tier,
      title: s.title,
      expected: s.expected,
      declared: s.knownBug ? `expected-fail (known bug: ${s.knownBug})` : 'pass',
      phase,
      result,
      reason,
      checkpoints: t.list,
      durationMs: Date.now() - t0,
      ...(error ? { error } : {}),
    };
    results.push(r);
    process.stdout.write(
      `${result.toUpperCase().padEnd(5)} ${phase} ${s.id} (${r.durationMs} ms)${reason ? ` — ${reason}` : ''}\n`,
    );
  }
  await run.close();
  mkdirSync('/e2e-out/runner', { recursive: true });
  writeFileSync(
    `/e2e-out/runner/report-${phase}.json`,
    JSON.stringify(
      { runId, phase, startedAt, finishedAt: new Date().toISOString(), results, mutations: run.mutations },
      null,
      2,
    ),
  );
  process.exit(results.some((r) => r.result === 'fail') ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(2);
});
