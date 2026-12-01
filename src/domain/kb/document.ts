import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { DomainError } from '../errors.js';
import { KB_KINDS, type KbDocumentInput } from './model.js';

const frontMatterSchema = z
  .object({
    doc_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,120}$/),
    kind: z.enum(KB_KINDS),
    title: z.string().min(3).max(200),
    locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
    product_type: z.string().min(1).max(60).nullable().default(null),
    policy_key: z
      .string()
      .regex(/^[a-z0-9-]{2,80}$/)
      .nullable()
      .default(null),
    source: z.string().min(1).max(300),
    valid_from: z.union([z.string(), z.date()]).nullable().default(null),
    facts: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{1,60}$/),
        z.union([z.string().max(200), z.number(), z.boolean()]),
      )
      .default({}),
  })
  .strict();

/** Parses a markdown file with YAML front-matter into a KB document input. */
export function parseKbMarkdown(raw: string, origin = 'document'): KbDocumentInput {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) throw new DomainError('invalid_input', `${origin}: missing YAML front-matter`);
  let fm: unknown;
  try {
    fm = parseYaml(m[1] ?? '');
  } catch {
    throw new DomainError('invalid_input', `${origin}: invalid YAML front-matter`);
  }
  const parsed = frontMatterSchema.safeParse(fm);
  if (!parsed.success) {
    throw new DomainError(
      'invalid_input',
      `${origin}: invalid front-matter: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const f = parsed.data;
  if (f.policy_key && f.kind !== 'policy') {
    throw new DomainError('invalid_input', `${origin}: policy_key is only allowed for kind=policy`);
  }
  let validFrom: Date | null = null;
  if (f.valid_from) {
    validFrom = new Date(f.valid_from);
    if (Number.isNaN(validFrom.getTime()))
      throw new DomainError('invalid_input', `${origin}: invalid valid_from`);
  }
  const content = (m[2] ?? '').trim();
  if (content.length < 20) throw new DomainError('invalid_input', `${origin}: content too short`);
  return {
    docId: f.doc_id,
    kind: f.kind,
    title: f.title,
    locale: f.locale,
    productType: f.product_type,
    policyKey: f.policy_key,
    sourceRef: f.source,
    validFrom,
    facts: f.facts,
    content,
  };
}

/** sha256 over the normalized content and every metadata field that changes meaning. */
export function contentHash(doc: KbDocumentInput): string {
  const canonical = JSON.stringify({
    docId: doc.docId,
    kind: doc.kind,
    title: doc.title,
    locale: doc.locale,
    productType: doc.productType,
    policyKey: doc.policyKey,
    sourceRef: doc.sourceRef,
    facts: Object.fromEntries(Object.entries(doc.facts).sort(([a], [b]) => a.localeCompare(b))),
    content: doc.content.replace(/\r\n/g, '\n').trim(),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Splits markdown into chunks on headings/paragraphs, targeting ~`maxChars` per chunk. Each chunk
 * is prefixed with the document title and nearest heading so it is self-describing for retrieval.
 */
export function chunkMarkdown(title: string, content: string, maxChars = 900): string[] {
  const blocks = content
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let heading = '';
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(`${title}${heading ? ` — ${heading}` : ''}\n\n${current.trim()}`);
    current = '';
  };
  for (const block of blocks) {
    const h = /^#{1,6}\s+(.+)$/.exec(block.split('\n')[0] ?? '');
    if (h) {
      flush();
      heading = (h[1] ?? '').trim();
      const rest = block.split('\n').slice(1).join('\n').trim();
      if (rest) current = rest;
      continue;
    }
    if (current.length + block.length + 2 > maxChars) flush();
    if (block.length > maxChars) {
      for (let i = 0; i < block.length; i += maxChars) {
        current = block.slice(i, i + maxChars);
        flush();
      }
      continue;
    }
    current = current ? `${current}\n\n${block}` : block;
  }
  flush();
  return chunks;
}
