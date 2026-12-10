import { createHash, randomUUID } from 'node:crypto';
import {
  type DocumentStorage,
  MAX_STORED_DOCUMENT_BYTES,
  type StoredContentType,
} from '../../ports/accounts.js';

/**
 * Document storage for fiscal documents (the invoice PDFs received from the invoicing provider). Adapters: "not configured" (every document is
 * unavailable and nothing can be stored), memory (tests/dev) and Postgres `fiscal_documents`
 * (src/adapters/postgres/fiscal-documents.ts), which works without any external object storage.
 */
export class NotConfiguredDocumentStorage implements DocumentStorage {
  readonly configured = false;
  async get(): Promise<null> {
    return null;
  }
  async put(): Promise<never> {
    throw new Error('document storage is not configured');
  }
}

/** Opaque reference of a stored fiscal document (matches the `invoices.pdf_ref` CHECK). */
export const newDocumentRef = () => `fdoc_${randomUUID()}`;
export const FISCAL_DOCUMENT_REF_RE = /^fdoc_[A-Za-z0-9-]{1,80}$/;

export function checkStorable(body: Buffer): string {
  if (body.length < 1 || body.length > MAX_STORED_DOCUMENT_BYTES)
    throw new Error('document size out of range');
  return createHash('sha256').update(body).digest('hex');
}

/** Test double / development storage (same contract as the Postgres adapter). */
export class MemoryDocumentStorage implements DocumentStorage {
  readonly configured = true;
  readonly docs = new Map<
    string,
    { contentType: string; body: Buffer; contentCheck: string | null; isTest: boolean }
  >();
  async get(ref: string) {
    const d = this.docs.get(ref);
    return d ? { contentType: d.contentType, body: Buffer.from(d.body) } : null;
  }
  async put(doc: {
    contentType: StoredContentType;
    body: Buffer;
    contentCheck?: string | null;
    isTest?: boolean;
  }) {
    const sha256 = checkStorable(doc.body);
    const ref = newDocumentRef();
    this.docs.set(ref, {
      contentType: doc.contentType,
      body: Buffer.from(doc.body),
      contentCheck: doc.contentCheck ?? null,
      isTest: doc.isTest ?? false,
    });
    return { ref, sha256 };
  }
}
