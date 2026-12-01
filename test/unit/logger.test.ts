import { describe, expect, it } from 'vitest';
import { createLogger, REDACTED, redact, redactString } from '../../src/observability/logger.js';

describe('log redaction', () => {
  it('redacts emails, phones, bearer tokens, JWTs and API keys inside strings', () => {
    const s = redactString(
      'user ana.perez@example.com phone +591 700-00001 auth Bearer abc.def-ghi key pbk_test_ABCDEFGHIJKLMNOP jwt eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl',
    );
    expect(s).not.toMatch(/ana\.perez|700-00001|abc\.def|pbk_test_ABC|eyJzdWIi/);
    expect(s).toContain('[REDACTED_EMAIL]');
    expect(s).toContain('[REDACTED_PHONE]');
    expect(s).toContain(`Bearer ${REDACTED}`);
    expect(s).toContain('[REDACTED_KEY]');
    expect(s).toContain('[REDACTED_JWT]');
  });

  it('removes values of sensitive keys entirely (names, handles, secrets, bodies)', () => {
    const out = redact({
      displayName: 'Ana',
      contactHandle: '+59170000001',
      apiKey: 'x',
      authorization: 'y',
      webhookSecret: 'z',
      body: 'free text',
      nested: { email: 'a@b.co', cardHolderName: 'ANA P' },
      orderId: 'ord_1',
      tool: 'create_quote',
    }) as Record<string, unknown>;
    expect(out).toMatchObject({
      displayName: REDACTED,
      contactHandle: REDACTED,
      apiKey: REDACTED,
      authorization: REDACTED,
      webhookSecret: REDACTED,
      body: REDACTED,
      nested: { email: REDACTED, cardHolderName: REDACTED },
      orderId: 'ord_1',
      tool: 'create_quote',
    });
  });

  it('does not redact ordinary ids, amounts or dates', () => {
    expect(redactString('order ord_000123 amount 1593 at 2026-03-10T12:00:00.000Z')).toBe(
      'order ord_000123 amount 1593 at 2026-03-10T12:00:00.000Z',
    );
  });

  it('logger output never contains PII even if callers pass it', () => {
    const lines: string[] = [];
    const log = createLogger({ sink: (l) => lines.push(l) });
    log.info('contact from ana@example.com', {
      phone: '+59170000001',
      err: new Error('failed for ana@example.com'),
      handle: 'x',
    });
    const all = lines.join('\n');
    expect(all).not.toContain('ana@example.com');
    expect(all).not.toContain('59170000001');
    expect(JSON.parse(lines[0] ?? '{}').level).toBe('info');
  });
});
