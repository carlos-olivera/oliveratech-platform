-- 009_rc_limits.sql — ADDITIVE ONLY (depends on 008; 007 is reserved by another branch). DB-backed,
-- audited reseller provider purchase caps (USD, business policy) and the USD→account-currency FX rate used to
-- convert them (docs/reseller-provider-balance.md §13). Re-runnable (IF NOT EXISTS / DROP … IF EXISTS /
-- CREATE OR REPLACE / ON CONFLICT DO NOTHING). Without a `rc_limits` row the env defaults apply.

-- ---------------------------------------------------------------- append-only audit (caps and FX)
-- One row per real change (dry runs are never stored). `request_id` is the idempotency key: the same
-- request replays the original result, a different payload under the same id is refused (409).
CREATE TABLE IF NOT EXISTS rc_admin_audit (
  id               text PRIMARY KEY,
  -- Insertion order (several rows may share a timestamp).
  seq              bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  request_id       text NOT NULL UNIQUE CHECK (char_length(request_id) BETWEEN 1 AND 100),
  kind             text NOT NULL CHECK (kind IN ('limits','fx_rate','limits_revert_expired')),
  -- Caps: {"currency":"USD","max_order_usd":"100.00",…}; FX: {"pair":"USD/BOB","rate":"10.00",…}.
  old_value        jsonb,
  new_value        jsonb NOT NULL,
  forced           boolean NOT NULL DEFAULT false,
  effective_until  timestamptz,
  requested_by     text NOT NULL CHECK (char_length(requested_by) BETWEEN 1 AND 120),
  reason           text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  actor            text NOT NULL CHECK (actor IN ('admin_endpoint','cli','migration','system')),
  -- sha256 of the normalized request (replay detection); NULL for migration/system rows.
  request_hash     text CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$'),
  created_at       timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS rc_admin_audit_kind_idx ON rc_admin_audit (kind, seq DESC);

CREATE OR REPLACE FUNCTION rc_admin_audit_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rc_admin_audit is append-only: % is not allowed (record a new change instead)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;
DROP TRIGGER IF EXISTS rc_admin_audit_no_update_delete ON rc_admin_audit;
CREATE TRIGGER rc_admin_audit_no_update_delete BEFORE UPDATE OR DELETE ON rc_admin_audit
  FOR EACH ROW EXECUTE FUNCTION rc_admin_audit_reject_mutation();
DROP TRIGGER IF EXISTS rc_admin_audit_no_truncate ON rc_admin_audit;
CREATE TRIGGER rc_admin_audit_no_truncate BEFORE TRUNCATE ON rc_admin_audit
  FOR EACH STATEMENT EXECUTE FUNCTION rc_admin_audit_reject_mutation();

-- ---------------------------------------------------------------- current caps (USD minor units)
-- Single row. A temporary raise keeps the permanent values in previous_*; once effective_until passes the
-- next read restores them (one `limits_revert_expired` audit row). Ceilings (env) clamp reads.
CREATE TABLE IF NOT EXISTS rc_limits (
  id                       smallint PRIMARY KEY CHECK (id = 1),
  max_order_usd_minor      bigint NOT NULL CHECK (max_order_usd_minor > 0),
  max_day_usd_minor        bigint NOT NULL CHECK (max_day_usd_minor > 0),
  effective_until          timestamptz,
  previous_order_usd_minor bigint CHECK (previous_order_usd_minor IS NULL OR previous_order_usd_minor > 0),
  previous_day_usd_minor   bigint CHECK (previous_day_usd_minor IS NULL OR previous_day_usd_minor > 0),
  updated_at               timestamptz NOT NULL,
  audit_id                 text NOT NULL REFERENCES rc_admin_audit(id),
  CONSTRAINT rc_limits_order_le_day CHECK (max_order_usd_minor <= max_day_usd_minor),
  CONSTRAINT rc_limits_previous_pair CHECK (
    (effective_until IS NULL AND previous_order_usd_minor IS NULL AND previous_day_usd_minor IS NULL) OR
    (effective_until IS NOT NULL AND previous_order_usd_minor IS NOT NULL AND previous_day_usd_minor IS NOT NULL
     AND previous_order_usd_minor <= previous_day_usd_minor))
);

-- ---------------------------------------------------------------- current FX rate (USD → account currency)
CREATE TABLE IF NOT EXISTS rc_fx_rate (
  pair        text PRIMARY KEY CHECK (pair ~ '^USD/[A-Z]{3}$'),
  rate        numeric(12,6) NOT NULL CHECK (rate > 0),
  source_url  text NOT NULL CHECK (char_length(source_url) BETWEEN 9 AND 300 AND source_url LIKE 'https://%'),
  rate_date   date NOT NULL,
  updated_at  timestamptz NOT NULL,
  audit_id    text NOT NULL REFERENCES rc_admin_audit(id)
);

-- ---------------------------------------------------------------- seed: official BCB rate of 2026-12-10
-- Banco Central de Bolivia: Bs 10.00 per USD. Used only when the account currency is BOB; idempotent.
INSERT INTO rc_admin_audit (id, request_id, kind, old_value, new_value, forced, effective_until, requested_by,
                            reason, actor, request_hash, created_at)
VALUES ('rcadm_seed_fx_usd_bob', 'seed:fx_rate:USD/BOB:2026-12-10', 'fx_rate', NULL,
        '{"pair":"USD/BOB","rate":"10.00","source":"Banco Central de Bolivia","source_url":"https://www.bcb.gob.bo/","rate_date":"2026-12-10"}'::jsonb,
        false, NULL, 'seed', 'initial BCB rate', 'migration', NULL, now())
ON CONFLICT DO NOTHING;
INSERT INTO rc_fx_rate (pair, rate, source_url, rate_date, updated_at, audit_id)
VALUES ('USD/BOB', 10.000000, 'https://www.bcb.gob.bo/', DATE '2026-12-10', now(), 'rcadm_seed_fx_usd_bob')
ON CONFLICT DO NOTHING;
