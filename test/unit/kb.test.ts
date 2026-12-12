import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KbLintError } from '../../src/application/kb-service.js';
import { syncKbDirectory } from '../../src/application/kb-sync.js';
import { chunkMarkdown, contentHash, parseKbMarkdown } from '../../src/domain/kb/document.js';
import { findPriceLikeContent } from '../../src/domain/kb/lint.js';
import type { KbDocumentInput } from '../../src/domain/kb/model.js';
import { createHarness } from '../helpers/harness.js';

const doc = (o: Partial<KbDocumentInput> = {}): KbDocumentInput => ({
  docId: 'policy.test-warranty.es',
  kind: 'policy',
  title: 'Garantía de prueba',
  locale: 'es',
  productType: null,
  policyKey: 'test-warranty',
  sourceRef: 'test fixture v1',
  validFrom: null,
  facts: { warranty_days_documented: true },
  content:
    'La garantía cubre defectos de activación durante el periodo indicado en el contrato. Versión uno.',
  ...o,
});

describe('KB ingestion linter (hard rule: no prices in the KB)', () => {
  it.each([
    'El plan cuesta Bs 120 al mes',
    'Precio: 99.90 por usuario',
    'Each seat is $8 per month',
    'Tipo de cambio 6.96 aplicado',
    'Se aplica un recargo de 3% por FX',
    'Total 150 bolivianos',
    'USD 10 per licence',
    'Su saldo actual es 500',
    'comisión de 1.5 % por cobro',
    // Keyword + number stays a price unless the number is a duration (regressions of the duration exemption).
    'El plan vale 139',
    'el precio es 50',
    'cuesta Bs 100',
    'vale Bs. 20',
    'vale 24 bolivianos',
    'El precio por 12 meses: 139',
    'El plan vale 100. Horas de soporte incluidas',
    'cuesta 30 hasta el lunes',
    'tarifa 1.500 al año',
  ])('flags price-like content: %s', (text) => {
    expect(findPriceLikeContent(text).length).toBeGreaterThan(0);
  });

  it.each([
    'La cotización vence 24 horas después de emitida.',
    'Los planes se contratan por 1 o 12 meses.',
    'El titular debe ser mayor de edad.',
    'Pregunta 3: ¿cómo pago? Con un QR desde tu banco.',
    // A keyword followed by a duration is not a price (WhatsApp handoff copy held as free_text_contains_amounts).
    'El enlace es personal, vale 24 horas y se usa una vez.',
    'El enlace vale 24h.',
    'La cotización vale 2 días.',
    'El precio se mantiene 7 días.',
    'El código vale 10 minutos.',
    'The link is valid and costs nothing; the price holds 30 days.',
  ])('does not flag normal policy text: %s', (text) => {
    expect(findPriceLikeContent(text)).toEqual([]);
  });

  it('publishing a document with prices is rejected (content, title or facts)', async () => {
    const h = await createHarness({ seedKb: false });
    await expect(
      h.services.kb.publish(
        doc({ content: 'Nuevo precio del plan: Bs 100 por usuario y por mes, vigente.' }),
        't',
      ),
    ).rejects.toBeInstanceOf(KbLintError);
    await expect(
      h.services.kb.publish(doc({ facts: { fx_rate: '6.96 tipo de cambio' } }), 't'),
    ).rejects.toBeInstanceOf(KbLintError);
  });
});

describe('KB versioning and retrieval', () => {
  it('publishes v1, is idempotent by content hash, and v2 retires v1 (valid_to set)', async () => {
    const h = await createHarness({ seedKb: false });
    expect(await h.services.kb.publish(doc(), 't')).toMatchObject({ status: 'published', version: 1 });
    expect(await h.services.kb.publish(doc(), 't')).toMatchObject({ status: 'unchanged', version: 1 });
    h.clock.advanceHours(1);
    expect(
      await h.services.kb.publish(
        doc({ content: 'La garantía cubre defectos de activación. Versión dos con texto distinto.' }),
        't',
      ),
    ).toMatchObject({
      status: 'published',
      version: 2,
    });
    const versions = await h.repos.kb.findValid({
      docId: 'policy.test-warranty.es',
      asOf: h.clock.now(),
      productType: null,
      locale: null,
    });
    expect(versions.map((v) => v.version)).toEqual([2]);
    const all = h.memory?.kb.docs.all().filter((d) => d.docId === 'policy.test-warranty.es') ?? [];
    expect(all.find((d) => d.version === 1)).toMatchObject({
      status: 'retired',
      validTo: all.find((d) => d.version === 2)?.validFrom,
    });
  });

  it('get_policy returns only the current version; as_of returns the version in force at that time', async () => {
    const h = await createHarness({ seedKb: false });
    await h.services.kb.publish(doc(), 't');
    const purchaseTime = h.clock.now();
    h.clock.advanceHours(2);
    await h.services.kb.publish(
      doc({ content: 'La garantía cubre defectos de activación. Texto actualizado versión dos.' }),
      't',
    );
    h.clock.advanceMs(1);
    const now = await h.services.kb.getPolicy({ policyKey: 'test-warranty' });
    expect(now.confirmed && now.citation.version).toBe(2);
    const past = await h.services.kb.getPolicy({ policyKey: 'test-warranty', asOf: purchaseTime });
    expect(past.confirmed && past.citation.version).toBe(1);
    expect(past.confirmed && past.citation.valid_to).not.toBeNull();
  });

  it('search returns only currently valid versions; as_of returns past ones', async () => {
    const h = await createHarness({ seedKb: false });
    await h.services.kb.publish(
      doc({
        content: 'Garantía de activación: cubre errores de configuración inicial. Primera redacción antigua.',
      }),
      't',
    );
    const t1 = h.clock.now();
    h.clock.advanceHours(1);
    await h.services.kb.publish(
      doc({
        content: 'Garantía de activación: cubre errores de configuración inicial. Redacción nueva vigente.',
      }),
      't',
    );
    h.clock.advanceMs(1);
    const cur = await h.services.kb.search({ query: 'garantía de activación configuración' });
    expect(cur.confirmed).toBe(true);
    expect(cur.results.every((r) => r.citation.version === 2)).toBe(true);
    const old = await h.services.kb.search({ query: 'garantía de activación configuración', asOf: t1 });
    expect(old.results.every((r) => r.citation.version === 1)).toBe(true);
  });

  it('answers with citations (doc_id, version, chunk_id, validity, hash) and confidence', async () => {
    const h = await createHarness();
    const r = await h.call('attention', 'search_knowledge', { query: '¿Cuál es la política de reembolso?' });
    expect(r.ok).toBe(true);
    expect(r.data.confirmed).toBe(true);
    const top = r.data.results.find(
      (x: { citation: { doc_id: string } }) => x.citation.doc_id === 'policy.refunds.es',
    );
    expect(top.citation).toMatchObject({ doc_id: 'policy.refunds.es', version: 1, kind: 'policy' });
    expect(top.citation.chunk_id).toBeTruthy();
    expect(top.citation.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(top.citation.valid_from).toBeTruthy();
    expect(r.data.confidence).toBeGreaterThanOrEqual(0.3);
  });

  it('honours the requested locale', async () => {
    const h = await createHarness();
    const r = await h.call('attention', 'search_knowledge', {
      query: 'refund policy after payment',
      locale: 'en',
    });
    expect(r.data.confirmed).toBe(true);
    expect(r.data.results[0].citation.doc_id).toBe('policy.refunds.en');
  });

  it('low confidence → confirmed=false with handoff guidance and no fragments', async () => {
    const h = await createHarness();
    const r = await h.call('attention', 'search_knowledge', {
      query: 'zebra quantum spaceship weather forecast tomorrow',
    });
    expect(r.data.confirmed).toBe(false);
    expect(r.data.results).toEqual([]);
    expect(r.data.guidance).toMatch(/not confirmed/);
  });

  it('price/status questions point agents to the tools instead of the KB', async () => {
    const h = await createHarness();
    const r = await h.call('attention', 'search_knowledge', { query: '¿Cuánto cuesta el plan starter?' });
    expect(r.data.use_tools_for).toContain('get_prices');
    expect(r.data.structured_data_notice).toMatch(/NEVER/);
    const s = await h.call('attention', 'search_knowledge', { query: '¿Ya está pagado mi pedido?' });
    expect(s.data.use_tools_for).toContain('get_order_status');
  });

  it('product-specific documents apply to their product type; global ones to all', async () => {
    const h = await createHarness();
    const ws = await h.services.kb.getPolicy({ policyKey: 'workspace-terms', productType: 'workspace' });
    expect(ws.confirmed).toBe(true);
    const r = await h.services.kb.search({
      query: 'titular mayor de edad tarjeta',
      productType: 'workspace',
    });
    expect(r.results.some((x) => x.citation.product_type === 'virtual-card')).toBe(false);
  });

  it('kb sync is idempotent and retires documents removed from the corpus', async () => {
    const h = await createHarness({ seedKb: false });
    const dir = await mkdtemp(join(tmpdir(), 'kb-'));
    try {
      const md = (id: string, body: string) =>
        `---\ndoc_id: ${id}\nkind: faq\ntitle: FAQ ${id}\nlocale: es\nsource: test\n---\n${body}\n`;
      await writeFile(join(dir, 'a.md'), md('faq.a', 'Respuesta A sobre horarios de atención del equipo.'));
      await writeFile(join(dir, 'b.md'), md('faq.b', 'Respuesta B sobre canales de contacto disponibles.'));
      const r1 = await syncKbDirectory(h.services.kb, dir, { source: 's1', publishedBy: 't' });
      expect(r1.published).toHaveLength(2);
      const r2 = await syncKbDirectory(h.services.kb, dir, { source: 's1', publishedBy: 't' });
      expect(r2.unchanged.sort()).toEqual(['faq.a', 'faq.b']);
      await rm(join(dir, 'b.md'));
      const r3 = await syncKbDirectory(h.services.kb, dir, { source: 's1', publishedBy: 't' });
      expect(r3.retired).toEqual(['faq.b']);
      // A rejected document blocks retirement (a broken corpus must not silently remove policies).
      await writeFile(join(dir, 'c.md'), md('faq.c', 'El servicio cuesta Bs 50 por mes para cada usuario.'));
      await rm(join(dir, 'a.md'));
      const r4 = await syncKbDirectory(h.services.kb, dir, { source: 's1', publishedBy: 't' });
      expect(r4.rejected).toHaveLength(1);
      expect(r4.retired).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a change of embedding model re-embeds unchanged content as a new version', async () => {
    const h = await createHarness({ seedKb: false });
    await h.services.kb.publish(doc(), 't');
    const { HashingEmbedder } = await import('../../src/adapters/embeddings/index.js');
    const { KbService } = await import('../../src/application/kb-service.js');
    const { SequentialIds } = await import('../../src/domain/clock.js');
    class OtherModel extends HashingEmbedder {
      override readonly model = 'other-model-v2';
    }
    const kb2 = new KbService(h.repos.kb, new OtherModel(), h.clock, new SequentialIds(), {
      minConfidence: 0.3,
      defaultLocale: 'es',
      globalRequiredPolicyKeys: [],
    });
    h.clock.advanceMs(10);
    expect(await kb2.publish(doc(), 't')).toMatchObject({ status: 'published', version: 2 });
    expect(await kb2.publish(doc(), 't')).toMatchObject({ status: 'unchanged', version: 2 });
    expect((await h.repos.kb.getActive('policy.test-warranty.es'))?.embeddingModel).toBe('other-model-v2');
  });

  it('parses front-matter strictly and chunks with headings', () => {
    expect(() => parseKbMarkdown('no front matter')).toThrow();
    expect(() => parseKbMarkdown('---\ndoc_id: x\n---\nbody')).toThrow();
    const chunks = chunkMarkdown('T', '## A\n\nuno\n\n## B\n\ndos');
    expect(chunks).toEqual(['T — A\n\nuno', 'T — B\n\ndos']);
    expect(contentHash(doc())).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash(doc())).not.toBe(contentHash(doc({ title: 'otro' })));
  });
});
