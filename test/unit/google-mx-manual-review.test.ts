import { describe, expect, it } from 'vitest';
import {
  GOOGLE_MX_DETECTED_REASON,
  GOOGLE_MX_MANUAL_REVIEW_DETAILS,
  GOOGLE_MX_MANUAL_REVIEW_REASON,
} from '../../src/application/quote-service.js';
import {
  createWorkspacePlugin,
  FakeWholesaler,
  StaticDnsResolver,
} from '../../src/products/workspace/index.js';
import { createHarness, verifyContactEmail } from '../helpers/harness.js';

/**
 * Google MX (owner decision, 14 Dec 2026): a domain whose MX points to Google is not sold automatically, but the DNS
 * cannot tell whether a licence is active or who sells it (e.g. MX smtp.google.com + a google-site-verification TXT
 * and no active licence). The copy claims neither and offers a manual review.
 */
describe('Google MX → manual review, no claim about a licence or a provider', () => {
  const plugin = createWorkspacePlugin({
    dns: new StaticDnsResolver({
      // Shape of a real case: Google MX and a site-verification TXT, no active licence anywhere.
      'old-google-account.test': {
        ns: ['ns1.example.test'],
        mx: ['smtp.google.com.'],
        txt: ['google-site-verification=fixture-not-a-real-token'],
      },
      'plain-mail.test': { ns: ['ns1.example.test'], mx: ['mx.mailhost.test'] },
    }),
    wholesaler: new FakeWholesaler(),
    existingTenantMxSuffixes: ['google.com', 'googlemail.com'],
  });

  it('MX smtp.google.com → not eligible, google_mx_manual_review + google_mx_detected', async () => {
    expect(await plugin.checkEligibility({ domain: 'old-google-account.test' })).toEqual({
      eligible: false,
      reasons: [GOOGLE_MX_MANUAL_REVIEW_REASON, GOOGLE_MX_DETECTED_REASON],
    });
    expect((await plugin.checkEligibility({ domain: 'plain-mail.test' })).eligible).toBe(true);
  });

  it('customer copy: neutral Spanish with tú, no other provider, no active licence, no transfer; a case offered', () => {
    const msg = GOOGLE_MX_MANUAL_REVIEW_DETAILS.customer_message;
    expect(msg).toBe(
      'Tu dominio tiene registros de Google en el DNS; puede ser una cuenta anterior. Una persona del equipo lo ' +
        'revisa contigo antes de activarlo. ¿Quieres que abra un caso para que te contacten?',
    );
    expect(msg).not.toMatch(/proveedor|transfer|licencia|ya tiene|partner|autorizad|oficial/i);
    // Voseo never appears in customer copy.
    expect(msg).not.toMatch(/\b(tenés|podés|querés|escribí|revisá|decime)\b/i);
    const next = GOOGLE_MX_MANUAL_REVIEW_DETAILS.next_step;
    expect(next).toMatch(/Do NOT create a quote/);
    expect(next).toMatch(/Only if the customer accepts/);
    expect(next).toMatch(/open_case/);
  });

  it('check_eligibility and create_quote (MCP) give the same copy; nothing is created or escalated', async () => {
    const h = await createHarness();
    const lead = await h.call('web_attention', 'upsert_lead', { channel: 'web_chat' });
    const elig = await h.call('web_attention', 'check_eligibility', {
      product_type: 'workspace',
      facts: { domain: 'existing-tenant.test' },
    });
    expect(elig.data).toMatchObject({
      eligible: false,
      reasons: ['google_mx_manual_review', 'google_mx_detected'],
      details: GOOGLE_MX_MANUAL_REVIEW_DETAILS,
    });
    await verifyContactEmail(h, lead.data.lead_id, 'cliente.mx@example.com', 'web_attention');
    const q = await h.call('web_attention', 'create_quote', {
      lead_id: lead.data.lead_id,
      product_type: 'workspace',
      sku: 'ws-starter',
      quantity: 1,
      term_months: 12,
      facts: { domain: 'existing-tenant.test' },
    });
    expect(q.ok).toBe(false);
    expect(q.error.code).toBe('google_mx_manual_review');
    expect(q.error.details.customer_message).toBe(GOOGLE_MX_MANUAL_REVIEW_DETAILS.customer_message);
    expect(await h.repos.orders.listForLead(lead.data.lead_id)).toEqual([]);
    expect(await h.repos.boardTasks.listOpen()).toEqual([]);
    // The case is opened only after the customer accepts (existing rule): open_case works for the review.
    const c = await h.call('web_attention', 'open_case', {
      lead_id: lead.data.lead_id,
      category: 'other',
      summary: 'Revisión manual: dominio existing-tenant.test con registros MX de Google.',
    });
    expect(c.ok).toBe(true);
  });
});
