import type { DocumentStorage, StoredContentType } from '../../ports/accounts.js';
import { checkStorable, FISCAL_DOCUMENT_REF_RE, newDocumentRef } from '../storage/index.js';
import type { Queryable } from './db.js';

/**
 * Fiscal documents (invoice PDFs) as `bytea` in the platform database (`fiscal_documents`, migration
 * 007): no external object storage needed. Rows are immutable (UPDATE/DELETE rejected by a trigger) and
 * carry their sha256; the reference is opaque (`fdoc_<uuid>`), never a URL.
 */
export class PgFiscalDocumentStorage implements DocumentStorage {
  readonly configured = true;
  constructor(
    private readonly db: Queryable,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async get(ref: string) {
    if (!FISCAL_DOCUMENT_REF_RE.test(ref)) return null;
    const r = await this.db.query<{ content_type: string; body: Buffer }>(
      'SELECT content_type, body FROM fiscal_documents WHERE ref = $1',
      [ref],
    );
    const row = r.rows[0];
    return row ? { contentType: row.content_type, body: Buffer.from(row.body) } : null;
  }

  async put(doc: {
    contentType: StoredContentType;
    body: Buffer;
    contentCheck?: string | null;
    isTest?: boolean;
  }) {
    const sha256 = checkStorable(doc.body);
    const ref = newDocumentRef();
    await this.db.query(
      `INSERT INTO fiscal_documents (ref, content_type, size_bytes, sha256, body, content_check, is_test, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        ref,
        doc.contentType,
        doc.body.length,
        sha256,
        doc.body,
        doc.contentCheck ?? null,
        doc.isTest ?? false,
        this.now(),
      ],
    );
    return { ref, sha256 };
  }
}
