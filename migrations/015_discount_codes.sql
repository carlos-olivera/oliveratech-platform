-- 015_discount_codes.sql — ADDITIVE ONLY (depends on 001). One-time discount codes (owner request, 16 Dec 2026): a
-- code is created by the owner (admin endpoint), bound to ONE purchase shape (product + plan SKU + term + seats, exact
-- match) and replaces the quote total by a fixed final amount in BOB centavos (VAT included, like every price). It is
-- applied by the agent BEFORE the QR (apply_discount_code), reserved for that order atomically, marked used only by
-- the verified payment, and released when the order/charge ends first. Re-runnable.
--
-- The code value is stored normalized (trim + uppercase, alphanumeric only). It is visible to admins only (this table
-- and the admin endpoint): never logged, audited by value or sent to analytics.
CREATE TABLE IF NOT EXISTS discount_codes (
  id                  text PRIMARY KEY,
  code                text NOT NULL CHECK (code ~ '^[A-Z0-9]{3,64}$'),
  product_type        text NOT NULL,
  plan_sku            text NOT NULL,
  term_months         integer NOT NULL CHECK (term_months BETWEEN 1 AND 60),
  seats               integer NOT NULL CHECK (seats BETWEEN 1 AND 10000),
  -- Fixed final total of the purchase, VAT included (same representation as quotes.amount_minor). Need not split by
  -- the seats (the invoice then has two lines: base and base + 1 centavo); at least 1 centavo per seat.
  final_amount_minor  bigint NOT NULL CHECK (final_amount_minor >= seats),
  currency            char(3) NOT NULL CHECK (currency = 'BOB'),
  status              text NOT NULL CHECK (status IN ('active','reserved','used','disabled')),
  reserved_order_id   text REFERENCES orders(id),
  reserved_quote_id   text REFERENCES quotes(id),
  reserved_at         timestamptz,
  used_order_id       text REFERENCES orders(id),
  used_at             timestamptz,
  disabled_at         timestamptz,
  note                text CHECK (note IS NULL OR char_length(note) <= 500),
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  -- A reservation exists exactly while the code is reserved (order + quote + time together).
  CHECK ((status = 'reserved') = (reserved_order_id IS NOT NULL)),
  CHECK ((reserved_order_id IS NULL) = (reserved_quote_id IS NULL)),
  CHECK ((reserved_order_id IS NULL) = (reserved_at IS NULL)),
  -- Used = consumed by exactly one paid order, forever.
  CHECK ((status = 'used') = (used_order_id IS NOT NULL)),
  CHECK ((used_order_id IS NULL) = (used_at IS NULL)),
  CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);
-- One row per normalized code (case-insensitive by construction: stored uppercase).
CREATE UNIQUE INDEX IF NOT EXISTS discount_codes_code_uidx ON discount_codes (code);
CREATE INDEX IF NOT EXISTS discount_codes_status_idx ON discount_codes (status, created_at DESC);
-- At most one live reservation per order (one code per purchase).
CREATE UNIQUE INDEX IF NOT EXISTS discount_codes_reserved_order_uidx ON discount_codes (reserved_order_id)
  WHERE reserved_order_id IS NOT NULL;

-- Audit trail (append-only): created, reserved, released (reason), used, disabled, rejected attempts (never the
-- attempted value), use_conflict (a payment for an order whose code was taken meanwhile; the charged amount stands).
-- conversation_key_hash = sha256 of the web conversation id (rate limit of failed attempts), never the id itself.
CREATE TABLE IF NOT EXISTS discount_code_events (
  id                     text PRIMARY KEY,
  code_id                text REFERENCES discount_codes(id),
  kind                   text NOT NULL CHECK (kind IN ('created','reserved','released','used','disabled','rejected','use_conflict')),
  order_id               text,
  lead_id                text,
  conversation_key_hash  char(64),
  reason                 text CHECK (reason IS NULL OR char_length(reason) <= 120),
  actor                  text NOT NULL,
  at                     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS discount_code_events_code_idx ON discount_code_events (code_id, at);
-- Failed-attempt counters (per order, per lead, per conversation).
CREATE INDEX IF NOT EXISTS discount_code_events_order_idx ON discount_code_events (order_id, kind, at);
CREATE INDEX IF NOT EXISTS discount_code_events_lead_idx ON discount_code_events (lead_id, kind, at);
CREATE INDEX IF NOT EXISTS discount_code_events_conv_idx ON discount_code_events (conversation_key_hash, kind, at);

CREATE OR REPLACE FUNCTION discount_code_events_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'discount_code_events is append-only';
END;
$$;
DROP TRIGGER IF EXISTS discount_code_events_no_update_delete ON discount_code_events;
CREATE TRIGGER discount_code_events_no_update_delete BEFORE UPDATE OR DELETE ON discount_code_events
  FOR EACH ROW EXECUTE FUNCTION discount_code_events_reject_mutation();

-- The quote carries the applied code: amount_minor becomes the fixed final total (what the QR charges, the webhook
-- checks, the invoice and the ledger use) and original_amount_minor keeps the price-table total. Changed only while
-- the quote has no charge (code + row lock), restored when the code is removed or released before any charge.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS discount_code_id text REFERENCES discount_codes(id);
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS original_amount_minor bigint;
ALTER TABLE quotes DROP CONSTRAINT IF EXISTS quotes_discount_pair_check;
ALTER TABLE quotes ADD CONSTRAINT quotes_discount_pair_check
  CHECK ((discount_code_id IS NULL) = (original_amount_minor IS NULL)
    AND (original_amount_minor IS NULL OR original_amount_minor > 0));
