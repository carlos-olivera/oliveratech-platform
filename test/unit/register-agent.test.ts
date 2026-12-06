import { describe, expect, it } from 'vitest';
import { hashToken } from '../../src/application/board-service.js';
import { parseCreateAgentArgs } from '../../src/cli/create-agent-args.js';
import { DomainError } from '../../src/domain/errors.js';
import { createHarness } from '../helpers/harness.js';

const TOKEN = `agt_${'A1b2C3d4'.repeat(6)}`;

describe('board create-agent --token-env', () => {
  it('parses generate mode without a token option', () => {
    expect(parseCreateAgentArgs(['bot', 'qa'], {})).toEqual({ mode: 'generate', name: 'bot', role: 'qa' });
  });

  it('reads the token from the named environment variable (both option spellings)', () => {
    const env = { OT_TOKEN: TOKEN };
    expect(parseCreateAgentArgs(['bot', 'qa', '--token-env', 'OT_TOKEN'], env)).toEqual({
      mode: 'register',
      name: 'bot',
      role: 'qa',
      token: TOKEN,
    });
    expect(parseCreateAgentArgs(['bot', 'qa', '--token-env=OT_TOKEN'], env)).toMatchObject({
      mode: 'register',
    });
  });

  it('rejects bad input without echoing values', () => {
    expect(() => parseCreateAgentArgs(['bot', 'nope'], {})).toThrow(/role must be one of/);
    expect(() => parseCreateAgentArgs(['bot', 'qa', '--token-env', 'MISSING'], {})).toThrow(
      'Environment variable MISSING is not set',
    );
    expect(() => parseCreateAgentArgs(['bot', 'qa', '--token-env', 'lower-case'], {})).toThrow(
      /must name an environment variable/,
    );
    expect(() => parseCreateAgentArgs(['bot', 'qa', '--token', TOKEN], {})).toThrow('Unknown option --token');
    expect(() => parseCreateAgentArgs(['bot'], {})).toThrow('Missing argument: role');
  });
});

describe('BoardService.registerAgent', () => {
  it('stores only the hash, never returns the token, and the token authenticates', async () => {
    const h = await createHarness();
    const r = await h.services.board.registerAgent('ot-qa', 'qa', TOKEN);
    expect(r.status).toBe('registered');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const rec = await h.repos.agents.get(r.agentId);
    expect(rec?.tokenHash).toBe(hashToken(TOKEN));
    expect(JSON.stringify(rec)).not.toContain(TOKEN);
    expect((await h.repos.agents.findByTokenHash(hashToken(TOKEN)))?.role).toBe('qa');
  });

  it('is idempotent for the same token and role', async () => {
    const h = await createHarness();
    const a = await h.services.board.registerAgent('ot-qa', 'qa', TOKEN);
    const b = await h.services.board.registerAgent('ot-qa', 'qa', TOKEN);
    expect(b.status).toBe('already_registered');
    expect(b.agentId).toBe(a.agentId);
  });

  it('refuses the same token under another role', async () => {
    const h = await createHarness();
    await h.services.board.registerAgent('ot-qa', 'qa', TOKEN);
    await expect(h.services.board.registerAgent('ot-sales', 'sales', TOKEN)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it.each(['short', 'agt_has space in it xxxxxxxxxxxxxxxxxxxxxxxx', `agt_${'é'.repeat(40)}`])(
    'refuses a malformed token (%#) without echoing it',
    async (bad) => {
      const h = await createHarness();
      const err = await h.services.board.registerAgent('x', 'qa', bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe('invalid_input');
      expect((err as DomainError).message).not.toContain(bad);
    },
  );
});
