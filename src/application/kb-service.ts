import { contentTokens } from '../adapters/embeddings/index.js';
import type { Clock, IdGenerator } from '../domain/clock.js';
import { chunkMarkdown, contentHash } from '../domain/kb/document.js';
import {
  detectStructuredIntent,
  findPriceLikeContent,
  findPriceLikeFacts,
  type LintFinding,
} from '../domain/kb/lint.js';
import type { Citation, KbCandidate, KbDocument, KbDocumentInput } from '../domain/kb/model.js';
import { DomainError } from '../domain/errors.js';
import type { PolicyRef } from '../domain/model.js';
import type { EmbeddingProvider } from '../ports/misc.js';
import type { KbStore } from '../ports/repositories.js';

export const STRUCTURED_DATA_NOTICE =
  'Prices, FX rates, quote amounts and expiry, payment/order status, balances and ledger figures are NEVER ' +
  'answered from the knowledge base. Use get_prices / get_quote for figures and get_order_status for status.';

export const NOT_CONFIRMED_GUIDANCE =
  'not confirmed — do not answer from memory; tell the customer you will confirm, offer a human handoff, or call escalate_to_human';

export interface KbServiceOptions {
  minConfidence: number;
  defaultLocale: string;
  /** Policy keys every quote must disclose regardless of product type. */
  globalRequiredPolicyKeys: string[];
}

export type PublishResult =
  | { status: 'unchanged'; docId: string; version: number }
  | { status: 'published'; docId: string; version: number; chunks: number };

export class KbLintError extends DomainError {
  constructor(
    docId: string,
    readonly findings: LintFinding[],
  ) {
    super('kb_lint_failed', `Document ${docId} contains price-like content and was rejected`, {
      findings: findings.map((f) => f.rule),
    });
  }
}

function citationOf(doc: KbDocument, chunkId: string): Citation {
  return {
    doc_id: doc.docId,
    version: doc.version,
    chunk_id: chunkId,
    title: doc.title,
    kind: doc.kind,
    product_type: doc.productType,
    valid_from: doc.validFrom.toISOString(),
    valid_to: doc.validTo ? doc.validTo.toISOString() : null,
    content_hash: doc.contentHash,
  };
}

const stemTok = (t: string) =>
  t.length > 5 && t.endsWith('es') ? t.slice(0, -2) : t.length > 4 && t.endsWith('s') ? t.slice(0, -1) : t;

export class KbService {
  constructor(
    private readonly store: KbStore,
    private readonly embedder: EmbeddingProvider,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly opts: KbServiceOptions,
  ) {}

  /** Lints a document: facts and content must contain no price-like figures. */
  lint(doc: KbDocumentInput): LintFinding[] {
    const factText = Object.entries(doc.facts)
      .map(([k, v]) => `${k.replace(/_/g, ' ')} ${String(v)}`)
      .join('\n');
    return [
      ...findPriceLikeContent(doc.title),
      ...findPriceLikeContent(doc.content),
      ...findPriceLikeContent(factText),
      ...findPriceLikeFacts(doc.facts),
    ];
  }

  /**
   * Publishes a new version if the content hash changed: re-chunks, re-embeds and retires the
   * previous version (valid_to = new valid_from). Idempotent by content hash.
   */
  async publish(
    doc: KbDocumentInput,
    publishedBy: string,
    syncSource: string | null = null,
  ): Promise<PublishResult> {
    const findings = this.lint(doc);
    if (findings.length > 0) throw new KbLintError(doc.docId, findings);

    const hash = contentHash(doc);
    const active = await this.store.getActive(doc.docId);
    // Idempotent by content hash — unless the embedding model changed, which requires re-embedding.
    if (active && active.contentHash === hash && active.embeddingModel === this.embedder.model) {
      return { status: 'unchanged', docId: doc.docId, version: active.version };
    }

    const now = this.clock.now();
    let validFrom = doc.validFrom ?? now;
    // Never start before the version being superseded (it may be scheduled in the future); this
    // keeps valid_to >= valid_from for the retired version.
    if (active && validFrom <= active.validFrom) {
      validFrom = new Date(Math.max(now.getTime(), active.validFrom.getTime()));
    }
    const version = (await this.store.maxVersion(doc.docId)) + 1;
    const record: KbDocument = {
      ...doc,
      id: this.ids.next('kbd'),
      version,
      status: 'active',
      validFrom,
      validTo: null,
      publishedBy,
      contentHash: hash,
      embeddingModel: this.embedder.model,
      syncSource,
      createdAt: now,
    };
    const texts = chunkMarkdown(doc.title, doc.content);
    const vectors = await this.embedder.embed(texts);
    const chunks = texts.map((text, i) => ({
      id: this.ids.next('kbc'),
      documentId: record.id,
      chunkIndex: i,
      text,
      embedding: vectors[i] ?? [],
      embeddingModel: this.embedder.model,
    }));
    await this.store.publish(record, chunks);
    return { status: 'published', docId: doc.docId, version, chunks: chunks.length };
  }

  /** Retires active documents of `syncSource` whose doc_id is no longer present in the corpus. */
  async retireMissing(syncSource: string, presentDocIds: Set<string>): Promise<string[]> {
    const retired: string[] = [];
    for (const d of await this.store.listActive({ syncSource })) {
      if (!presentDocIds.has(d.docId)) {
        await this.store.retire(d.docId, this.clock.now());
        retired.push(d.docId);
      }
    }
    return retired;
  }

  async search(q: {
    query: string;
    productType?: string | null;
    asOf?: Date | null;
    locale?: string | null;
    limit?: number;
  }) {
    const asOf = q.asOf ?? this.clock.now();
    const limit = Math.min(q.limit ?? 4, 8);
    const useTools = detectStructuredIntent(q.query);
    const [qVec] = await this.embedder.embed([q.query]);
    const filter = { asOf, productType: q.productType ?? null, locale: q.locale ?? this.opts.defaultLocale };
    let candidates = await this.store.search(qVec ?? [], q.query, filter, 20);
    if (candidates.length === 0 && filter.locale) {
      candidates = await this.store.search(qVec ?? [], q.query, { ...filter, locale: null }, 20);
    }

    const qTokens = [...new Set(contentTokens(q.query).map(stemTok))];
    // Final order = RRF fusion (vector + full-text); confidence only gates what may be returned.
    const ranked = this.fuse(candidates).map((c) => {
      const chunkTokens = new Set(contentTokens(c.chunk.text).map(stemTok));
      const coverage =
        qTokens.length === 0 ? 0 : qTokens.filter((t) => chunkTokens.has(t)).length / qTokens.length;
      const confidence = finiteOr0(
        Math.max(0, Math.min(1, 0.6 * Math.max(0, c.vectorScore) + 0.4 * coverage)),
      );
      return { c, confidence };
    });
    const top = ranked.reduce((m, r) => Math.max(m, r.confidence), 0);
    const base = {
      as_of: asOf.toISOString(),
      structured_data_notice: STRUCTURED_DATA_NOTICE,
      use_tools_for: useTools,
    };
    // Written so that NaN (e.g. zero-norm query vectors) can never pass: fail closed.
    if (ranked.length === 0 || !(top >= this.opts.minConfidence)) {
      return {
        ...base,
        confirmed: false as const,
        confidence: round(top),
        results: [],
        guidance: NOT_CONFIRMED_GUIDANCE,
      };
    }
    const results = ranked
      .filter((r) => r.confidence >= this.opts.minConfidence)
      .slice(0, limit)
      .map((r) => ({
        text: r.c.chunk.text,
        score: round(r.confidence),
        citation: citationOf(r.c.document, r.c.chunk.id),
      }));
    return {
      ...base,
      confirmed: true as const,
      confidence: round(top),
      results,
      guidance:
        'Answer only from these fragments and cite doc_id + version. If they do not cover the question, escalate.',
    };
  }

  /** Reciprocal-rank fusion of vector and full-text rankings (k=60). */
  private fuse(raw: KbCandidate[]): KbCandidate[] {
    // Adapters may yield non-finite scores (pgvector cosine with a zero vector is NaN): clamp to 0.
    const candidates = raw.map((c) => ({
      ...c,
      vectorScore: finiteOr0(c.vectorScore),
      textRank: finiteOr0(c.textRank),
    }));
    const byVec = [...candidates].sort((a, b) => b.vectorScore - a.vectorScore);
    const byText = [...candidates].sort((a, b) => b.textRank - a.textRank);
    const score = new Map<string, number>();
    byVec.forEach((c, i) => score.set(c.chunk.id, (score.get(c.chunk.id) ?? 0) + 1 / (60 + i)));
    byText.forEach((c, i) => {
      if (c.textRank > 0) score.set(c.chunk.id, (score.get(c.chunk.id) ?? 0) + 1 / (60 + i));
    });
    return [...candidates].sort((a, b) => (score.get(b.chunk.id) ?? 0) - (score.get(a.chunk.id) ?? 0));
  }

  /** Finds the policy document in force at `asOf`; product-specific first, then global. */
  async findPolicy(
    policyKey: string,
    productType: string | null,
    asOf: Date,
    locale: string | null,
  ): Promise<KbDocument | null> {
    const loc = locale ?? this.opts.defaultLocale;
    const docs = await this.store.findValid({ policyKey, kind: 'policy', asOf, productType, locale: null });
    const score = (d: KbDocument) =>
      (d.productType === productType && productType ? 2 : 0) + (d.locale === loc ? 1 : 0);
    return docs.sort((a, b) => score(b) - score(a))[0] ?? null;
  }

  async getPolicy(q: {
    policyKey: string;
    productType?: string | null;
    asOf?: Date | null;
    locale?: string | null;
  }) {
    const asOf = q.asOf ?? this.clock.now();
    const doc = await this.findPolicy(q.policyKey, q.productType ?? null, asOf, q.locale ?? null);
    const base = { as_of: asOf.toISOString(), structured_data_notice: STRUCTURED_DATA_NOTICE };
    if (!doc) return { ...base, confirmed: false as const, confidence: 0, guidance: NOT_CONFIRMED_GUIDANCE };
    return {
      ...base,
      confirmed: true as const,
      confidence: 1,
      policy: { key: q.policyKey, title: doc.title, text: doc.content, facts: doc.facts },
      citation: citationOf(doc, `${doc.id}#document`),
    };
  }

  /**
   * Policy references a quote must disclose. Fails closed if any required policy is missing: no
   * quote can be produced without the conditions the customer has to accept.
   */
  async requiredPolicyRefs(
    productKeys: readonly string[],
    productType: string,
    locale: string | null,
  ): Promise<PolicyRef[]> {
    const keys = [...new Set([...this.opts.globalRequiredPolicyKeys, ...productKeys])];
    const refs: PolicyRef[] = [];
    for (const key of keys) {
      const doc = await this.findPolicy(key, productType, this.clock.now(), locale);
      if (!doc)
        throw new DomainError('policy_not_available', `Required policy not published: ${key}`, {
          policyKey: key,
        });
      refs.push({ docId: doc.docId, version: doc.version, contentHash: doc.contentHash });
    }
    return refs;
  }
}

const round = (n: number) => Math.round(n * 1000) / 1000;
export const finiteOr0 = (n: number) => (Number.isFinite(n) ? n : 0);
