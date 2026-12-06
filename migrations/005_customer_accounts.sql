-- 005_customer_accounts.sql — ADDITIVE ONLY (001–004 are frozen and deployed): customers, contacts,
-- subscriptions, invoices/receipts, passwordless auth (OTP challenges, sessions), order → customer
-- application records and renewal reminders; customer-scoped handoff links and web-agent bindings.
-- No existing column is dropped and no existing row is rewritten. Re-runnable (IF NOT EXISTS / DROP … IF EXISTS).

-- ---------------------------------------------------------------- customers
-- Created by code at the first verified payment of a lead (one customer per origin lead). Legal name
-- and NIT (normalized digits) are filled by the board when known; both are business/personal data.
CREATE TABLE IF NOT EXISTS customers (
  id                     text PRIMARY KEY,
  legal_name             text CHECK (legal_name IS NULL OR char_length(legal_name) BETWEEN 1 AND 200),
  nit                    text CHECK (nit IS NULL OR nit ~ '^[0-9]{5,20}$'),
  primary_domain         text CHECK (primary_domain IS NULL OR char_length(primary_domain) BETWEEN 4 AND 253),
  lead_id                text NOT NULL UNIQUE REFERENCES leads(id),
  created_from_order_id  text NOT NULL REFERENCES orders(id),
  status                 text NOT NULL CHECK (status IN ('active','suspended','closed')),
  created_at             timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL,
  erased_at              timestamptz
);
-- Identity uniqueness when both are known.
CREATE UNIQUE INDEX IF NOT EXISTS customers_nit_domain_uidx ON customers (nit, primary_domain)
  WHERE nit IS NOT NULL AND primary_domain IS NOT NULL;

-- Contact points of a customer. Emails are stored lowercase. A contact is unverified until an OTP sent
-- to it was entered (or a Google sign-in proved it).
CREATE TABLE IF NOT EXISTS customer_contacts (
  id           text PRIMARY KEY,
  customer_id  text NOT NULL REFERENCES customers(id),
  kind         text NOT NULL CHECK (kind IN ('email','phone')),
  value        text NOT NULL CHECK (char_length(value) BETWEEN 3 AND 254),
  role         text NOT NULL CHECK (role IN ('admin','billing')),
  verified_at  timestamptz,
  created_at   timestamptz NOT NULL,
  removed_at   timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_contacts_active_uidx ON customer_contacts (customer_id, kind, value)
  WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS customer_contacts_value_idx ON customer_contacts (kind, value) WHERE removed_at IS NULL;

-- ---------------------------------------------------------------- subscriptions (never auto-renewed)
CREATE TABLE IF NOT EXISTS subscriptions (
  id                     text PRIMARY KEY,
  customer_id            text NOT NULL REFERENCES customers(id),
  domain                 text,
  product_type           text NOT NULL,
  product_sku            text NOT NULL,
  seats                  integer NOT NULL CHECK (seats > 0),
  term_months            integer NOT NULL CHECK (term_months > 0),
  starts_at              timestamptz NOT NULL,
  expires_at             timestamptz NOT NULL,
  vendor_order_ref       text CHECK (vendor_order_ref IS NULL OR char_length(vendor_order_ref) <= 120),
  auto_renew             boolean NOT NULL DEFAULT false CHECK (auto_renew = false),
  status                 text NOT NULL CHECK (status IN ('pending','active','suspended','cancelled')),
  created_from_order_id  text NOT NULL UNIQUE REFERENCES orders(id),
  last_renewal_order_id  text REFERENCES orders(id),
  created_at             timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL,
  CHECK (expires_at > starts_at)
);
CREATE INDEX IF NOT EXISTS subscriptions_customer_idx ON subscriptions (customer_id);
CREATE INDEX IF NOT EXISTS subscriptions_expiry_idx ON subscriptions (expires_at) WHERE status IN ('active','pending');
CREATE INDEX IF NOT EXISTS subscriptions_domain_idx ON subscriptions (domain) WHERE domain IS NOT NULL;

-- ---------------------------------------------------------------- invoices and receipts
-- `receipt`: payment receipt rendered from the verified charge (written by code at application time).
-- `invoice`: the tax invoice issued by humans in SIAT; number/CUF/document reference recorded by the board.
-- pdf_ref is an opaque storage key, never a URL or anything carrying credentials.
CREATE TABLE IF NOT EXISTS invoices (
  id           text PRIMARY KEY,
  customer_id  text NOT NULL REFERENCES customers(id),
  order_id     text NOT NULL REFERENCES orders(id),
  charge_id    text NOT NULL REFERENCES charges(id),
  kind         text NOT NULL CHECK (kind IN ('invoice','receipt')),
  siat_number  text CHECK (siat_number IS NULL OR siat_number ~ '^[0-9]{1,20}$'),
  cuf          text CHECK (cuf IS NULL OR cuf ~ '^[0-9A-Za-z]{10,100}$'),
  issued_on    date NOT NULL,
  pdf_ref      text CHECK (pdf_ref IS NULL OR pdf_ref ~ '^[A-Za-z0-9][A-Za-z0-9/_.-]{0,199}$'),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL,
  CHECK (kind = 'receipt' OR (siat_number IS NOT NULL AND cuf IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS invoices_charge_kind_uidx ON invoices (charge_id, kind);
CREATE INDEX IF NOT EXISTS invoices_customer_idx ON invoices (customer_id, issued_on DESC);

-- ---------------------------------------------------------------- order → customer application
-- Exactly-once record of what a paid order did to the customer's account (idempotency key = order id).
CREATE TABLE IF NOT EXISTS customer_order_links (
  order_id         text PRIMARY KEY REFERENCES orders(id),
  customer_id      text NOT NULL REFERENCES customers(id),
  subscription_id  text REFERENCES subscriptions(id),
  effect           text NOT NULL CHECK (effect IN ('customer_only','subscription_created','subscription_extended','held_for_review')),
  applied_at       timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_order_links_customer_idx ON customer_order_links (customer_id);

-- ---------------------------------------------------------------- passwordless auth
-- Email OTP challenges. Only HMAC(pepper, …) of the e-mail, the code and the client IP are stored.
-- At most one open challenge per e-mail: a new one invalidates earlier ones (same transaction).
CREATE TABLE IF NOT EXISTS auth_otp_challenges (
  id              text PRIMARY KEY,
  email_hash      char(64) NOT NULL,
  code_hash       char(64) NOT NULL,
  ip_hash         char(64),
  created_at      timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts    integer NOT NULL CHECK (max_attempts > 0),
  consumed_at     timestamptz,
  invalidated_at  timestamptz,
  CHECK (expires_at > created_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_otp_one_open_uidx ON auth_otp_challenges (email_hash)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS auth_otp_email_created_idx ON auth_otp_challenges (email_hash, created_at);
CREATE INDEX IF NOT EXISTS auth_otp_created_idx ON auth_otp_challenges (created_at);

-- Portal sessions. Only sha256(token) is stored; the token lives in the __Host- cookie.
CREATE TABLE IF NOT EXISTS customer_sessions (
  id              text PRIMARY KEY,
  token_hash      char(64) NOT NULL UNIQUE,
  customer_id     text NOT NULL REFERENCES customers(id),
  contact_id      text REFERENCES customer_contacts(id),
  method          text NOT NULL CHECK (method IN ('email_otp','google')),
  google_hd       text,
  created_at      timestamptz NOT NULL,
  last_seen_at    timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text,
  CHECK (expires_at > created_at),
  CHECK (contact_id IS NOT NULL OR google_hd IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS customer_sessions_customer_idx ON customer_sessions (customer_id);
CREATE INDEX IF NOT EXISTS customer_sessions_expires_idx ON customer_sessions (expires_at);

-- ---------------------------------------------------------------- outbox links and renewal reminders
-- Outbound messages addressed to a customer contact (e-mail) or about a subscription (reminders).
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS contact_id text REFERENCES customer_contacts(id);
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS subscription_id text REFERENCES subscriptions(id);

-- One row per subscription cycle (expires_at), milestone, channel and recipient: idempotency of the job.
CREATE TABLE IF NOT EXISTS renewal_reminders (
  id                text PRIMARY KEY,
  subscription_id   text NOT NULL REFERENCES subscriptions(id),
  cycle_expires_at  timestamptz NOT NULL,
  milestone_days    integer NOT NULL CHECK (milestone_days IN (30,15,7,1)),
  channel           text NOT NULL CHECK (channel IN ('email','whatsapp')),
  contact_id        text REFERENCES customer_contacts(id),
  outbox_id         text REFERENCES outbox(id),
  status            text NOT NULL CHECK (status IN ('queued','skipped')),
  reason            text,
  created_at        timestamptz NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS renewal_reminders_once_uidx
  ON renewal_reminders (subscription_id, cycle_expires_at, milestone_days, channel, (COALESCE(contact_id, '')));

-- ---------------------------------------------------------------- customer-scoped handoff (extends 004)
-- A handoff link is either for a WhatsApp thread (004) or for a customer opened from "Mi cuenta".
ALTER TABLE handoff_links ADD COLUMN IF NOT EXISTS customer_id text REFERENCES customers(id);
ALTER TABLE handoff_links ALTER COLUMN thread_id DROP NOT NULL;
ALTER TABLE handoff_links DROP CONSTRAINT IF EXISTS handoff_links_reason_check;
ALTER TABLE handoff_links ADD CONSTRAINT handoff_links_reason_check
  CHECK (reason IN ('quote','purchase','long_support','voice_note','other','account'));
ALTER TABLE handoff_links DROP CONSTRAINT IF EXISTS handoff_links_scope_check;
ALTER TABLE handoff_links ADD CONSTRAINT handoff_links_scope_check
  CHECK (thread_id IS NOT NULL OR customer_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS handoff_links_customer_idx ON handoff_links (customer_id, created_at)
  WHERE customer_id IS NOT NULL;

-- Web-agent conversation bound to a customer by a customer-scoped handoff: the agent's customer tools
-- act on this customer only.
ALTER TABLE web_conversation_links ADD COLUMN IF NOT EXISTS customer_id text REFERENCES customers(id);
