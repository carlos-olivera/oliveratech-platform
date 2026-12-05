import { readFile } from 'node:fs/promises';
import { PgPriceTable } from '../adapters/postgres/price-table.js';
import { presentQuestion } from '../application/analytics-service.js';
import { UNANSWERED_STATUSES, type UnansweredStatus } from '../domain/analytics.js';
import { AGENT_ROLES, type AgentRole } from '../domain/model.js';
import { bootstrap, print, requireBoardCredential, runCli } from './common.js';

/**
 * Board CLI — the privileged path for humans. Not reachable through MCP. Every command requires the
 * board credential (BOARD_TOKEN + BOARD_TOKEN_SHA256).
 *
 *   pnpm board approve-draft <messageId>
 *   pnpm board reject-draft <messageId>
 *   pnpm board list-drafts
 *   pnpm board list-tasks
 *   pnpm board resolve-task <taskId>
 *   pnpm board resolve-case <caseId>         # only path to close billing/refund/legal cases
 *   pnpm board release-order <orderId>        # cap review approved → quoted
 *   pnpm board cancel-order <orderId>
 *   pnpm board create-agent <name> <role>     # prints the agent token ONCE
 *   pnpm board deactivate-agent <agentId>
 *   pnpm board load-prices <file.json>        # validates and activates a price table version
 *   pnpm board ledger-reverse <entryId> <reason…>
 *   pnpm board export-subject <leadId>
 *   pnpm board erase-subject <leadId>
 *   pnpm board kaia-pay-webhook-help          # how ops registers the webhook (no network call)
 *   pnpm board kb-gaps [--status open|added_to_kb|dismissed|all]
 *   pnpm board kb-gap-resolve <questionId> --status added_to_kb|dismissed   # human-only, never via MCP
 */
const HELP = `Usage: pnpm board <command> [args]
Commands: approve-draft, reject-draft, list-drafts, list-tasks, resolve-task, resolve-case, release-order, cancel-order,
          create-agent, deactivate-agent, load-prices, ledger-reverse, export-subject, erase-subject,
          kb-gaps, kb-gap-resolve, kaia-pay-webhook-help`;

const WEBHOOK_HELP = `Kaia Pay webhook registration (ops/owner only, never agents) — contract provisional, TODO-sync-with-kaia-pay.

1. Use the merchant API key (kept in your secret manager; never paste it into tickets or chat):
     curl -X PUT "$KAIA_PAY_BASE_URL/v1/webhook" \\
       -H "Authorization: Bearer $KAIA_PAY_API_KEY" -H "Content-Type: application/json" \\
       -d '{"url":"https://<your-public-host>/webhooks/payments/kaia-pay","events":["charge.paid","charge.failed","charge.expired","charge.cancelled","settlement.confirmed","settlement.rejected","merchant.status_changed"]}'
2. Store the returned whsec_… secret as KAIA_PAY_WEBHOOK_SECRET in the secret manager.
3. During rotation, keep the old secret in KAIA_PAY_WEBHOOK_SECRET_PREVIOUS until no event uses it.
See docs/payments-kaia-pay.md.`;

runCli(async () => {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help') return print(HELP);
  if (cmd === 'kaia-pay-webhook-help') return print(WEBHOOK_HELP);

  const actor = requireBoardCredential();
  const app = await bootstrap({ requirePostgres: true });
  const s = app.services;
  const arg = (i: number, name: string) => {
    const v = args[i];
    if (!v) throw new Error(`Missing argument: ${name}`);
    return v;
  };
  // `--name value` flags (kb-gap commands); positionals are the remaining arguments.
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const positional = (i: number, name: string) => {
    const v = args.filter((a, j) => !a.startsWith('--') && !args[j - 1]?.startsWith('--'))[i];
    if (!v) throw new Error(`Missing argument: ${name}`);
    return v;
  };
  try {
    switch (cmd) {
      case 'approve-draft':
        return print(await s.messaging.approveDraft(arg(0, 'messageId'), actor));
      case 'reject-draft':
        return print(await s.messaging.rejectDraft(arg(0, 'messageId'), actor));
      case 'list-drafts':
        return print(
          (await s.ctx.repos.outbox.listPendingApproval()).map((m) => ({
            id: m.id,
            kind: m.kind,
            reasons: m.reasons,
            body: m.body,
          })),
        );
      case 'list-tasks':
        return print(await s.board.listOpenTasks());
      case 'resolve-task':
        await s.board.resolveTask(arg(0, 'taskId'), actor);
        return print('resolved');
      case 'resolve-case':
        // Billing/refund/legal cases can only be closed here, never by agents.
        return print(
          await s.crm.updateCase({
            caseId: arg(0, 'caseId'),
            status: 'resolved',
            agentId: actor,
            byBoard: true,
          }),
        );
      case 'release-order':
        return print(await s.board.decideHeldOrder(arg(0, 'orderId'), 'approve', actor));
      case 'cancel-order':
        return print(await s.board.decideHeldOrder(arg(0, 'orderId'), 'cancel', actor));
      case 'create-agent': {
        const role = arg(1, 'role') as AgentRole;
        if (!AGENT_ROLES.includes(role)) throw new Error(`role must be one of ${AGENT_ROLES.join(', ')}`);
        const a = await s.board.createAgent(arg(0, 'name'), role);
        return print({
          ...a,
          note: 'Store this token in the agent runtime secret store now; it is not shown again.',
        });
      }
      case 'deactivate-agent':
        await s.board.deactivateAgent(arg(0, 'agentId'));
        return print('deactivated');
      case 'load-prices': {
        if (!app.pool) throw new Error('requires postgres');
        const version = await PgPriceTable.activate(
          app.pool,
          JSON.parse(await readFile(arg(0, 'file'), 'utf8')),
          actor,
        );
        return print({ activated: version });
      }
      case 'ledger-reverse':
        return print(
          await s.finance.reverseEntry(arg(0, 'entryId'), args.slice(1).join(' ') || 'correction', actor),
        );
      case 'export-subject':
        return print(await s.privacy.exportSubject(arg(0, 'leadId')));
      case 'erase-subject':
        return print(await s.privacy.eraseSubject(arg(0, 'leadId')));
      case 'kb-gaps': {
        const status = flag('status') ?? 'open';
        if (status !== 'all' && !UNANSWERED_STATUSES.includes(status as UnansweredStatus))
          throw new Error(`--status must be one of ${UNANSWERED_STATUSES.join(', ')}, all`);
        const items = await s.analytics.listUnansweredQuestions({
          status: status === 'all' ? null : (status as UnansweredStatus),
          days: null,
          minOccurrences: 1,
          limit: 200,
        });
        return print(items.map(presentQuestion));
      }
      case 'kb-gap-resolve': {
        const status = flag('status');
        if (status !== 'added_to_kb' && status !== 'dismissed')
          throw new Error('--status must be added_to_kb or dismissed');
        const r = await s.analytics.resolveKbGap(positional(0, 'questionId'), status, actor);
        return print(r ? presentQuestion(r) : null);
      }
      default:
        throw new Error(`Unknown command ${cmd}\n${HELP}`);
    }
  } finally {
    await app.close();
  }
});
