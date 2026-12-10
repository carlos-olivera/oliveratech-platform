import { maskEmail } from '../domain/accounts.js';
import { DomainError, notFound } from '../domain/errors.js';
import {
  BILLING_ERRORS,
  type BillingIdentity,
  type BillingIdentityInput,
  type BillingIdentitySource,
  billingIdentityProblem,
  documentTypeName,
  maskDocumentNumber,
  maskLegalName,
  NOMINATIVE_THRESHOLD_MINOR,
  normalizeBillingIdentity,
  SIAT_DOCUMENT_TYPES,
} from '../domain/invoicing.js';
import type { Order, Quote } from '../domain/model.js';
import { PAID_OR_LATER } from '../domain/order/state-machine.js';
import type { Repos } from '../ports/repositories.js';
import { type AppContext, invoicingActive, invoicingOf } from './context.js';
import type { CrmService } from './crm-service.js';
import { auditInvoice } from './invoice-audit.js';

/** What agents ask before the QR (and what the portal shows). */
export const BILLING_QUESTION_ES =
  '¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón social. La factura (PDF) llega por correo después de confirmado el pago.';

/**
 * Billing identity (who the SIAT invoice is issued to), captured per order before the QR. Agents and the
 * portal set it until a charge exists; afterwards only a case for a human (re-issue after a void is a
 * board operation). Values returned to agents are masked.
 */
export class BillingIdentityService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
  ) {}

  private async orderContext(orderId: string, customerId: string | null) {
    const { repos } = this.ctx;
    const order = await repos.orders.get(orderId);
    if (!order) throw notFound('Order', orderId);
    if (customerId) {
      // Customer-scoped callers (portal, bound web agent) only reach their own orders.
      const customer = await repos.customers.get(customerId);
      if (!customer || customer.leadId !== order.leadId) throw notFound('Order', orderId);
    }
    const quote = order.currentQuoteId ? await repos.quotes.get(order.currentQuoteId) : null;
    if (!quote) throw new DomainError('invalid_input', 'Order has no quote yet');
    const charge = await repos.charges.getByQuote(quote.id);
    // Any charge (even an expired QR: a late payment can still arrive) fixes who the invoice is for.
    const locked = PAID_OR_LATER.includes(order.state) || !!charge;
    return { order, quote, locked };
  }

  /** Masked view for agents: current identity, whether it is required, and the customer-record proposal. */
  async view(orderId: string, opts: { customerId?: string | null } = {}) {
    const { order, quote, locked } = await this.orderContext(orderId, opts.customerId ?? null);
    const current = await this.ctx.repos.billingIdentities.get(order.id);
    const customer = await this.ctx.repos.customers.getByLead(order.leadId);
    const proposal =
      customer && !customer.erasedAt && customer.nit && customer.legalName
        ? {
            document_type: 'NIT',
            document_number_masked: maskDocumentNumber(customer.nit),
            legal_name_masked: maskLegalName(customer.legalName),
          }
        : null;
    return {
      order_id: order.id,
      required: invoicingOf(this.ctx).requireBillingIdentity,
      anonymous_allowed: quote.currency === 'BOB' && quote.amountMinor <= NOMINATIVE_THRESHOLD_MINOR,
      locked,
      billing: current ? presentBilling(current) : null,
      customer_record_proposal: proposal,
      question: BILLING_QUESTION_ES,
    };
  }

  /**
   * Validates and stores the order's billing identity. After the QR exists the identity is locked: a
   * billing case is opened for a human instead (nothing changes).
   */
  async set(input: {
    orderId: string;
    data: BillingIdentityInput;
    /** Confirm the customer's recorded NIT + legal name (proposal) instead of typed data. */
    useCustomerRecord?: boolean;
    actor: string;
    source: Exclude<BillingIdentitySource, 'board' | 'customer_record'>;
    customerId?: string | null;
  }) {
    const { repos, clock } = this.ctx;
    const { order, quote, locked } = await this.orderContext(input.orderId, input.customerId ?? null);
    if (locked) {
      const c = await this.crm.openCase({
        leadId: order.leadId,
        orderId: order.id,
        category: 'billing',
        summary:
          'Cambio de datos de facturación pedido después de emitir el QR. Verificar con el cliente; si la factura ya se emitió, ' +
          'evaluar anulación y re-emisión (pnpm board invoice-void / invoice-reissue).',
        createdBy: input.actor,
      });
      await auditInvoice(this.ctx, {
        event: 'billing_change_requested_after_qr',
        actor: input.actor,
        role: input.source === 'portal' ? 'customer' : 'agent',
        orderId: order.id,
      });
      return { status: 'locked_case_opened' as const, case_id: c.id };
    }
    let data: BillingIdentityInput = input.data;
    let source: BillingIdentitySource = input.source;
    if (input.useCustomerRecord) {
      const customer = await repos.customers.getByLead(order.leadId);
      if (!customer || customer.erasedAt || !customer.nit || !customer.legalName)
        throw new DomainError(
          BILLING_ERRORS.missing,
          'No hay NIT y razón social registrados para este cliente.',
        );
      data = {
        documentType: 'NIT',
        documentNumber: customer.nit,
        legalName: customer.legalName,
        invoiceEmail: input.data.invoiceEmail ?? null,
      };
      source = 'customer_record';
    }
    const n = normalizeBillingIdentity(data, { totalMinor: quote.amountMinor, currency: quote.currency });
    let nitVerification: BillingIdentity['nitVerification'] = 'not_checked';
    const provider = invoicingOf(this.ctx).provider;
    if (n.documentType === SIAT_DOCUMENT_TYPES.NIT && invoicingActive(this.ctx) && provider.verifyNit) {
      try {
        nitVerification = await provider.verifyNit(n.documentNumber);
      } catch {
        nitVerification = 'unavailable';
      }
    }
    const now = clock.now();
    const previous = await repos.billingIdentities.get(order.id);
    const b: BillingIdentity = {
      orderId: order.id,
      ...n,
      nitVerification,
      exceptionCode: 0,
      exceptionApprovedBy: null,
      source,
      setBy: input.actor,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    await repos.billingIdentities.upsert(b);
    await auditInvoice(this.ctx, {
      event: 'billing_identity_set',
      actor: input.actor,
      role: input.source === 'portal' ? 'customer' : 'agent',
      orderId: order.id,
      reason: nitVerification === 'invalid' ? 'nit_invalid' : null,
    });
    if (nitVerification === 'invalid') {
      return {
        status: 'nit_invalid' as const,
        billing: presentBilling(b),
        next_step:
          'El NIT no figura como válido en el padrón del SIN. Pide al cliente que lo revise y vuelve a registrarlo. ' +
          'No emitas el QR: si el cliente insiste en ese NIT, una persona del equipo debe autorizarlo.',
      };
    }
    return {
      status: 'saved' as const,
      billing: presentBilling(b),
      next_step:
        'Datos de facturación guardados. Continúa con issue_charge. La factura (PDF) se envía por correo después de confirmado el pago.',
    };
  }

  /** Board: a human confirmed the buyer's NIT despite the SIN check → `codigoExcepcion = 1`. */
  async approveNitException(orderId: string, boardActor: string) {
    const b = await this.ctx.repos.billingIdentities.get(orderId);
    if (!b) throw notFound('Billing identity', orderId);
    if (b.documentType !== SIAT_DOCUMENT_TYPES.NIT)
      throw new DomainError('invalid_input', 'The exception code applies to NIT buyers only');
    await this.ctx.repos.billingIdentities.upsert({
      ...b,
      exceptionCode: 1,
      exceptionApprovedBy: boardActor,
      updatedAt: this.ctx.clock.now(),
    });
    await auditInvoice(this.ctx, {
      event: 'nit_exception_approved',
      actor: boardActor,
      role: 'board',
      orderId,
    });
    return { orderId, exceptionCode: 1 };
  }

  /** Board (re-issue after a void): replaces the identity even though the order is paid. */
  async boardReplace(orderId: string, data: BillingIdentityInput, boardActor: string) {
    const { repos, clock } = this.ctx;
    const order = await repos.orders.get(orderId);
    if (!order?.currentQuoteId) throw notFound('Order', orderId);
    const quote = (await repos.quotes.get(order.currentQuoteId)) as Quote;
    const n = normalizeBillingIdentity(data, { totalMinor: quote.amountMinor, currency: quote.currency });
    const previous = await repos.billingIdentities.get(orderId);
    const now = clock.now();
    await repos.billingIdentities.upsert({
      orderId,
      ...n,
      nitVerification: 'not_checked',
      exceptionCode: 0,
      exceptionApprovedBy: null,
      source: 'board',
      setBy: boardActor,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    });
    await auditInvoice(this.ctx, {
      event: 'billing_identity_replaced',
      actor: boardActor,
      role: 'board',
      orderId,
    });
  }
}

/** Refuses the QR when the order has no usable billing identity (ChargeService, before any provider call). */
export async function assertBillingReady(repos: Repos, order: Order, quote: Quote): Promise<void> {
  const b = await repos.billingIdentities.get(order.id);
  if (!b) {
    throw new DomainError(
      BILLING_ERRORS.missing,
      `Faltan los datos de facturación. Antes del QR pregunta: "${BILLING_QUESTION_ES}" y regístralos con set_billing_details.`,
    );
  }
  const problem = billingIdentityProblem(b, { totalMinor: quote.amountMinor, currency: quote.currency });
  if (problem === BILLING_ERRORS.nitInvalid)
    throw new DomainError(
      BILLING_ERRORS.nitInvalid,
      'El NIT registrado no figura como válido: pide al cliente que lo revise (o espera la autorización de una persona del equipo).',
    );
  if (problem)
    throw new DomainError(
      BILLING_ERRORS.invalid,
      'Una factura por más de Bs 1.000 debe emitirse a nombre del comprador: registra NIT o CI y razón social.',
    );
}

/** Masked for agents: never the full document number, legal name or e-mail. */
export function presentBilling(b: BillingIdentity) {
  return {
    document_type: documentTypeName(b.documentType),
    document_number_masked: maskDocumentNumber(b.documentNumber),
    complement_set: b.complement !== null,
    legal_name_masked: maskLegalName(b.legalName),
    invoice_email_masked: b.invoiceEmail ? maskEmail(b.invoiceEmail) : null,
    anonymous: b.anonymous,
    nit_verification: b.nitVerification,
    exception_approved: b.exceptionCode === 1,
  };
}
