import { createHash, randomBytes } from 'node:crypto';
import { DomainError, notFound } from '../domain/errors.js';
import type { AgentRole } from '../domain/model.js';
import type { AppContext } from './context.js';
import { loadOrder, transitionOrder } from './orders.js';

/** Same alphabet the MCP bearer parser accepts, with a 32-character floor for registered tokens. */
export const AGENT_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{32,4096}$/;

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Privileged operations for the human board. Reachable ONLY through the board CLI (board
 * credential), never through MCP tools.
 */
export class BoardService {
  constructor(private readonly ctx: AppContext) {}

  /** Creates an agent identity and returns its bearer token once. Only the hash is stored. */
  async createAgent(name: string, role: AgentRole) {
    const token = `agt_${randomBytes(32).toString('base64url')}`;
    const agentId = this.ctx.ids.next('agent');
    await this.ctx.repos.agents.insert({
      agentId,
      name,
      role,
      tokenHash: hashToken(token),
      active: true,
      createdAt: this.ctx.clock.now(),
    });
    return { agentId, role, token };
  }

  /**
   * Registers an agent identity for a bearer token that was generated elsewhere (for example by the
   * operator, directly into the agent runtime's secret store, so it never has to be shown or copied).
   * Only the hash is stored. Idempotent: the same token for the same role returns the existing agent;
   * the same token under another role is refused. The token is never echoed back.
   */
  async registerAgent(name: string, role: AgentRole, token: string) {
    if (!AGENT_TOKEN_RE.test(token)) {
      throw new DomainError(
        'invalid_input',
        'Agent token must be 32-4096 characters from [A-Za-z0-9._~+/=-]',
      );
    }
    const tokenHash = hashToken(token);
    const existing = await this.ctx.repos.agents.findByTokenHash(tokenHash);
    if (existing) {
      if (existing.role !== role) {
        throw new DomainError('conflict', 'This token is already registered for a different role');
      }
      return { agentId: existing.agentId, role, status: 'already_registered' as const };
    }
    const agentId = this.ctx.ids.next('agent');
    await this.ctx.repos.agents.insert({
      agentId,
      name,
      role,
      tokenHash,
      active: true,
      createdAt: this.ctx.clock.now(),
    });
    return { agentId, role, status: 'registered' as const };
  }

  async deactivateAgent(agentId: string) {
    if (!(await this.ctx.repos.agents.get(agentId))) throw notFound('Agent', agentId);
    await this.ctx.repos.agents.setActive(agentId, false);
  }

  /**
   * Releases an order held for cap review back to `quoted` (still subject to quote validity,
   * provider limits and terms acceptance) or cancels it. A paid order waiting for the wholesaler balance
   * (`awaiting_balance`) can only be cancelled here (refund decided and done by humans, outside the system).
   */
  async decideHeldOrder(orderId: string, decision: 'approve' | 'cancel', boardActor: string) {
    const { repos, clock } = this.ctx;
    const order = await loadOrder(repos, orderId);
    const cancellableAwaiting = decision === 'cancel' && order.state === 'awaiting_balance';
    if (order.state !== 'awaiting_human' && !cancellableAwaiting)
      throw new DomainError('conflict', `Order is ${order.state}`);
    if (decision === 'approve') {
      // Provider-limit holds are releasable after the board obtained a limit extension; issuing the
      // charge re-reads the limits anyway and holds again if they are still exceeded.
      const releasable = (order.holdReason ?? '')
        .split(',')
        .every((r) =>
          [
            'quantity_cap_exceeded',
            'amount_cap_exceeded',
            'eligibility_requires_review',
            'provider_per_charge_limit_exceeded',
            'provider_window_limit_exceeded',
          ].includes(r),
        );
      if (!releasable) {
        throw new DomainError(
          'conflict',
          `Hold reason ${order.holdReason} cannot be released to quoted; handle manually`,
        );
      }
      const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
      if (!quote || clock.now() >= quote.validUntil)
        throw new DomainError('quote_expired', 'Quote expired; a new quote is required');
    }
    const updated = await this.ctx.tx.run((tx) =>
      transitionOrder(tx, order, decision === 'approve' ? 'quoted' : 'cancelled', clock.now()),
    );
    this.ctx.logger.info('board decided held order', { orderId, state: updated.state, agentId: boardActor });
    return updated;
  }

  async listOpenTasks() {
    return this.ctx.repos.boardTasks.listOpen();
  }

  async resolveTask(taskId: string, boardActor: string) {
    if (!(await this.ctx.repos.boardTasks.get(taskId))) throw notFound('Task', taskId);
    await this.ctx.repos.boardTasks.resolve(taskId, boardActor, this.ctx.clock.now());
  }
}
