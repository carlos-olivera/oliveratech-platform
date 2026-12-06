import type { DocumentStorage } from '../../ports/accounts.js';

/**
 * Document storage for invoice PDFs. No storage backend exists yet: the default adapter is "not
 * configured" (every document is unavailable and the portal says so). A real adapter (object storage
 * with server-side credentials) only has to implement `get(ref)`.
 */
export class NotConfiguredDocumentStorage implements DocumentStorage {
  readonly configured = false;
  async get(): Promise<null> {
    return null;
  }
}

/** Test double. */
export class MemoryDocumentStorage implements DocumentStorage {
  readonly configured = true;
  readonly docs = new Map<string, { contentType: string; body: Buffer }>();
  async get(ref: string) {
    return this.docs.get(ref) ?? null;
  }
}
