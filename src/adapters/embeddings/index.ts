import { z } from 'zod';
import type { EmbeddingProvider } from '../../ports/misc.js';

/** Lowercase, strip accents, split into word tokens. Shared by the embedder and keyword scoring. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

const STOPWORDS = new Set(
  (
    'the a an of to in on for and or is are be with by at as it this that what how do does can i you my your we our ' +
    'el la los las un una unos unas de del al y o u en con por para que como es son se su sus mi mis tu tus lo le les ' +
    'me te nos hay cual cuales cuando donde quien puedo puede tengo tiene si no'
  ).split(' '),
);

export function contentTokens(text: string): string[] {
  return tokenize(text).filter((t) => !STOPWORDS.has(t));
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Light stemming so "reembolsos"/"reembolso" and "refunds"/"refund" collide. */
function stem(t: string): string {
  if (t.length > 5 && t.endsWith('es')) return t.slice(0, -2);
  if (t.length > 4 && t.endsWith('s')) return t.slice(0, -1);
  return t;
}

/**
 * Deterministic feature-hashing embedder (unigrams + bigrams + char trigrams). No network, no
 * model download — used in tests and offline dev. Retrieval quality is lexical, not semantic.
 */
export class HashingEmbedder implements EmbeddingProvider {
  readonly model: string = 'local-hashing-v1';
  constructor(readonly dimensions = 256) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    const toks = contentTokens(text).map(stem);
    const add = (feature: string, weight: number) => {
      const h = fnv1a(feature);
      const idx = h % this.dimensions;
      v[idx] = (v[idx] ?? 0) + ((h >>> 31) & 1 ? -weight : weight);
    };
    toks.forEach((t, i) => {
      add(`u:${t}`, 1);
      const next = toks[i + 1];
      if (next) add(`b:${t}_${next}`, 0.5);
      for (let j = 0; j + 3 <= t.length; j++) add(`c:${t.slice(j, j + 3)}`, 0.15);
    });
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return norm === 0 ? v : v.map((x) => x / norm);
  }
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

const openAiResponse = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
});

/**
 * OpenAI-compatible `/embeddings` adapter (works with any server implementing that API). Configured
 * by EMBEDDINGS_BASE_URL / EMBEDDINGS_API_KEY / EMBEDDINGS_MODEL. Requests `dimensions` so vectors
 * match the pgvector column size.
 */
export class OpenAICompatibleEmbedder implements EmbeddingProvider {
  constructor(
    private readonly opts: {
      baseUrl: string;
      apiKey: string;
      model: string;
      dimensions: number;
      fetchImpl?: typeof fetch;
      timeoutMs?: number;
    },
  ) {}

  get model(): string {
    return this.opts.model;
  }
  get dimensions(): number {
    return this.opts.dimensions;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const f = this.opts.fetchImpl ?? fetch;
    const res = await f(`${this.opts.baseUrl.replace(/\/$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({ model: this.opts.model, input: texts, dimensions: this.opts.dimensions }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
    });
    if (!res.ok) throw new Error(`Embeddings request failed with HTTP ${res.status}`);
    const parsed = openAiResponse.parse(await res.json());
    const out = parsed.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (out.length !== texts.length || out.some((e) => e.length !== this.opts.dimensions)) {
      throw new Error('Embeddings response has unexpected shape or dimensions');
    }
    return out;
  }
}
