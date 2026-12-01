import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildApp, EXAMPLE_KB_DIR } from '../app.js';
import { syncKbDirectory } from '../application/kb-sync.js';
import { loadConfig } from '../config/env.js';
import { AGENT_ROLES, type AgentRole } from '../domain/model.js';
import { createMcpServerForAgent } from '../mcp/server.js';
import { createLogger } from '../observability/logger.js';

/**
 * Local development only: MCP over stdio for one role (MCP_DEV_ROLE, default qa), in-memory storage
 * and the example KB. Refuses to run in production. Logs go to stderr (stdout carries MCP).
 */
async function main() {
  const config = loadConfig({
    ...process.env,
    STORAGE: 'memory',
    PAYMENT_PROVIDER: 'fake',
    DNS_RESOLVER: 'offline',
  });
  if (config.NODE_ENV === 'production') throw new Error('stdio dev server is not available in production');
  const role = (process.env.MCP_DEV_ROLE ?? 'qa') as AgentRole;
  if (!AGENT_ROLES.includes(role)) throw new Error(`MCP_DEV_ROLE must be one of ${AGENT_ROLES.join(', ')}`);
  const logger = createLogger({ level: 'warn', sink: (l) => process.stderr.write(`${l}\n`) });
  const app = await buildApp(config, { logger });
  await syncKbDirectory(app.services.kb, EXAMPLE_KB_DIR, { source: 'examples', publishedBy: 'system:seed' });
  let n = 0;
  const server = createMcpServerForAgent(
    { agentId: `dev-${role}`, role },
    app.executor,
    () => `stdio:${++n}`,
  );
  await server.connect(new StdioServerTransport());
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
