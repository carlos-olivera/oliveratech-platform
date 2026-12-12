import type { Channel } from '../domain/model.js';

/**
 * Owner alert sent when a customer reaches the payment step (the order went to `charge_issued` with a QR).
 * Contains customer PII by design (it goes to the owner's own endpoint): never logged.
 */
export interface PaymentAlertPayload {
  event: 'charge_issued';
  occurred_at: string;
  order_id: string;
  charge_id: string;
  quote_id: string;
  /** Lead channel, or `portal` when the QR was generated from "Mi cuenta". */
  channel: Channel | 'portal' | null;
  customer: { name: string | null; email: string | null; phone: string | null };
  billing: {
    invoice_requested: boolean | null;
    legal_name: string | null;
    document_type: string | null;
    document_number: string | null;
    complement: string | null;
  };
  domain: string | null;
  product: { product_type: string; sku: string; plan: string | null; operation: 'new' | 'renewal' };
  users: number;
  term_months: number | null;
  amount: number;
  amount_minor: number;
  amount_display: string;
  currency: string;
  qr_expires_at: string | null;
  portal_url: string | null;
  /** True with the fake payment provider or the payment gateway provider's sandbox. */
  test: boolean;
}

/** Outbound alert port. Implementations never throw; the outcome is for logs and tests only. */
export interface PaymentAlertSender {
  send(payload: PaymentAlertPayload): Promise<{ ok: boolean; status: string }>;
}
