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
  /** Sender identity: `auth` (sign-in codes) or `notices` (reminders). */
  from: 'auth' | 'notices';
}

export type EmailSendResult = { ok: true; providerId: string } | { ok: false; reason: string };

export interface EmailSender {
  readonly configured: boolean;
  send(m: EmailMessage): Promise<EmailSendResult>;
}

/** Read-only access to stored documents (invoice PDFs) by opaque reference. */
export interface DocumentStorage {
  readonly configured: boolean;
  /** Null when the reference does not exist (or storage is not configured). */
  get(ref: string): Promise<{ contentType: string; body: Buffer } | null>;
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
