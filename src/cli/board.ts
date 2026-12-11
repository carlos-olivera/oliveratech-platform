import { readFile } from 'node:fs/promises';
import { PgPriceTable } from '../adapters/postgres/price-table.js';
import { presentQuestion } from '../application/analytics-service.js';
import { UNANSWERED_STATUSES, type UnansweredStatus } from '../domain/analytics.js';
import { INBOUND_STATUSES, type InboundStatus } from '../domain/inbound-email.js';
import { INVOICE_JOB_STATUSES, type InvoiceJobStatus } from '../domain/invoicing.js';
import { priceTableSchema, priceTableTermWarnings } from '../domain/pricing/price-table.js';
import { bootstrap, print, requireBoardCredential, runCli } from './common.js';
import { parseCreateAgentArgs } from './create-agent-args.js';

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
 *   pnpm board cancel-order <orderId>         # also a paid awaiting_balance order (refund done manually)
 *   pnpm board create-agent <name> <role>     # prints the agent token ONCE
 *   pnpm board create-agent <name> <role> --token-env VAR   # registers the token held in $VAR (never printed)
 *   pnpm board deactivate-agent <agentId>
 *   pnpm board load-prices <file.json>        # validates and activates a price table version
 *   pnpm board ledger-reverse <entryId> <reason…>
 *   pnpm board export-subject <leadId>
 *   pnpm board erase-subject <leadId>         # customers: only after every subscription is cancelled (see below)
 *   pnpm board kaia-pay-webhook-help          # how ops registers the webhook (no network call)
 *   pnpm board whatsapp-usage [YYYY-MM]       # service/template messages this month (UTC) vs free tier
 *   pnpm board channel-usage [YYYY-MM]        # web voice/chat, handoffs, WhatsApp, credits + alarms (La Paz month)
 *   pnpm board kb-gaps [--status open|added_to_kb|dismissed|all]
 *   pnpm board kb-gap-resolve <questionId> --status added_to_kb|dismissed   # human-only, never via MCP
 *
 * Customer accounts (docs/customer-accounts.md):
 *   pnpm board renewal-reminders [--dry-run]                 # 30/15/7/1-day reminders → outbox (approval by default)
 *   pnpm board accounts-sync                                 # apply paid orders not applied yet; activations
 *   pnpm board record-invoice <orderId> <siatNumber> <cuf> [--pdf-ref <storageKey>]   # resolves invoice_due
 *   pnpm board customer-set-billing <customerId> [--legal-name "<razón social>"] [--nit <digits>]
 *   pnpm board customer-contact-add <customerId> email|phone <value> admin|billing
 *   pnpm board customer-contact-remove <contactId>
 *   pnpm board subscription-apply-order <orderId>           # after reviewing a payment held for review
 *   pnpm board subscription-activate <subscriptionId> [--vendor-ref <reseller provider order id>]
 *   pnpm board subscription-cancel <subscriptionId>          # AFTER cancelling it at the reseller provider (no vendor call)
 *
 * Erasure of a customer (request from Mi cuenta / web agent, or erase-subject directly) is a human case:
 *   1. cancel the service at the reseller provider (vendor order refs are on the erasure board task),
 *   2. pnpm board subscription-cancel <subscriptionId> for each subscription,
 *   3. pnpm board erase-subject <leadId>. While any subscription is not cancelled it returns
 *      { deferred: true, reason: 'vendor_subscription_active', caseId, … } and erases nothing.
 *   Invoice/receipt rows keep the razón social/NIT snapshot (~5 years, to be confirmed with a lawyer).
 *
 * SIAT invoicing through the e-mail provider (docs/siat-invoicing.md):
 *   pnpm board invoice-jobs [--status queued|sending|sent_to_provider|needs_review|validated|…]
 *   pnpm board invoice-run                                   # one worker pass (requests, SLA, replies, e-mails)
 *   pnpm board invoice-retry <jobId>                         # resume a job whose SENDING was escalated
 *   pnpm board invoice-resend --job <jobId>                  # REENVÍO, same reference (never automatic)
 *   pnpm board invoice-void --job <jobId> --reason <1-4> --case <caseId>   # ANULACION e-mail, SIN window
 *   pnpm board invoice-void-confirm --job <jobId>            # after reading the provider's answer
 *   pnpm board invoice-reissue <chargeId> --case <caseId> [--doc-type NIT|CI|CEX|PAS|OD --doc-number <n>
 *        [--complement <c>] --legal-name "<razón social>" [--email <e-mail>]]
 *   pnpm board invoice-request-late --order <orderId> --case <caseId> --doc-type NIT|CI|CEX|PAS|OD
 *        --doc-number <n> [--complement <c>] --legal-name "<razón social>" [--email <e-mail>]
 *        # a "sin factura" order whose customer asks for the invoice after paying
 *   pnpm board invoice-add-users --charge <chargeId> --quantity <n> --amount-bs <amount = the paid charge>
 *   pnpm board invoice-inbound [--status needs_review|…]     # received replies (no addresses/subjects)
 *   pnpm board invoice-accept-inbound --inbound <inboundId> --job <jobId>
 *   pnpm board invoice-nit-exception <orderId>              # human confirms the NIT → codigoExcepcion = 1
 *   pnpm board invoice-health
 *   pnpm board invoice-smoke-test --customer-email <your test address>   # live round-trip, PRUEBA, Bs 1,00
 *   pnpm board invoice-smoke-status --job <smokeJobId>
 */
const HELP = `Usage: pnpm board <command> [args]
Commands: approve-draft, reject-draft, list-drafts, list-tasks, resolve-task, resolve-case, release-order, cancel-order,
          create-agent, deactivate-agent, load-prices, ledger-reverse, export-subject, erase-subject,
          kb-gaps, kb-gap-resolve, kaia-pay-webhook-help, whatsapp-usage, channel-usage,
          renewal-reminders, accounts-sync, record-invoice, customer-set-billing, customer-contact-add,
          customer-contact-remove, subscription-apply-order, subscription-activate, subscription-cancel,
          invoice-jobs, invoice-run, invoice-retry, invoice-resend, invoice-void, invoice-void-confirm,
          invoice-reissue, invoice-request-late, invoice-add-users, invoice-inbound, invoice-accept-inbound,
          invoice-nit-exception, invoice-health, invoice-smoke-test, invoice-smoke-status
Erasure of a customer: cancel at the reseller provider first, then subscription-cancel each subscription, then
          erase-subject (it defers and opens/reuses the erasure case while any subscription is not cancelled).
Roles for create-agent: attention, web_attention (ElevenLabs web agent), sales, support, marketing,
          finance_supervisor, ceo, qa, channel_gateway`;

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
  const requiredFlag = (name: string): string => {
    const v = flag(name);
    if (!v || v.startsWith('--')) throw new Error(`Missing --${name} <value>`);
    return v;
  };
  /** A complete billing identity from `--doc-type --doc-number [--complement] --legal-name [--email]`. */
  const billingFlags = () => {
    const docType = requiredFlag('doc-type');
    if (!['NIT', 'CI', 'CEX', 'PAS', 'OD'].includes(docType))
      throw new Error('--doc-type must be NIT, CI, CEX, PAS or OD');
    return {
      documentType: docType as 'NIT' | 'CI' | 'CEX' | 'PAS' | 'OD',
      documentNumber: requiredFlag('doc-number'),
      complement: flag('complement') ?? null,
      legalName: requiredFlag('legal-name'),
      invoiceEmail: flag('email') ?? null,
      invoiceRequested: true,
    };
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
        const plan = parseCreateAgentArgs(args);
        if (plan.mode === 'register') {
          // The token comes from an environment variable and is never printed.
          return print(await s.board.registerAgent(plan.name, plan.role, plan.token));
        }
        const a = await s.board.createAgent(plan.name, plan.role);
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
        const raw: unknown = JSON.parse(await readFile(arg(0, 'file'), 'utf8'));
        const version = await PgPriceTable.activate(app.pool, raw, actor);
        // Same schema as the loaders; warnings name entries that are inert with the current catalogue/flags.
        const warnings = priceTableTermWarnings(priceTableSchema.parse(raw), (type, sku) => {
          try {
            return s.ctx.products.sku(type, sku);
          } catch {
            return null;
          }
        });
        return print({ activated: version, ...(warnings.length ? { warnings } : {}) });
      }
      case 'ledger-reverse':
        return print(
          await s.finance.reverseEntry(arg(0, 'entryId'), args.slice(1).join(' ') || 'correction', actor),
        );
      case 'export-subject':
        return print(await s.privacy.exportSubject(arg(0, 'leadId')));
      case 'whatsapp-usage': {
        if (!s.whatsapp) throw new Error('WhatsApp channel is not enabled (WHATSAPP_ENABLED=false)');
        const month = args[0] ?? new Date().toISOString().slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('month must be YYYY-MM');
        const u = await s.whatsapp.outbound.usage(month);
        return print({
          ...u,
          status:
            u.serviceSent >= u.freeServiceMonthly ? 'EXCEEDED' : u.serviceSent >= u.warnAt ? 'WARNING' : 'ok',
        });
      }
      case 'channel-usage': {
        const month = args[0];
        if (month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
          throw new Error('month must be YYYY-MM');
        // Same report as the get_channel_usage MCP tool (La Paz calendar month, default current).
        return print(await s.channelUsage.report(month ?? null));
      }
      case 'erase-subject':
        return print(await s.privacy.eraseSubject(arg(0, 'leadId'), actor));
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
      case 'renewal-reminders':
        return print(await s.renewalReminders.run({ dryRun: args.includes('--dry-run') }));
      case 'accounts-sync':
        return print(await s.accounts.sync(500));
      case 'record-invoice':
        return print(
          await s.accounts.recordInvoice({
            orderId: positional(0, 'orderId'),
            siatNumber: positional(1, 'siatNumber'),
            cuf: positional(2, 'cuf'),
            pdfRef: flag('pdf-ref') ?? null,
            boardActor: actor,
          }),
        );
      case 'customer-set-billing': {
        const legalName = flag('legal-name');
        const nit = flag('nit');
        if (legalName === undefined && nit === undefined) throw new Error('Give --legal-name and/or --nit');
        return print(
          await s.accounts.setBillingData(
            positional(0, 'customerId'),
            { ...(legalName !== undefined ? { legalName } : {}), ...(nit !== undefined ? { nit } : {}) },
            actor,
          ),
        );
      }
      case 'customer-contact-add': {
        const kind = arg(1, 'kind');
        const role = arg(3, 'role');
        if (kind !== 'email' && kind !== 'phone') throw new Error('kind must be email or phone');
        if (role !== 'admin' && role !== 'billing') throw new Error('role must be admin or billing');
        return print(await s.accounts.addContact(arg(0, 'customerId'), kind, arg(2, 'value'), role, actor));
      }
      case 'customer-contact-remove':
        return print(await s.accounts.removeContact(arg(0, 'contactId'), actor));
      case 'subscription-apply-order':
        return print(await s.accounts.applyPaidOrder(arg(0, 'orderId'), { force: true }));
      case 'subscription-activate':
        return print(
          await s.accounts.activateSubscription(
            positional(0, 'subscriptionId'),
            flag('vendor-ref') ?? null,
            actor,
          ),
        );
      case 'subscription-cancel':
        // Records a cancellation already done at the vendor (reseller provider); it calls no vendor API.
        return print(await s.accounts.cancelSubscription(arg(0, 'subscriptionId'), actor));
      case 'invoice-jobs': {
        const status = flag('status') ?? null;
        if (status !== null && !(INVOICE_JOB_STATUSES as readonly string[]).includes(status))
          throw new Error(`--status must be one of ${INVOICE_JOB_STATUSES.join(', ')}`);
        return print({
          metrics: await s.invoicing.metrics(),
          jobs: await s.invoicing.listJobs(status as InvoiceJobStatus | null),
          // Paid orders recorded "sin factura" (no NIT nor razón social): no job, no task, by design.
          sinFactura: status === null ? await s.invoicing.listNotRequested() : undefined,
        });
      }
      case 'invoice-run':
        return print(await s.invoicing.runOnce());
      case 'invoice-retry': {
        const r = await s.invoicing.retry(arg(0, 'jobId'), actor);
        return print({ ...r, run: await s.invoicing.runOnce() });
      }
      case 'invoice-resend':
        return print(await s.invoicing.resend(requiredFlag('job'), actor));
      case 'invoice-void': {
        const reason = Number.parseInt(flag('reason') ?? '', 10);
        const caseId = flag('case');
        if (!caseId) throw new Error('--case <caseId> is required (open case of the customer)');
        return print(
          await s.invoicing.requestVoid({
            jobId: requiredFlag('job'),
            reasonCode: reason,
            caseId,
            boardActor: actor,
          }),
        );
      }
      case 'invoice-void-confirm':
        return print(await s.invoicing.confirmVoid(requiredFlag('job'), actor));
      case 'invoice-add-users': {
        const quantity = Number(requiredFlag('quantity'));
        const amount = requiredFlag('amount-bs').trim();
        // Bs with two decimals or none: 2988 / 2988.00 / 2988,00 (no thousands separators).
        const m = /^(\d{1,10})(?:[.,](\d{2}))?$/.exec(amount);
        if (!m) throw new Error('--amount-bs must look like 2988.00 (no thousands separators)');
        return print(
          await s.invoicing.addUsers({
            chargeId: requiredFlag('charge'),
            quantity,
            amountMinor: Number(m[1]) * 100 + Number(m[2] ?? '0'),
            boardActor: actor,
          }),
        );
      }
      case 'invoice-inbound': {
        const status = flag('status') ?? 'needs_review';
        if (status !== 'all' && !(INBOUND_STATUSES as readonly string[]).includes(status))
          throw new Error(`--status must be one of ${INBOUND_STATUSES.join(', ')}, all`);
        return print(await s.invoiceInbound.list(status === 'all' ? null : (status as InboundStatus)));
      }
      case 'invoice-accept-inbound': {
        const r = await s.invoiceInbound.acceptInbound({
          inboundId: requiredFlag('inbound'),
          jobId: requiredFlag('job'),
          boardActor: actor,
        });
        return print({ ...r, run: await s.invoicing.runOnce() });
      }
      case 'invoice-reissue': {
        const caseId = flag('case');
        if (!caseId) throw new Error('--case <caseId> is required (open case of the customer)');
        const docType = flag('doc-type');
        const billing = docType ? billingFlags() : null;
        const r = await s.invoicing.reissue({
          chargeId: positional(0, 'chargeId'),
          caseId,
          billing,
          boardActor: actor,
        });
        return print({ ...r, run: await s.invoicing.runOnce() });
      }
      case 'invoice-request-late': {
        const r = await s.invoicing.requestLateInvoice({
          orderId: requiredFlag('order'),
          caseId: requiredFlag('case'),
          billing: billingFlags(),
          boardActor: actor,
        });
        return print({ ...r, run: await s.invoicing.runOnce() });
      }
      case 'invoice-smoke-test':
        // Prints the smoke job id, the reference and the Resend e-mail id only (never addresses).
        return print(
          await s.invoiceSmoke.create({ deliveryEmail: requiredFlag('customer-email'), boardActor: actor }),
        );
      case 'invoice-smoke-status':
        return print(await s.invoiceSmoke.status(requiredFlag('job')));
      case 'invoice-nit-exception':
        return print(await s.billing.approveNitException(arg(0, 'orderId'), actor));
      case 'invoice-health':
        return print({ ...(await s.invoicing.health()), metrics: await s.invoicing.metrics() });
      default:
        throw new Error(`Unknown command ${cmd}\n${HELP}`);
    }
  } finally {
    await app.close();
  }
});
