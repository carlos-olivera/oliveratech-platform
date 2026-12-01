import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { hashToken } from '../application/board-service.js';
import { AGENT_ROLES, type AgentIdentity, type AgentRole } from '../domain/model.js';
import type { AgentRepo } from '../ports/repositories.js';

export interface Authenticator {
  authenticate(authorizationHeader: string | undefined): Promise<AgentIdentity | null>;
}

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/.exec(header.trim());
  return m?.[1] ?? null;
}

/**
 * Opaque per-agent bearer tokens. Only sha256(token) is stored (tokens are 256-bit random, so a
 * fast hash is appropriate); the lookup is by hash, so no plaintext comparison happens.
 */
export class AgentTokenAuthenticator implements Authenticator {
  constructor(private readonly agents: AgentRepo) {}
  async authenticate(header: string | undefined): Promise<AgentIdentity | null> {
    const token = bearer(header);
    if (!token) return null;
    const rec = await this.agents.findByTokenHash(hashToken(token));
    if (!rec || !rec.active) return null;
    return { agentId: rec.agentId, role: rec.role };
  }
}

/** JWT (e.g. from an IdP) with configurable issuer/audience/JWKS. `sub` = agent id, role claim → role. */
export class JwtAuthenticator implements Authenticator {
  private readonly keys: JWTVerifyGetKey;
  constructor(
    private readonly opts: {
      issuer: string;
      audience: string;
      jwksUrl?: string;
      keySet?: JWTVerifyGetKey;
      roleClaim?: string;
    },
  ) {
    if (opts.keySet) this.keys = opts.keySet;
    else if (opts.jwksUrl) this.keys = createRemoteJWKSet(new URL(opts.jwksUrl));
    else throw new Error('JwtAuthenticator requires jwksUrl or keySet');
  }
  async authenticate(header: string | undefined): Promise<AgentIdentity | null> {
    const token = bearer(header);
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        issuer: this.opts.issuer,
        audience: this.opts.audience,
        algorithms: ['RS256', 'ES256', 'EdDSA'],
        clockTolerance: 30,
      });
      const role = payload[this.opts.roleClaim ?? 'role'];
      if (
        typeof payload.sub !== 'string' ||
        !/^[A-Za-z0-9_.:@|-]{1,120}$/.test(payload.sub) ||
        typeof role !== 'string' ||
        !AGENT_ROLES.includes(role as AgentRole)
      )
        return null;
      return { agentId: payload.sub, role: role as AgentRole };
    } catch {
      return null;
    }
  }
}
