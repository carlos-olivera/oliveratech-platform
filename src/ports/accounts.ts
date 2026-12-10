import type { JWTVerifyGetKey } from 'jose';

/**
 * Ports for customer accounts: transactional e-mail, document storage (invoice PDFs) and Google
 * sign-in. Adapters live in src/adapters/{email,storage,google}; tests use the fakes.
 */

export interface EmailMessage {
  /** One recipient (PII — never logged). */
  to: string;
  subject: string;
  text: string;
  /** Category tag for the provider (e.g. `auth_otp`, `renewal_reminder`); no PII. */
  tag: string;
  /** Sender identity: `auth` (sign-in codes) or `notices` (reminders, invoices). */
  from: 'auth' | 'notices';
  /** Files (the invoice PDF). Contents are never logged. */
  attachments?: Array<{ filename: string; contentType: string; content: Buffer }>;
  /** Exact From header (`Name <address>`); wins over `from`. Invoice requests to the provider only. */
  fromAddress?: string;
  replyTo?: string;
  /** Extra headers (e.g. our own `Message-ID`). Never secrets. */
  headers?: Record<string, string>;
  /** E-mail service idempotency key: the same key is delivered once. */
  idempotencyKey?: string;
}

export type EmailSendResult = { ok: true; providerId: string } | { ok: false; reason: string };

export interface EmailSender {
  readonly configured: boolean;
  send(m: EmailMessage): Promise<EmailSendResult>;
}

/** Content type of stored fiscal documents: the invoice PDF received from the invoicing provider. */
export type StoredContentType = 'application/pdf';

/** Upper bound for one stored fiscal document (bytes). */
export const MAX_STORED_DOCUMENT_BYTES = 5 * 1024 * 1024;

/** Stored documents (invoice PDFs) by opaque reference. Immutable once written. */
export interface DocumentStorage {
  readonly configured: boolean;
  /** Null when the reference does not exist (or storage is not configured). */
  get(ref: string): Promise<{ contentType: string; body: Buffer } | null>;
  /**
   * Stores a document and returns its opaque reference (never a URL) and sha256. Throws when storage is
   * not configured or the body exceeds MAX_STORED_DOCUMENT_BYTES.
   */
  put?(doc: {
    contentType: StoredContentType;
    body: Buffer;
    /** Result of the bounded content check of the PDF (buyer document and issuer NIT found?). */
    contentCheck?: 'verified' | 'not_found' | 'unreadable' | null;
    /** A board smoke-test PDF (never a customer's fiscal document). */
    isTest?: boolean;
  }): Promise<{ ref: string; sha256: string }>;
}

export interface OidcAuthorizationRequest {
  state: string;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
}

/** Google OpenID Connect (authorization code flow with PKCE). */
export interface GoogleOidcClient {
  readonly clientId: string;
  /** Keys that sign Google ID tokens (remote JWKS in production, a local key set in tests). */
  readonly keySet: JWTVerifyGetKey;
  authorizationUrl(r: OidcAuthorizationRequest): string;
  /** Exchanges the code for an ID token (server-to-server, with the client secret); null on failure. */
  exchangeCode(r: { code: string; codeVerifier: string; redirectUri: string }): Promise<string | null>;
}
