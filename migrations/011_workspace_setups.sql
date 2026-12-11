-- 011_workspace_setups.sql — ADDITIVE ONLY (depends on 001). Google Workspace admin setup after the reseller
-- provider order (docs/workspace-admin-setup.md), behind OT_RC_ADMIN_SETUP_ENABLED. One row per order, its own
-- status (the order state keeps its meaning): admin_pending → admin_created → awaiting_domain_verification →
-- active, plus failed. Holds ids, reason codes, provider status codes and timestamps only — no names, e-mail
-- addresses, provider messages or passwords (the admin names live in the order confirmation, erased with the
-- subject). Re-runnable.

CREATE TABLE IF NOT EXISTS workspace_setups (
  order_id                text PRIMARY KEY REFERENCES orders(id),
  rc_order_id             text NOT NULL CHECK (char_length(rc_order_id) BETWEEN 1 AND 64),
  status                  text NOT NULL CHECK (status IN
                            ('admin_pending','admin_created','awaiting_domain_verification','active','failed')),
  -- Admin-add attempts (incremented when claimed) and account-created notice attempts.
  attempts                integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  notice_attempts         integer NOT NULL DEFAULT 0 CHECK (notice_attempts >= 0),
  next_attempt_at         timestamptz,
  -- Lease of the worker processing the row (an expired lease is claimable again).
  locked_until            timestamptz,
  lock_token              text,
  last_error_code         text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 80),
  -- Read back from the reseller provider order details (currentstatus / orderstatus codes).
  provider_currentstatus  text CHECK (provider_currentstatus IS NULL OR char_length(provider_currentstatus) <= 80),
  provider_orderstatus    text CHECK (provider_orderstatus IS NULL OR char_length(provider_orderstatus) <= 80),
  admin_created_at        timestamptz,
  notice_sent_at          timestamptz,
  reminder_24h_sent_at    timestamptz,
  reminder_72h_sent_at    timestamptz,
  escalated_at            timestamptz,
  dns_txt_found_at        timestamptz,
  dns_mx_found_at         timestamptz,
  created_at              timestamptz NOT NULL,
  updated_at              timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_setups_due_idx ON workspace_setups (next_attempt_at)
  WHERE status IN ('admin_pending','admin_created');
CREATE INDEX IF NOT EXISTS workspace_setups_domain_idx ON workspace_setups (notice_sent_at)
  WHERE status = 'awaiting_domain_verification';
