-- 007_siat_invoicing.sql — ADDITIVE ONLY (001–006 are frozen): automatic SIAT tax invoicing at payment.
-- Billing identity per order, the invoice-job outbox (written in the payment transaction), fiscal
-- documents (PDF/XML) in the database, and new SIAT columns on `invoices` and `outbox`.
-- `invoices.legal_name` and `invoices.nit` were added in 006_invoice_billing_identity.sql and are not
-- redefined here; issuance writes them from the billing identity (NIT only when document type is NIT).
-- No existing column is dropped and no existing row is rewritten. Re-runnable (IF NOT EXISTS / OR REPLACE).

-- ---------------------------------------------------------------- billing identity (who the invoice is for)
-- One row per order, captured before the QR. Part of the fiscal record: kept on data-subject erasure.
-- document_type: SIAT catalogue (1 CI, 2 CEX, 3 PAS, 4 OD, 5 NIT). Anonymous buyers (only up to the
-- nominativity threshold, enforced by code): legal name 'S/N', number '0'. 99002/99003 are SIN-reserved.
CREATE TABLE IF NOT EXISTS billing_identities (
  order_id               text PRIMARY KEY REFERENCES orders(id),
  document_type          smallint NOT NULL CHECK (document_type BETWEEN 1 AND 5),
  document_number        text NOT NULL CHECK (document_number ~ '^[0-9A-Z-]{1,20}$'
                                              AND document_number NOT IN ('99002','99003')),
  complement             text CHECK (complement IS NULL OR (complement ~ '^[0-9A-Z]{1,5}$' AND document_type = 1)),
  legal_name             text NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 200),
  invoice_email          text CHECK (invoice_email IS NULL OR char_length(invoice_email) BETWEEN 3 AND 254),
  anonymous              boolean NOT NULL DEFAULT false,
  nit_verification       text NOT NULL DEFAULT 'not_checked'
                         CHECK (nit_verification IN ('not_checked','valid','invalid','unavailable')),
  exception_code         smallint NOT NULL DEFAULT 0 CHECK (exception_code IN (0,1)),
  exception_approved_by  text,
  source                 text NOT NULL CHECK (source IN ('agent','portal','board','customer_record')),
  set_by                 text NOT NULL,
  created_at             timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL,
  CHECK (NOT anonymous OR (document_number = '0' AND legal_name = 'S/N')),
  CHECK (anonymous OR document_number <> '0'),
  CHECK (exception_code = 0 OR exception_approved_by IS NOT NULL)
);

-- ---------------------------------------------------------------- invoice jobs (transactional outbox)
-- Inserted in the SAME transaction that records the verified payment (seq 0, idempotency key = charge id).
-- A re-issue after a void (board CLI only) is seq n with key '<charge>-r<n>'. Workers claim rows with
-- FOR UPDATE SKIP LOCKED and a lease (locked_until + lock_token).
CREATE TABLE IF NOT EXISTS invoice_jobs (
  id                 text PRIMARY KEY,
  charge_id          text NOT NULL REFERENCES charges(id),
  order_id           text NOT NULL REFERENCES orders(id),
  seq                integer NOT NULL DEFAULT 0 CHECK (seq >= 0),
  idempotency_key    text NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 8 AND 100),
  status             text NOT NULL CHECK (status IN ('queued','issuing','validated','contingency','rejected','failed_retryable','cancelled')),
  attempts           integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at    timestamptz NOT NULL,
  locked_until       timestamptz,
  lock_token         text,
  paid_at            timestamptz NOT NULL,
  last_error_code    text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 120),
  provider           text,
  provider_ref       text CHECK (provider_ref IS NULL OR char_length(provider_ref) <= 120),
  invoice_number     text CHECK (invoice_number IS NULL OR invoice_number ~ '^[0-9]{1,20}$'),
  cuf                text CHECK (cuf IS NULL OR cuf ~ '^[0-9A-Za-z]{10,100}$'),
  emission_type      text CHECK (emission_type IS NULL OR emission_type IN ('normal','contingency')),
  pdf_ref            text,
  xml_ref            text,
  pdf_sha256         char(64),
  xml_sha256         char(64),
  validated_at       timestamptz,
  contingency_at     timestamptz,
  escalated_at       timestamptz,
  escalation_reason  text CHECK (escalation_reason IS NULL OR char_length(escalation_reason) <= 120),
  email_queued_at    timestamptz,
  emailed_at         timestamptz,
  email_attempts     integer NOT NULL DEFAULT 0 CHECK (email_attempts >= 0),
  voided_at          timestamptz,
  void_reason_code   smallint,
  void_case_id       text,
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL,
  CHECK (status NOT IN ('validated','contingency') OR (cuf IS NOT NULL AND invoice_number IS NOT NULL))
);
-- At most one job per charge and sequence: a paid charge produces exactly one original job.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_jobs_charge_seq_uidx ON invoice_jobs (charge_id, seq);
-- At most one live (not voided, not rejected/cancelled) fiscal job per charge: no double invoice.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_jobs_one_live_uidx ON invoice_jobs (charge_id)
  WHERE voided_at IS NULL AND status NOT IN ('rejected','cancelled');
CREATE INDEX IF NOT EXISTS invoice_jobs_due_idx ON invoice_jobs (next_attempt_at)
  WHERE status IN ('queued','issuing','failed_retryable','contingency');

-- ---------------------------------------------------------------- fiscal documents (PDF + XML)
-- Stored in the database behind the DocumentStorage port; immutable, size-bounded, with sha256.
CREATE TABLE IF NOT EXISTS fiscal_documents (
  ref           text PRIMARY KEY CHECK (ref ~ '^fdoc_[A-Za-z0-9-]{1,80}$'),
  content_type  text NOT NULL CHECK (content_type IN ('application/pdf','application/xml')),
  size_bytes    integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  sha256        char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  body          bytea NOT NULL,
  created_at    timestamptz NOT NULL,
  CHECK (octet_length(body) = size_bytes)
);
CREATE OR REPLACE FUNCTION fiscal_documents_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'fiscal_documents is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS fiscal_documents_no_update ON fiscal_documents;
CREATE TRIGGER fiscal_documents_no_update BEFORE UPDATE OR DELETE ON fiscal_documents
  FOR EACH ROW EXECUTE FUNCTION fiscal_documents_immutable();

-- ---------------------------------------------------------------- invoices (005) + SIAT columns
-- The `invoice` row of a charge is its CURRENT fiscal document; every issued document (also voided ones)
-- stays in invoice_jobs. Manual invoices recorded with `record-invoice` keep these columns null.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS status text
  CHECK (status IS NULL OR status IN ('validated','contingency','voided','rejected'));
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS provider text;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS provider_ref text
  CHECK (provider_ref IS NULL OR char_length(provider_ref) <= 120);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS emission_type text
  CHECK (emission_type IS NULL OR emission_type IN ('normal','contingency'));
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS xml_ref text
  CHECK (xml_ref IS NULL OR xml_ref ~ '^[A-Za-z0-9][A-Za-z0-9/_.-]{0,199}$');
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS pdf_sha256 char(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS xml_sha256 char(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS validated_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_reason_code smallint;
-- Case ids are kept as plain text: cases are deleted on data-subject erasure, fiscal rows are not.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_case_id text;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS job_id text REFERENCES invoice_jobs(id);

-- ---------------------------------------------------------------- outbox (delivery e-mail of an invoice job)
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS invoice_job_id text REFERENCES invoice_jobs(id);
CREATE INDEX IF NOT EXISTS outbox_invoice_job_idx ON outbox (invoice_job_id) WHERE invoice_job_id IS NOT NULL;
