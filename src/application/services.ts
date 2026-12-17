import { AccountService } from './account-service.js';
import { BillingIdentityService } from './billing-identity-service.js';
import { InvoiceSmokeService } from './invoice-smoke-service.js';
import { InvoiceInboundService } from './invoice-inbound-service.js';
import { InvoiceIssuanceService } from './invoice-issuance-service.js';
import { AbandonmentSweep, AnalyticsService } from './analytics-service.js';
import { BoardService } from './board-service.js';
import { ChannelGatewayService } from './channel-gateway-service.js';
import { ChannelUsageService } from './channel-usage-service.js';
import { ChargeService, type ChargeServiceOptions } from './charge-service.js';
import type { AppContext } from './context.js';
import { CrmService } from './crm-service.js';
import { ContactVerificationService } from './contact-verification-service.js';
import { CustomerAuthService } from './customer-auth-service.js';
import { DiscountCodeService } from './discount-code-service.js';
import { FinanceService } from './finance-service.js';
import { FulfillmentService } from './fulfillment-service.js';
import { HandoffService } from './handoff-service.js';
import { LicenseActiveNotifier } from './license-active-notifier.js';
import { WhatsAppLicenseActiveHook } from './license-active-whatsapp.js';
import type { KbService } from './kb-service.js';
import { MessagingService } from './messaging-service.js';
import { OrderContactService } from './order-contact-service.js';
import { OrderLookupService } from './order-lookup-service.js';
import { PaymentEventService } from './payment-event-service.js';
import { PrivacyService } from './privacy-service.js';
import { QuoteService } from './quote-service.js';
import { RcBalanceService } from './rc-balance-service.js';
import { RcReleaseService } from './rc-release-service.js';
import { RenewalReminderService } from './renewal-reminder-service.js';
import type { PaymentEventVerifier } from '../ports/payments.js';
import { WebConversationService } from './web-conversation-service.js';
import { WhatsAppOutbound } from './whatsapp-outbound.js';
import { workspaceAdminSetupApplies } from './workspace-admin-data.js';
import { WorkspaceSetupService } from './workspace-setup-service.js';

export interface Services {
  ctx: AppContext;
  crm: CrmService;
  quotes: QuoteService;
  charges: ChargeService;
  fulfillment: FulfillmentService;
  messaging: MessagingService;
  paymentEvents: PaymentEventService;
  finance: FinanceService;
  board: BoardService;
  privacy: PrivacyService;
  kb: KbService;
  /** WhatsApp channel (inbound gateway + outbound); null when the channel is disabled. */
  whatsapp: { gateway: ChannelGatewayService; outbound: WhatsAppOutbound } | null;
  analytics: AnalyticsService;
  abandonmentSweep: AbandonmentSweep;
  handoffs: HandoffService;
  webConversations: WebConversationService;
  channelUsage: ChannelUsageService;
  accounts: AccountService;
  customerAuth: CustomerAuthService;
  renewalReminders: RenewalReminderService;
  /** Wholesaler (reseller provider) balance gate and its release/SLA/reconcile service; null when OT_RC_ENABLED=false. */
  rc: RcBalanceService | null;
  rcRelease: RcReleaseService | null;
  /** "Licence active" customer notices (order_notices worker + sweep); null when OT_RC_ENABLED=false. */
  licenseNotices: LicenseActiveNotifier | null;
  /** Workspace admin setup + DNS watch; null unless OT_RC_ENABLED and OT_RC_ADMIN_SETUP_ENABLED. */
  workspaceSetup: WorkspaceSetupService | null;
  billing: BillingIdentityService;
  invoicing: InvoiceIssuanceService;
  invoiceInbound: InvoiceInboundService;
  invoiceSmoke: InvoiceSmokeService;
  /** Contact details of a purchase (before the QR). */
  orderContacts: OrderContactService;
  /** Coarse customer status of an order (find_my_order, get_order_status). */
  orderLookup: OrderLookupService;
  /** One-time codes that prove a contact e-mail / typed mobile before it is used (owner rule, 14 Dec 2026). */
  contactVerification: ContactVerificationService;
  /** One-time discount codes: admin endpoint, apply/remove before the QR, sweep of stale reservations. */
  discountCodes: DiscountCodeService;
}

export function createServices(
  ctx: AppContext,
  verifier: PaymentEventVerifier,
  chargeOpts?: ChargeServiceOptions,
): Services {
  const crm = new CrmService(ctx);
  const rc = ctx.rc ? new RcBalanceService(ctx, ctx.rc) : null;
  const waOutbound = ctx.whatsapp ? new WhatsAppOutbound(ctx, ctx.whatsapp) : null;
  const messaging = new MessagingService(ctx, crm, waOutbound);
  const workspaceSetup =
    ctx.rc?.adminSetup && rc ? new WorkspaceSetupService(ctx, ctx.rc.adminSetup, ctx.rc.client) : null;
  // "Licence active" notice for every activation of the gated product (instant and finance release). With the
  // Workspace admin setup on, new Workspace orders get the account-created notice instead (after admin add).
  const licenseNotices =
    ctx.rc && rc
      ? new LicenseActiveNotifier(
          ctx,
          ctx.rc.whatsappHook ?? new WhatsAppLicenseActiveHook(ctx, messaging, waOutbound),
          (order) =>
            rc.appliesTo(order.productType) && !(workspaceSetup && workspaceAdminSetupApplies(ctx, order)),
        )
      : null;
  // The account service is built below; activation reaches it through this late-bound hook.
  let accounts: AccountService | null = null;
  const fulfillment = new FulfillmentService(
    ctx,
    async (orderId) => {
      await accounts?.onOrderActive(orderId);
    },
    rc,
    licenseNotices,
    workspaceSetup,
  );
  const quotes = new QuoteService(ctx, rc);
  const charges = new ChargeService(ctx, chargeOpts, rc);
  const handoffs = new HandoffService(ctx);
  const contactVerification = new ContactVerificationService(ctx);
  const billing = new BillingIdentityService(ctx, crm, contactVerification);
  accounts = new AccountService(ctx, quotes, charges, handoffs, billing, rc);
  const invoicing = new InvoiceIssuanceService(ctx, accounts, messaging, billing);
  accounts.beforeManualInvoice = (chargeId, actor) => invoicing.prepareManualRecord(chargeId, actor);
  const invoiceSmoke = new InvoiceSmokeService(ctx);
  const invoiceInbound = new InvoiceInboundService(ctx, invoicing, invoiceSmoke);
  invoicing.inbound = invoiceInbound;
  return {
    ctx,
    crm,
    quotes,
    charges,
    fulfillment,
    messaging,
    paymentEvents: new PaymentEventService(ctx, verifier, fulfillment, messaging, accounts, invoicing, rc),
    finance: new FinanceService(ctx),
    board: new BoardService(ctx),
    privacy: new PrivacyService(ctx, crm, accounts),
    kb: ctx.kb,
    whatsapp:
      ctx.whatsapp && waOutbound
        ? { gateway: new ChannelGatewayService(ctx, ctx.whatsapp, messaging), outbound: waOutbound }
        : null,
    analytics: new AnalyticsService(ctx, crm),
    abandonmentSweep: new AbandonmentSweep(ctx),
    handoffs,
    webConversations: new WebConversationService(ctx),
    channelUsage: new ChannelUsageService(ctx),
    accounts,
    customerAuth: new CustomerAuthService(ctx),
    renewalReminders: new RenewalReminderService(ctx, crm, messaging),
    rc,
    rcRelease: rc ? new RcReleaseService(ctx, rc, fulfillment) : null,
    licenseNotices,
    workspaceSetup,
    billing,
    invoicing,
    invoiceInbound,
    invoiceSmoke,
    orderContacts: new OrderContactService(ctx, contactVerification),
    orderLookup: new OrderLookupService(ctx),
    contactVerification,
    discountCodes: new DiscountCodeService(ctx),
  };
}
