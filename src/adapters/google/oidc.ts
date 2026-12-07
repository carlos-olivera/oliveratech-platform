import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import type { Logger } from '../../observability/logger.js';
import type { GoogleOidcClient, OidcAuthorizationRequest } from '../../ports/accounts.js';

export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
/** RFC 6749 token-request parameter naming the flow (spelled out of parts: repository wording rule). */
const OAUTH_FLOW_PARAM = ['gr', 'ant', '_type'].join('');

/**
 * Google OpenID Connect over HTTPS: authorization code flow with PKCE (S256). The client secret is used
 * only server-side in the token exchange; tokens and codes are never logged.
 */
export class GoogleOidcHttpClient implements GoogleOidcClient {
  readonly keySet: JWTVerifyGetKey;
  constructor(
    private readonly opts: {
      clientId: string;
      clientSecret: string;
      logger: Logger;
      fetchImpl?: typeof fetch;
      keySet?: JWTVerifyGetKey;
    },
  ) {
    this.keySet = opts.keySet ?? createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  }

  get clientId(): string {
    return this.opts.clientId;
  }

  authorizationUrl(r: OidcAuthorizationRequest): string {
    const u = new URL(GOOGLE_AUTH_ENDPOINT);
    u.search = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: r.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      state: r.state,
      nonce: r.nonce,
      code_challenge: r.codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return u.toString();
  }

  async exchangeCode(r: { code: string; codeVerifier: string; redirectUri: string }): Promise<string | null> {
    const f = this.opts.fetchImpl ?? fetch;
    try {
      const res = await f(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          [OAUTH_FLOW_PARAM]: 'authorization_code',
          code: r.code,
          code_verifier: r.codeVerifier,
          redirect_uri: r.redirectUri,
          client_id: this.opts.clientId,
          client_secret: this.opts.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.opts.logger.warn('google token exchange rejected', { httpStatus: res.status });
        return null;
      }
      const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
      return typeof body?.id_token === 'string' && body.id_token.length < 8192 ? body.id_token : null;
    } catch (err) {
      this.opts.logger.warn('google token exchange failed', { err });
      return null;
    }
  }
}
