import type { AgentRole } from '../domain/model.js';
import { AGENT_ROLES } from '../domain/model.js';

export type CreateAgentPlan =
  | { mode: 'generate'; name: string; role: AgentRole }
  | { mode: 'register'; name: string; role: AgentRole; token: string };

/**
 * Parses `create-agent <name> <role> [--token-env VAR]`. With `--token-env`, the bearer token is read
 * from the named environment variable (so it never appears in argv, shell history or output) and
 * only registered. Error messages name variables, never values.
 */
export function parseCreateAgentArgs(args: string[], env: NodeJS.ProcessEnv = process.env): CreateAgentPlan {
  const positional: string[] = [];
  let tokenEnv: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === '--token-env') {
      tokenEnv = args[++i] ?? '';
    } else if (a.startsWith('--token-env=')) {
      tokenEnv = a.slice('--token-env='.length);
    } else if (a.startsWith('--')) {
      throw new Error(`Unknown option ${a}`);
    } else {
      positional.push(a);
    }
  }
  const [name, role] = positional;
  if (!name) throw new Error('Missing argument: name');
  if (!role) throw new Error('Missing argument: role');
  if (positional.length > 2) throw new Error('Too many arguments');
  if (!AGENT_ROLES.includes(role as AgentRole)) {
    throw new Error(`role must be one of ${AGENT_ROLES.join(', ')}`);
  }
  if (tokenEnv === null) return { mode: 'generate', name, role: role as AgentRole };
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(tokenEnv))
    throw new Error('--token-env must name an environment variable');
  const token = env[tokenEnv];
  if (!token) throw new Error(`Environment variable ${tokenEnv} is not set`);
  return { mode: 'register', name, role: role as AgentRole, token };
}
