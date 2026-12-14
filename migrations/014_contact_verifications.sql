-- 014_contact_verifications.sql — ADDITIVE ONLY (depends on 001, 011). Contact verification (owner rule, 14 Dec 2026):
-- an e-mail is always proven by a one-time code before it is used (quote, purchase contact, invoice e-mail, QR); a
-- mobile typed in the web chat too; only the WhatsApp sender's own number is trusted as is. Re-runnable.
--
-- One-time codes: HMACs only (never the code, the address or the conversation id), bound to the lead AND the
-- conversation (X-Correlation-Id, else the agent identity). `verified_until` bounds how long a proven address can be
-- used in that conversation. Rows are deleted with the lead (erasure) and by the privacy purge once both the code and
-- the proof ended.
CREATE TABLE IF NOT EXISTS contact_verifications (
  id                     text PRIMARY KEY,
  lead_id                text NOT NULL REFERENCES leads(id),
  conversation_key_hash  char(64) NOT NULL,
  channel                text NOT NULL CHECK (channel IN ('email','phone')),
  value_hash             char(64) NOT NULL,
  code_hash              char(64) NOT NULL,
  created_at             timestamptz NOT NULL,
  expires_at             timestamptz NOT NULL,
  attempts               integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts           integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
  verified_at            timestamptz,
  verified_until         timestamptz,
  invalidated_at         timestamptz,
  CHECK ((verified_at IS NULL) = (verified_until IS NULL))
);
-- The conversation's codes of a lead (latest pending, live verifications).
CREATE INDEX IF NOT EXISTS contact_verifications_conv_idx
  ON contact_verifications (lead_id, conversation_key_hash, channel, created_at DESC);
-- Per-address send limit and the daily wrong-code brake.
CREATE INDEX IF NOT EXISTS contact_verifications_value_idx
  ON contact_verifications (channel, value_hash, created_at DESC);
-- Per-conversation send limit.
CREATE INDEX IF NOT EXISTS contact_verifications_conv_created_idx
  ON contact_verifications (conversation_key_hash, created_at DESC);
-- Purge.
CREATE INDEX IF NOT EXISTS contact_verifications_expires_idx ON contact_verifications (expires_at);
-- At most one open code per lead, conversation and channel (a new code supersedes the previous one).
CREATE UNIQUE INDEX IF NOT EXISTS contact_verifications_one_open_uidx
  ON contact_verifications (lead_id, conversation_key_hash, channel)
  WHERE verified_at IS NULL AND invalidated_at IS NULL;

-- When the purchase contact was proven (NULL = not verified; issue_charge refuses). The lead's own WhatsApp number
-- (phone_source 'whatsapp') is stamped when recorded: WhatsApp already proved it.
ALTER TABLE order_contacts ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
ALTER TABLE order_contacts ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz;
