-- 007_siat_invoicing.sql — ADDITIVE ONLY (001–006 are frozen): automatic SIAT tax invoicing at payment
-- through an invoicing provider reached by e-mail. Billing identity per order, the invoice-job outbox
-- (written in the payment transaction), fiscal documents (the provider's PDF) in the database, received
-- provider replies (inbound_emails, metadata only), webhook replay protection, and new columns on
-- `invoices` and `outbox`. `invoices.legal_name` and `invoices.nit` were added in
-- 006_invoice_billing_identity.sql and are not redefined here; issuance writes them from the billing
-- identity (NIT only when document type is NIT). No existing column is dropped and no existing row is
-- rewritten; one 005 CHECK is widened (below). Re-runnable (IF NOT EXISTS / OR REPLACE / DROP … IF EXISTS).

-- ---------------------------------------------------------------- billing identity (who the invoice is for)
-- One row per order, captured before the QR. Part of the fiscal record: kept on data-subject erasure.
-- document_type: SIAT catalogue (1 CI, 2 CEX, 3 PAS, 4 OD, 5 NIT). 99002/99003 are SIN-reserved.
-- invoice_requested = false is the customer's explicit "sin factura" choice (NIT/CI and razón social left
-- blank): no invoice is requested for the order, and the row then holds no document, name or e-mail.
CREATE TABLE IF NOT EXISTS billing_identities (
  order_id               text PRIMARY KEY REFERENCES orders(id),
  invoice_requested      boolean NOT NULL DEFAULT true,
  document_type          smallint CHECK (document_type BETWEEN 1 AND 5),
  document_number        text CHECK (document_number ~ '^[0-9A-Z-]{1,20}$'
                                     AND document_number NOT IN ('99002','99003')
                                     AND document_number !~ '^0+$'),
  complement             text CHECK (complement IS NULL OR (complement ~ '^[0-9A-Z]{1,5}$' AND document_type = 1)),
  legal_name             text CHECK (char_length(legal_name) BETWEEN 1 AND 200),
  invoice_email          text CHECK (invoice_email IS NULL OR char_length(invoice_email) BETWEEN 3 AND 254),
  nit_verification       text NOT NULL DEFAULT 'not_checked'
                         CHECK (nit_verification IN ('not_checked','valid','invalid','unavailable')),
  exception_code         smallint NOT NULL DEFAULT 0 CHECK (exception_code IN (0,1)),
  exception_approved_by  text,
  source                 text NOT NULL CHECK (source IN ('agent','portal','board','customer_record')),
  set_by                 text NOT NULL,
  created_at             timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL,
  -- Complete identity, or "sin factura" with nothing fiscal stored (document/name nullable only then).
  CHECK (
    (invoice_requested AND document_type IS NOT NULL AND document_number IS NOT NULL AND legal_name IS NOT NULL)
    OR (NOT invoice_requested AND document_type IS NULL AND document_number IS NULL AND complement IS NULL
        AND legal_name IS NULL AND invoice_email IS NULL AND nit_verification = 'not_checked'
        AND exception_code = 0)
  ),
  CHECK (exception_code = 0 OR exception_approved_by IS NOT NULL)
);
-- Board listing of paid orders recorded as "sin factura".
CREATE INDEX IF NOT EXISTS billing_identities_not_requested_idx ON billing_identities (updated_at DESC)
  WHERE NOT invoice_requested;

-- ---------------------------------------------------------------- invoice jobs (transactional outbox)
-- Inserted in the SAME transaction that records the verified payment (seq 0, idempotency key = charge id).
-- A re-issue after a void (board CLI only) is seq n with key '<charge>-r<n>'. Workers claim rows with
-- FOR UPDATE SKIP LOCKED and a lease (locked_until + lock_token), send the request e-mail and wait for
-- the provider's reply (sent_to_provider). provider_reference (OT-FAC-XXXXXX) is unique per job.
CREATE TABLE IF NOT EXISTS invoice_jobs (
  id                   text PRIMARY KEY,
  charge_id            text NOT NULL REFERENCES charges(id),
  order_id             text NOT NULL REFERENCES orders(id),
  seq                  integer NOT NULL DEFAULT 0 CHECK (seq >= 0),
  idempotency_key      text NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 8 AND 100),
  status               text NOT NULL CHECK (status IN ('queued','sending','sent_to_provider','needs_review','validated',
                                                       'rejected','failed_retryable','cancelled','void_requested','voided')),
  attempts             integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at      timestamptz NOT NULL,
  locked_until         timestamptz,
  lock_token           text,
  paid_at              timestamptz NOT NULL,
  last_error_code      text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 120),
  provider             text,
  provider_reference   text UNIQUE CHECK (provider_reference IS NULL OR provider_reference ~ '^OT-FAC-[0-9A-HJKMNP-TV-Z]{6}$'),
  request_message_id   text CHECK (request_message_id IS NULL OR char_length(request_message_id) <= 300),
  last_message_id      text CHECK (last_message_id IS NULL OR char_length(last_message_id) <= 300),
  request_email_id     text CHECK (request_email_id IS NULL OR char_length(request_email_id) <= 100),
  sent_at              timestamptz,
  -- A send whose outcome is unknown (the e-mail service may have accepted it): later repeats are REENVÍO.
  send_outcome_unknown_at timestamptz,
  sla_due_at           timestamptz,
  resend_count         integer NOT NULL DEFAULT 0 CHECK (resend_count >= 0),
  add_users_quantity   integer CHECK (add_users_quantity IS NULL OR add_users_quantity > 0),
  needs_review_reason  text CHECK (needs_review_reason IS NULL OR char_length(needs_review_reason) <= 120),
  invoice_number       text CHECK (invoice_number IS NULL OR invoice_number ~ '^[0-9]{1,20}$'),
  pdf_ref              text,
  pdf_sha256           char(64),
  pdf_content_check    text CHECK (pdf_content_check IS NULL OR pdf_content_check IN ('verified','not_found','unreadable')),
  inbound_email_id     text,
  validated_at         timestamptz,
  escalated_at         timestamptz,
  escalation_reason    text CHECK (escalation_reason IS NULL OR char_length(escalation_reason) <= 120),
  email_queued_at      timestamptz,
  emailed_at           timestamptz,
  email_attempts       integer NOT NULL DEFAULT 0 CHECK (email_attempts >= 0),
  void_requested_at    timestamptz,
  void_message_id      text CHECK (void_message_id IS NULL OR char_length(void_message_id) <= 300),
  void_email_id        text CHECK (void_email_id IS NULL OR char_length(void_email_id) <= 100),
  voided_at            timestamptz,
  void_reason_code     smallint,
  void_case_id         text,
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL,
  -- A validated job always has its PDF; a sent request always has its reference and Message-ID.
  CHECK (status NOT IN ('validated','void_requested','voided') OR (pdf_ref IS NOT NULL AND pdf_sha256 IS NOT NULL)),
  CHECK (sent_at IS NULL OR (provider_reference IS NOT NULL AND request_message_id IS NOT NULL))
);
-- At most one job per charge and sequence: a paid charge produces exactly one original job.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_jobs_charge_seq_uidx ON invoice_jobs (charge_id, seq);
-- At most one live (not voided, rejected or cancelled) fiscal job per charge: no double invoice.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_jobs_one_live_uidx ON invoice_jobs (charge_id)
  WHERE status NOT IN ('rejected','cancelled','voided');
CREATE INDEX IF NOT EXISTS invoice_jobs_due_idx ON invoice_jobs (next_attempt_at)
  WHERE status IN ('queued','sending','failed_retryable');
CREATE INDEX IF NOT EXISTS invoice_jobs_sla_idx ON invoice_jobs (sla_due_at)
  WHERE status = 'sent_to_provider' AND escalated_at IS NULL;
-- Reply matching (In-Reply-To / References) and delivery events (bounces) of our provider e-mails.
CREATE INDEX IF NOT EXISTS invoice_jobs_request_msg_idx ON invoice_jobs (request_message_id) WHERE request_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoice_jobs_last_msg_idx ON invoice_jobs (last_message_id) WHERE last_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoice_jobs_void_msg_idx ON invoice_jobs (void_message_id) WHERE void_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoice_jobs_request_email_idx ON invoice_jobs (request_email_id) WHERE request_email_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS invoice_jobs_void_email_idx ON invoice_jobs (void_email_id) WHERE void_email_id IS NOT NULL;

-- ---------------------------------------------------------------- fiscal documents (the provider's PDF)
-- Stored in the database behind the DocumentStorage port; immutable, size-bounded, with sha256 and the
-- result of the bounded content check (buyer document number and issuer NIT found in the PDF?).
CREATE TABLE IF NOT EXISTS fiscal_documents (
  ref            text PRIMARY KEY CHECK (ref ~ '^fdoc_[A-Za-z0-9-]{1,80}$'),
  content_type   text NOT NULL CHECK (content_type = 'application/pdf'),
  size_bytes     integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  sha256         char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  body           bytea NOT NULL,
  content_check  text CHECK (content_check IS NULL OR content_check IN ('verified','not_found','unreadable')),
  -- A smoke-test PDF (board `invoice-smoke-test`): never a fiscal document of a customer.
  is_test        boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL,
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

-- ---------------------------------------------------------------- smoke-test requests (board only)
-- `pnpm board invoice-smoke-test`: a live round-trip with the provider before invoicing is enabled. A
-- separate table (no charge, no order, no customer): nothing here can reach an order, an invoice row or
-- a customer. The reference shares the OT-FAC format (and is checked against invoice_jobs on creation).
-- delivery_email is the operator's own test address given on the command line (the accepted test PDF is
-- sent there); it is never printed by the board.
CREATE TABLE IF NOT EXISTS invoice_smoke_jobs (
  id                   text PRIMARY KEY,
  is_test              boolean NOT NULL DEFAULT true CHECK (is_test),
  provider_reference   text NOT NULL UNIQUE CHECK (provider_reference ~ '^OT-FAC-[0-9A-HJKMNP-TV-Z]{6}$'),
  idempotency_key      text NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 8 AND 100),
  request_message_id   text NOT NULL CHECK (char_length(request_message_id) <= 300),
  request_email_id     text CHECK (request_email_id IS NULL OR char_length(request_email_id) <= 100),
  status               text NOT NULL CHECK (status IN ('sending','sent_to_provider','send_failed','needs_review','validated')),
  last_error_code      text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 120),
  delivery_email       text NOT NULL CHECK (char_length(delivery_email) BETWEEN 3 AND 254),
  sent_at              timestamptz,
  match_method         text CHECK (match_method IS NULL OR match_method IN ('header','subject','body','board')),
  needs_review_reason  text CHECK (needs_review_reason IS NULL OR char_length(needs_review_reason) <= 120),
  pdf_ref              text REFERENCES fiscal_documents(ref),
  pdf_sha256           char(64),
  inbound_email_id     text,
  validated_at         timestamptz,
  delivery_status      text CHECK (delivery_status IS NULL OR delivery_status IN ('sent','failed')),
  delivery_email_id    text CHECK (delivery_email_id IS NULL OR char_length(delivery_email_id) <= 100),
  delivered_at         timestamptz,
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL,
  CHECK (status <> 'validated' OR (pdf_ref IS NOT NULL AND pdf_sha256 IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS invoice_smoke_jobs_msg_idx ON invoice_smoke_jobs (request_message_id);
CREATE INDEX IF NOT EXISTS invoice_smoke_jobs_email_idx ON invoice_smoke_jobs (request_email_id)
  WHERE request_email_id IS NOT NULL;

-- ---------------------------------------------------------------- received provider replies
-- One row per received e-mail (Resend Inbound), written by the verified webhook and processed
-- asynchronously. Metadata only: never the body. The sender address is stored only when it is on the
-- allow-list (the provider's business address); otherwise only its sha256. Not linked to a person.
CREATE TABLE IF NOT EXISTS inbound_emails (
  id                    text PRIMARY KEY,
  provider_email_id     text NOT NULL UNIQUE CHECK (provider_email_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  svix_id               text UNIQUE CHECK (svix_id IS NULL OR char_length(svix_id) <= 100),
  received_at           timestamptz NOT NULL,
  from_address          text CHECK (from_address IS NULL OR char_length(from_address) <= 254),
  from_hash             char(64),
  subject               text CHECK (subject IS NULL OR char_length(subject) <= 200),
  status                text NOT NULL CHECK (status IN ('pending','processing','accepted','needs_review','duplicate','rejected_sender','ignored')),
  reason                text CHECK (reason IS NULL OR char_length(reason) <= 120),
  matched_job_id        text REFERENCES invoice_jobs(id),
  -- A reply to a smoke-test request (never also matched to a real job).
  smoke_job_id          text REFERENCES invoice_smoke_jobs(id),
  attachment_sha256     char(64),
  fiscal_document_ref   text REFERENCES fiscal_documents(ref),
  attempts              integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  locked_until          timestamptz,
  processed_at          timestamptz,
  CHECK (status <> 'accepted' OR ((matched_job_id IS NOT NULL OR smoke_job_id IS NOT NULL) AND fiscal_document_ref IS NOT NULL)),
  CHECK (matched_job_id IS NULL OR smoke_job_id IS NULL)
);
CREATE INDEX IF NOT EXISTS inbound_emails_pending_idx ON inbound_emails (received_at)
  WHERE status IN ('pending','processing');
CREATE INDEX IF NOT EXISTS inbound_emails_status_idx ON inbound_emails (status, received_at DESC);

-- Every verified webhook delivery (svix id): replay protection for all event types. Short retention.
CREATE TABLE IF NOT EXISTS email_webhook_events (
  svix_id      text PRIMARY KEY CHECK (char_length(svix_id) BETWEEN 1 AND 100),
  event_type   text NOT NULL CHECK (char_length(event_type) <= 60),
  received_at  timestamptz NOT NULL
);

-- ---------------------------------------------------------------- invoices (005) + SIAT columns
-- The `invoice` row of a charge is its CURRENT fiscal document; every requested document (also voided
-- ones) stays in invoice_jobs. Manual invoices recorded with `record-invoice` keep these columns null.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS status text
  CHECK (status IS NULL OR status IN ('validated','voided','rejected'));
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS provider text;
-- The provider reference (OT-FAC-XXXXXX) of the job that produced the document.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS provider_ref text
  CHECK (provider_ref IS NULL OR char_length(provider_ref) <= 120);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS pdf_sha256 char(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS validated_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_at timestamptz;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_reason_code smallint;
-- Case ids are kept as plain text: cases are deleted on data-subject erasure, fiscal rows are not.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_case_id text;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS job_id text REFERENCES invoice_jobs(id);
-- 005 required SIAT number and CUF on every invoice (manual record). A document received from the
-- provider by e-mail may come without a parseable number and its CUF is printed on the PDF only: such a
-- row is valid when it comes from an invoice job and carries the stored PDF. Widened, never narrowed:
-- every existing row satisfies the new check.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_check;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_document_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_document_check
  CHECK (kind = 'receipt' OR (siat_number IS NOT NULL AND cuf IS NOT NULL) OR (job_id IS NOT NULL AND pdf_ref IS NOT NULL));

-- ---------------------------------------------------------------- outbox (delivery e-mail of an invoice job)
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS invoice_job_id text REFERENCES invoice_jobs(id);
CREATE INDEX IF NOT EXISTS outbox_invoice_job_idx ON outbox (invoice_job_id) WHERE invoice_job_id IS NOT NULL;
