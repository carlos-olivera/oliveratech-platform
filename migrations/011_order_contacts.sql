-- 011_order_contacts.sql — ADDITIVE ONLY (depends on 001). Contact details of a purchase, captured and read back
-- to the customer BEFORE the QR (set_contact_details) so the payment confirmation and the licence-active notice
-- reach a mailbox/phone that exists today (the admin e-mail on a new domain does not exist until activation).
-- PII: e-mail and phone are erased with the lead (privacy erasure) and purged after the retention window; never
-- logged, audited or sent to analytics. Plus: lookup indexes for find_my_order (domain, QR link, order reference),
-- the one-time lookup codes (HMACs only), the origin of customer contacts (order_contact) and the ledger kind of
-- extra payments to refund. Not deployed before these additions (folded into 011). Re-runnable.

CREATE TABLE IF NOT EXISTS order_contacts (
  order_id      text PRIMARY KEY REFERENCES orders(id),
  -- Normalized (lowercase) e-mail the customer already uses; never on the order's new domain (checked by code).
  email         text CHECK (email IS NULL OR char_length(email) BETWEEN 3 AND 254),
  -- E.164: '+' and 7–15 digits.
  phone         text CHECK (phone IS NULL OR phone ~ '^\+[0-9]{7,15}$'),
  -- 'whatsapp' = the lead's WhatsApp number confirmed by the customer; 'customer' = typed by the customer.
  phone_source  text CHECK (phone_source IS NULL OR phone_source IN ('whatsapp','customer')),
  confirmed_at  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  CHECK ((phone IS NULL) = (phone_source IS NULL))
);
-- Retention purge (deleteUpdatedBefore).
CREATE INDEX IF NOT EXISTS order_contacts_updated_idx ON order_contacts (updated_at);

-- find_my_order by domain: most recent order of a (normalized) domain inside the lookup window.
CREATE INDEX IF NOT EXISTS orders_domain_recent_idx ON orders ((lower(facts->>'domain')), created_at DESC);

-- find_my_order by QR link: page or image URL with a trailing '.png' removed (same key as the code).
CREATE INDEX IF NOT EXISTS charges_qr_page_key_idx ON charges ((regexp_replace(qr->>'pageUrl', '\.png$', '')));
CREATE INDEX IF NOT EXISTS charges_qr_image_key_idx ON charges ((regexp_replace(qr->>'imageUrl', '\.png$', '')));

-- Origin of a customer contact: 'order_contact' = the contact e-mail/mobile read back and confirmed before the QR
-- (seeded into the account after payment). Renewal reminders and order notices use it without an OTP.
ALTER TABLE customer_contacts ADD COLUMN IF NOT EXISTS source text
  CHECK (source IS NULL OR source IN ('order_contact'));

-- Extra payments (refund due): a verified REAL extra payment — a second provider payment of an already-paid charge,
-- a payment of a charge whose order was already paid by another charge, or a payment for a cancelled order — is
-- recorded as its own ledger kind (never order revenue, no invoice) and handled by a person (refund case).
ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_kind_check;
ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_kind_check
  CHECK (kind IN ('payment_received','extra_payment_received','settlement_reported','reversal'));
-- Exactly once per (provider, charge, payment reference): a redelivered extra-payment event is idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_extra_payment_once_uidx ON ledger_entries
  ((refs->>'paymentProvider'), (refs->>'chargeId'), (refs->>'paymentRef')) WHERE kind = 'extra_payment_received';

-- find_my_order by the visible order reference (last 12 characters of the order id, customerOrderRef).
CREATE INDEX IF NOT EXISTS orders_ref_idx ON orders ((right(id, 12)), created_at DESC);

-- send_order_lookup_code: the order of a contact e-mail.
CREATE INDEX IF NOT EXISTS order_contacts_email_idx ON order_contacts (email) WHERE email IS NOT NULL;

-- One-time codes of find_my_order (customer who only remembers the contact e-mail). HMACs only: never the code,
-- the e-mail or the conversation id. Bound to the conversation and the order; 10 minutes; 5 attempts. Expired
-- rows are deleted by the privacy purge job; erasing the lead deletes the codes of its orders.
CREATE TABLE IF NOT EXISTS order_lookup_codes (
  id                     text PRIMARY KEY,
  order_id               text NOT NULL REFERENCES orders(id),
  conversation_key_hash  char(64) NOT NULL,
  code_hash              char(64) NOT NULL,
  expires_at             timestamptz NOT NULL,
  attempts               integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  consumed_at            timestamptz,
  created_at             timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS order_lookup_codes_conv_idx ON order_lookup_codes (conversation_key_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS order_lookup_codes_expires_idx ON order_lookup_codes (expires_at);
