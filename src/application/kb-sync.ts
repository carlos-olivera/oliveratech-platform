import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseKbMarkdown } from '../domain/kb/document.js';
import { isDomainError } from '../domain/errors.js';
import type { KbDocumentInput } from '../domain/kb/model.js';
import { KbLintError, type KbService } from './kb-service.js';

async function listMarkdown(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listMarkdown(p)));
    else if (
      e.isFile() &&
      e.name.endsWith('.md') &&
      !e.name.startsWith('_') &&
      e.name.toLowerCase() !== 'readme.md'
    )
      out.push(p);
  }
  return out.sort();
}

export async function loadKbDirectory(
  dir: string,
): Promise<{ docs: KbDocumentInput[]; errors: Array<{ file: string; error: string }> }> {
  const docs: KbDocumentInput[] = [];
  const errors: Array<{ file: string; error: string }> = [];
  const seen = new Set<string>();
  for (const file of await listMarkdown(dir)) {
    const rel = relative(dir, file);
    try {
      const doc = parseKbMarkdown(await readFile(file, 'utf8'), rel);
      if (seen.has(doc.docId)) throw new Error(`duplicate doc_id ${doc.docId}`);
      seen.add(doc.docId);
      docs.push(doc);
    } catch (e) {
      errors.push({ file: rel, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { docs, errors };
}

export interface SyncReport {
  published: Array<{ docId: string; version: number }>;
  unchanged: string[];
  retired: string[];
  rejected: Array<{ file?: string; docId?: string; error: string; findings?: string[] }>;
}

/**
 * Idempotent corpus sync: publishes new/changed documents (by content hash), retires documents of
 * this sync source that disappeared from the directory. If any file is invalid or rejected by the
 * price linter, nothing is retired (a broken corpus must not silently remove policies).
 */
export async function syncKbDirectory(
  kb: KbService,
  dir: string,
  opts: { source: string; publishedBy: string; dryRun?: boolean },
): Promise<SyncReport> {
  const report: SyncReport = { published: [], unchanged: [], retired: [], rejected: [] };
  const { docs, errors } = await loadKbDirectory(dir);
  report.rejected.push(...errors);
  for (const doc of docs) {
    const findings = kb.lint(doc);
    if (findings.length > 0) {
      report.rejected.push({
        docId: doc.docId,
        error: 'price-like content',
        findings: findings.map((f) => `${f.rule}: ${f.excerpt}`),
      });
      continue;
    }
    if (opts.dryRun) continue;
    try {
      const r = await kb.publish(doc, opts.publishedBy, opts.source);
      if (r.status === 'published') report.published.push({ docId: r.docId, version: r.version });
      else report.unchanged.push(r.docId);
    } catch (e) {
      if (e instanceof KbLintError || isDomainError(e))
        report.rejected.push({ docId: doc.docId, error: e.message });
      else throw e;
    }
  }
  if (report.rejected.length === 0 && !opts.dryRun) {
    report.retired = await kb.retireMissing(opts.source, new Set(docs.map((d) => d.docId)));
  }
  return report;
}
