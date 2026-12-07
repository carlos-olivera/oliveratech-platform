-- 006_invoice_billing_identity.sql — ADDITIVE ONLY (001–005 are frozen): owner decisions of 6 Dec 2026 on
-- customer accounts. No existing column is dropped and no existing row is rewritten. Re-runnable
-- (IF NOT EXISTS / DROP … IF EXISTS).

-- ---------------------------------------------------------------- billing identity on invoices/receipts
-- Snapshot of the razón social and NIT the document was issued to: receipts at the first verified payment,
-- SIAT invoices when recorded, or backfilled once the board records them (only where still null). Subject
-- erasure pseudonymizes the customer row but keeps these columns: invoice/receipt rows and stored PDFs are
-- kept for about 5 years from issued_on (TAX_INVOICE_RETENTION_YEARS, to be confirmed with a lawyer).
-- Nothing deletes them automatically.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS legal_name text;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS nit text;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_legal_name_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_legal_name_check
  CHECK (legal_name IS NULL OR char_length(legal_name) BETWEEN 1 AND 200);
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_nit_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_nit_check
  CHECK (nit IS NULL OR nit ~ '^[0-9]{5,20}$');

-- ---------------------------------------------------------------- portal sessions always have a contact
-- There is no domain-wide (Google hosted-domain) sign-in any more: a new session must name the contact
-- that authenticated. NOT VALID: existing rows are not checked or rewritten; a legacy contact-less
-- session can still be revoked (the application revokes it on its next use) and is then purged.
ALTER TABLE customer_sessions DROP CONSTRAINT IF EXISTS customer_sessions_contact_required;
ALTER TABLE customer_sessions ADD CONSTRAINT customer_sessions_contact_required
  CHECK (contact_id IS NOT NULL OR revoked_at IS NOT NULL) NOT VALID;
