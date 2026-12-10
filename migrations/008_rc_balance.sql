-- 008_rc_balance.sql — ADDITIVE ONLY (001–006 are frozen; 007 is reserved by another branch and this file
-- does not depend on it). Wholesaler (reseller provider) balance gate: reservations, pending-balance orders,
-- SLA, alert throttling and an append-only reseller provider ledger. Inert while OT_RC_ENABLED=false (no rows
-- are written). Re-runnable (IF NOT EXISTS / DROP … IF EXISTS / CREATE OR REPLACE).
-- Amounts are minor units of the reseller provider ACCOUNT currency (OT_RC_ACCOUNT_CURRENCY, e.g. BOB),
-- recorded per row in `currency` as they were at the time (never restated).

-- ---------------------------------------------------------------- order state `awaiting_balance`
-- Paid order waiting for the wholesaler balance (paid | data_confirmed → awaiting_balance → provisioning).
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_state_check;
ALTER TABLE orders ADD CONSTRAINT orders_state_check
  CHECK (state IN ('draft','quoted','charge_issued','paid','data_confirmed','provisioning','active','failed',
                   'awaiting_human','awaiting_balance','expired','cancelled'));

-- ---------------------------------------------------------------- serialization point
-- One row. Every reservation, activation claim, release run and caps/FX change locks it (SELECT … FOR
-- UPDATE) so two concurrent quotes can never both reserve the last centavos of the balance.
CREATE TABLE IF NOT EXISTS rc_balance_state (
  id          smallint PRIMARY KEY CHECK (id = 1),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO rc_balance_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------- per-order gate decision
CREATE TABLE IF NOT EXISTS rc_order_gates (
  order_id            text PRIMARY KEY REFERENCES orders(id),
  mode                text NOT NULL CHECK (mode IN ('reserved','pending_balance')),
  currency            text NOT NULL CHECK (char_length(currency) = 3),
  cost_minor          bigint NOT NULL CHECK (cost_minor >= 0),
  required_minor      bigint NOT NULL CHECK (required_minor >= cost_minor),
  cost_source         text NOT NULL CHECK (cost_source IN ('cost_table','fallback_quote')),
  eta                 text CHECK (eta IS NULL OR eta IN ('within_business_hours','next_business_day')),
  notice_accepted_at  timestamptz,
  paid_at             timestamptz,
  sla_due_at          timestamptz,
  awaiting_since      timestamptz,
  sla_breached_at     timestamptz,
  activated_at        timestamptz,
  -- Set when the gate stops counting toward the daily cap (reservation released/expired, order lapsed).
  released_at         timestamptz,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS rc_order_gates_day_idx ON rc_order_gates (created_at) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS rc_order_gates_sla_idx ON rc_order_gates (sla_due_at)
  WHERE sla_breached_at IS NULL AND sla_due_at IS NOT NULL;

-- ---------------------------------------------- reservations of the reseller provider balance
CREATE TABLE IF NOT EXISTS rc_reservations (
  id                text PRIMARY KEY,
  order_id          text NOT NULL UNIQUE REFERENCES orders(id),
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  status            text NOT NULL CHECK (status IN ('active','consumed','released','expired')),
  -- NULL = pinned (order paid): consumed or released by the activation, never expired.
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS rc_reservations_active_idx ON rc_reservations (expires_at) WHERE status = 'active';

-- ---------------------------------------------------------------- alert throttling (at most once per window)
CREATE TABLE IF NOT EXISTS rc_alert_state (
  kind          text PRIMARY KEY CHECK (kind IN ('balance_low','proxy_missing','fx_stale','autorenew_on')),
  last_sent_at  timestamptz NOT NULL
);

-- ---------------------------------------- reseller provider ledger (append-only, reconciliation)
-- Amounts in `currency` minor units. `detail` holds a reason code / source tag only (no PII, no reseller
-- provider payload).
CREATE TABLE IF NOT EXISTS rc_ledger (
  id                        text PRIMARY KEY,
  -- Insertion order (entries of one activation share a timestamp).
  seq                       bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  order_id                  text REFERENCES orders(id),
  kind                      text NOT NULL CHECK (kind IN ('reservation','reservation_release','rc_order_attempt',
                                                          'rc_debit','rc_debit_failed','balance_snapshot',
                                                          'manual_adjustment')),
  currency                  text NOT NULL CHECK (char_length(currency) = 3),
  amount_minor              bigint NOT NULL,
  rc_order_id               text CHECK (rc_order_id IS NULL OR char_length(rc_order_id) BETWEEN 1 AND 64),
  balance_before_minor      bigint,
  balance_after_minor       bigint,
  detail                    text CHECK (detail IS NULL OR char_length(detail) <= 120),
  created_by                text NOT NULL,
  created_at                timestamptz NOT NULL
);
-- Double-buy guard: the intent row is written BEFORE calling the reseller provider, at most once per order.
CREATE UNIQUE INDEX IF NOT EXISTS rc_ledger_attempt_once_uidx ON rc_ledger (order_id) WHERE kind = 'rc_order_attempt';
CREATE UNIQUE INDEX IF NOT EXISTS rc_ledger_debit_once_uidx ON rc_ledger (order_id) WHERE kind = 'rc_debit';
CREATE INDEX IF NOT EXISTS rc_ledger_order_idx ON rc_ledger (order_id);
CREATE INDEX IF NOT EXISTS rc_ledger_created_idx ON rc_ledger (created_at);

CREATE OR REPLACE FUNCTION rc_ledger_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rc_ledger is append-only: % is not allowed (append a manual_adjustment instead)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;
DROP TRIGGER IF EXISTS rc_ledger_no_update_delete ON rc_ledger;
CREATE TRIGGER rc_ledger_no_update_delete BEFORE UPDATE OR DELETE ON rc_ledger
  FOR EACH ROW EXECUTE FUNCTION rc_ledger_reject_mutation();
DROP TRIGGER IF EXISTS rc_ledger_no_truncate ON rc_ledger;
CREATE TRIGGER rc_ledger_no_truncate BEFORE TRUNCATE ON rc_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION rc_ledger_reject_mutation();
