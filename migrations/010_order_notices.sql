-- 010_order_notices.sql — ADDITIVE ONLY (depends on 001). Durable, exactly-once customer notices tied to an
-- order event (transactional outbox). Today one kind: `license_active`, written IN the transaction that makes
-- an order `active` (instant activation or finance release) and processed after the commit; a periodic sweep
-- retries rows left pending (crash after the commit, e-mail provider down). Holds ids, outcome reason codes
-- and timestamps only — no addresses, names or message text (docs/automatic-sale.md). Re-runnable.

CREATE TABLE IF NOT EXISTS order_notices (
  id               text PRIMARY KEY,
  order_id         text NOT NULL REFERENCES orders(id),
  kind             text NOT NULL CHECK (kind IN ('license_active')),
  status           text NOT NULL CHECK (status IN ('pending','processing','done','failed')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL,
  -- Lease of the worker processing the row (an expired lease is claimable again).
  locked_until     timestamptz,
  lock_token       text,
  -- Per-channel outcome reason codes (`sent`, `no_customer_email`, `template_not_approved`, …); NULL = to do.
  email_outcome    text CHECK (email_outcome IS NULL OR char_length(email_outcome) <= 80),
  whatsapp_outcome text CHECK (whatsapp_outcome IS NULL OR char_length(whatsapp_outcome) <= 80),
  last_error_code  text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL,
  completed_at     timestamptz
);
-- Exactly one notice of each kind per order (concurrent activations / replays insert nothing twice).
CREATE UNIQUE INDEX IF NOT EXISTS order_notices_once_uidx ON order_notices (order_id, kind);
CREATE INDEX IF NOT EXISTS order_notices_due_idx ON order_notices (next_attempt_at)
  WHERE status IN ('pending','processing');
