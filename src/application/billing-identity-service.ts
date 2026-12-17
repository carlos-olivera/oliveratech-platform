import { maskEmail } from '../domain/accounts.js';
import { DISCOUNT_QUESTION_ES } from '../domain/discount-code.js';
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
  normalizeBillingIdentity,
  SIAT_DOCUMENT_TYPES,
  SIN_FACTURA_NOTICE_ES,
} from '../domain/invoicing.js';
import type { Order } from '../domain/model.js';
import { PAID_OR_LATER } from '../domain/order/state-machine.js';
import type { Repos } from '../ports/repositories.js';
import type { ContactConversation, ContactVerificationService } from './contact-verification-service.js';
import { type AppContext, invoicingActive, invoicingOf } from './context.js';
import type { CrmService } from './crm-service.js';
import { auditInvoice } from './invoice-audit.js';

/** What agents ask before the QR (and what the portal shows). */
export const BILLING_QUESTION_ES =
  '¿A nombre de quién emitimos la factura? Necesito NIT o CI y razón social. Si no nos das NIT y razón social, queda en blanco.';

/**
 * Billing identity (who the SIAT invoice is issued to), captured per order before the QR. Agents and the
 * portal set it until a charge exists; afterwards only a case for a human (re-issue after a void is a
 * board operation). Values returned to agents are masked.
 */
export class BillingIdentityService {
  constructor(
    private readonly ctx: AppContext,
    private readonly crm: CrmService,
    /** Invoice e-mails must be verified (owner rule, 14 Dec 2026); null only in older wiring (then always refused). */
    private readonly verification: ContactVerificationService | null = null,
  ) {}

  /**
   * An invoice e-mail is used only when proven: unchanged from what this order already recorded, the order's verified
   * contact e-mail, a verified contact of the customer (portal / bound conversation), or verified by a one-time code
   * in this conversation.
   */
  private async invoiceEmailVerified(
    order: Order,
    email: string,
    customerId: string | null,
    conversation: ContactConversation | null,
  ): Promise<boolean> {
    const { repos } = this.ctx;
    if ((await repos.billingIdentities.get(order.id))?.invoiceEmail === email) return true;
    const contact = await repos.orderContacts.get(order.id);
    if (contact?.email === email && contact.emailVerifiedAt) return true;
    if (customerId) {
      const customer = await repos.customers.get(customerId);
      if (
        customer &&
        customer.leadId === order.leadId &&
        (await repos.contacts.listForCustomer(customer.id)).some(
          (c) => c.kind === 'email' && !c.removedAt && c.verifiedAt !== null && c.value === email,
        )
      )
        return true;
    }
    return (
      !!this.verification && (await this.verification.isVerified(order.leadId, conversation, 'email', email))
    );
  }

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
    const { order, locked } = await this.orderContext(orderId, opts.customerId ?? null);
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
      locked,
      // null = nothing recorded yet (ask); otherwise a complete identity or "sin factura".
      billing: current ? presentBilling(current) : null,
      customer_record_proposal: proposal,
      question: BILLING_QUESTION_ES,
      sin_factura_notice: SIN_FACTURA_NOTICE_ES,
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
    /** Agent calls: the conversation where an invoice e-mail may have been verified. */
    conversation?: ContactConversation | null;
  }) {
    const { repos, clock } = this.ctx;
    const { order, locked } = await this.orderContext(input.orderId, input.customerId ?? null);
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
        invoiceRequested: true,
      };
      source = 'customer_record';
    }
    const n = normalizeBillingIdentity(data);
    if (
      n.invoiceEmail &&
      !(await this.invoiceEmailVerified(
        order,
        n.invoiceEmail,
        input.customerId ?? null,
        input.conversation ?? null,
      ))
    ) {
      if (input.source === 'portal')
        throw new DomainError(
          'email_not_verified',
          'The invoice e-mail is not a verified e-mail of the account',
          {
            field: 'invoice_email',
          },
        );
      throw (
        this.verification?.notVerifiedError('email', 'invoice_email') ??
        new DomainError('email_not_verified', 'The invoice e-mail was not verified', {
          field: 'invoice_email',
        })
      );
    }
    let nitVerification: BillingIdentity['nitVerification'] = 'not_checked';
    const provider = invoicingOf(this.ctx).provider;
    if (
      n.documentType === SIAT_DOCUMENT_TYPES.NIT &&
      n.documentNumber &&
      invoicingActive(this.ctx) &&
      provider.verifyNit
    ) {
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
    // Re-checked right before writing: a QR issued meanwhile locks the identity (no silent change after it).
    if (order.currentQuoteId && (await repos.charges.getByQuote(order.currentQuoteId)))
      throw new DomainError(
        'conflict',
        'El QR ya fue emitido: los datos de facturación ya no se cambian aquí',
      );
    await repos.billingIdentities.upsert(b);
    await auditInvoice(this.ctx, {
      event: 'billing_identity_set',
      actor: input.actor,
      role: input.source === 'portal' ? 'customer' : 'agent',
      orderId: order.id,
      reason: !n.invoiceRequested ? 'sin_factura' : nitVerification === 'invalid' ? 'nit_invalid' : null,
    });
    if (!n.invoiceRequested) {
      return {
        status: 'saved_sin_factura' as const,
        billing: presentBilling(b),
        next_step:
          'Registrado: la factura queda en blanco. No vuelvas a mencionar la factura; si lo confirmas, di solo ' +
          '«Perfecto, la factura queda en blanco.» Nunca digas «sin factura». Continúa con los datos de contacto ' +
          `(set_contact_details, si faltan); luego, en un mensaje aparte, pregunta «${DISCOUNT_QUESTION_ES}» y ` +
          'espera la respuesta (apply_discount_code o decline_discount_code) antes de issue_charge. Si el cliente ' +
          'luego da NIT/CI y razón social antes del QR, regístralos con set_billing_details.',
      };
    }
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
        'Datos de facturación guardados. Continúa con los datos de contacto (set_contact_details, si faltan); luego, ' +
        `en un mensaje aparte, pregunta «${DISCOUNT_QUESTION_ES}» y espera la respuesta (apply_discount_code ` +
        'o decline_discount_code) antes de issue_charge. La factura (PDF) se envía por correo después de confirmado ' +
        'el pago.',
    };
  }

  /** Board: a human confirmed the buyer's NIT despite the SIN check → `codigoExcepcion = 1`. */
  async approveNitException(orderId: string, boardActor: string) {
    const b = await this.ctx.repos.billingIdentities.get(orderId);
    if (!b) throw notFound('Billing identity', orderId);
    if (!b.invoiceRequested || b.documentType !== SIAT_DOCUMENT_TYPES.NIT)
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

  /**
   * Board (re-issue after a void, or a late invoice request after "sin factura"): replaces the identity
   * even though the order is paid. Always a complete identity: the board never records "sin factura".
   */
  async boardReplace(orderId: string, data: BillingIdentityInput, boardActor: string) {
    const { repos, clock } = this.ctx;
    const order = await repos.orders.get(orderId);
    if (!order?.currentQuoteId) throw notFound('Order', orderId);
    const n = normalizeBillingIdentity({ ...data, invoiceRequested: true });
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

/**
 * Refuses the QR until the billing choice was made (ChargeService, before any provider call): a
 * complete identity or the explicit "sin factura" choice. Nothing recorded → `datos_facturacion_faltantes`.
 */
export async function assertBillingReady(repos: Repos, order: Order): Promise<void> {
  const b = await repos.billingIdentities.get(order.id);
  if (!b) {
    throw new DomainError(
      BILLING_ERRORS.missing,
      `Faltan los datos de facturación. Antes del QR pregunta, en un solo mensaje: "${BILLING_QUESTION_ES}" ` +
        `Regístralo con set_billing_details (NIT/CI y razón social, o invoice_requested=false si el cliente los deja en blanco).`,
    );
  }
  if (billingIdentityProblem(b) === BILLING_ERRORS.nitInvalid)
    throw new DomainError(
      BILLING_ERRORS.nitInvalid,
      'El NIT registrado no figura como válido: pide al cliente que lo revise (o espera la autorización de una persona del equipo).',
    );
}

/** Masked for agents: never the full document number, legal name or e-mail. */
export function presentBilling(b: BillingIdentity) {
  if (!b.invoiceRequested)
    return {
      invoice_requested: false,
      sin_factura: true,
      document_type: null,
      document_number_masked: null,
      complement_set: false,
      legal_name_masked: null,
      invoice_email_masked: null,
      nit_verification: b.nitVerification,
      exception_approved: false,
    };
  return {
    invoice_requested: true,
    sin_factura: false,
    document_type: b.documentType === null ? null : documentTypeName(b.documentType),
    document_number_masked: b.documentNumber === null ? null : maskDocumentNumber(b.documentNumber),
    complement_set: b.complement !== null,
    legal_name_masked: b.legalName === null ? null : maskLegalName(b.legalName),
    invoice_email_masked: b.invoiceEmail ? maskEmail(b.invoiceEmail) : null,
    nit_verification: b.nitVerification,
    exception_approved: b.exceptionCode === 1,
  };
}
