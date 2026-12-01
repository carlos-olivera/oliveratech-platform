-- 001_init.sql — core schema for oliveratech-platform.
-- Money is stored as BIGINT minor units + ISO-4217 currency. Timestamps are timestamptz (UTC).

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

-- ---------------------------------------------------------------- agents & audit
CREATE TABLE agents (
  agent_id    text PRIMARY KEY,
  name        text NOT NULL,
  role        text NOT NULL CHECK (role IN ('attention','sales','support','marketing','finance_supervisor','ceo','qa','channel_gateway')),
  token_hash  char(64) NOT NULL UNIQUE,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL
);

-- Audit of every tool call. No arguments, results or PII are stored.
CREATE TABLE audit_log (
  id              bigserial PRIMARY KEY,
  at              timestamptz NOT NULL,
  agent_id        text NOT NULL,
  role            text NOT NULL,
  tool            text NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('ok','denied','invalid','error','rate_limited')),
  error_code      text,
  correlation_id  text NOT NULL,
  duration_ms     integer NOT NULL
);
CREATE INDEX audit_log_at_idx ON audit_log (at);

-- ---------------------------------------------------------------- CRM
CREATE TABLE leads (
  id                text PRIMARY KEY,
  display_name      text,
  contact_channel   text NOT NULL,
  contact_handle    text,
  stage             text NOT NULL CHECK (stage IN ('new','contacted','qualified','quoted','won','lost')),
  locale            text NOT NULL,
  created_at        timestamptz NOT NULL,
  last_activity_at  timestamptz NOT NULL,
  erased_at         timestamptz  -- set on data-subject erasure (pseudonymous row kept)
);
CREATE UNIQUE INDEX leads_contact_uidx ON leads (contact_channel, contact_handle) WHERE contact_handle IS NOT NULL;
CREATE INDEX leads_last_activity_idx ON leads (last_activity_at);

CREATE TABLE consents (
  id            text PRIMARY KEY,
  lead_id       text NOT NULL REFERENCES leads(id),
  purpose       text NOT NULL CHECK (purpose IN ('transactional','marketing','data_processing')),
  granted       boolean NOT NULL,
  source        text NOT NULL,
  evidence_ref  text,
  recorded_by   text NOT NULL,
  recorded_at   timestamptz NOT NULL
);
CREATE INDEX consents_lead_idx ON consents (lead_id, purpose, recorded_at DESC);

CREATE TABLE threads (
  id               text PRIMARY KEY,
  lead_id          text NOT NULL REFERENCES leads(id),
  channel          text NOT NULL,
  initiated_by     text NOT NULL CHECK (initiated_by IN ('customer','business')),
  last_inbound_at  timestamptz,
  created_at       timestamptz NOT NULL
);
CREATE INDEX threads_lead_idx ON threads (lead_id);

CREATE TABLE interactions (
  id         text PRIMARY KEY,
  thread_id  text NOT NULL REFERENCES threads(id),
  lead_id    text NOT NULL REFERENCES leads(id),
  direction  text NOT NULL CHECK (direction IN ('inbound','outbound','internal_note')),
  summary    text NOT NULL,
  agent_id   text NOT NULL,
  at         timestamptz NOT NULL,
  -- true only for inbound messages logged by a trusted channel bridge (not an LLM agent)
  verified   boolean NOT NULL DEFAULT false
);
CREATE INDEX interactions_lead_idx ON interactions (lead_id);

CREATE TABLE follow_ups (
  id          text PRIMARY KEY,
  lead_id     text NOT NULL REFERENCES leads(id),
  due_at      timestamptz NOT NULL,
  reason      text NOT NULL,
  status      text NOT NULL CHECK (status IN ('pending','done','cancelled')),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL
);

-- ---------------------------------------------------------------- orders, quotes, charges
CREATE TABLE orders (
  id                   text PRIMARY KEY,
  lead_id              text NOT NULL REFERENCES leads(id),
  product_type         text NOT NULL,
  sku                  text NOT NULL,
  operation            text NOT NULL CHECK (operation IN ('new','renewal')),
  quantity             integer NOT NULL CHECK (quantity > 0),
  term_months          integer,
  facts                jsonb NOT NULL,
  state                text NOT NULL CHECK (state IN ('draft','quoted','charge_issued','paid','data_confirmed','provisioning','active','failed','awaiting_human','expired','cancelled')),
  hold_reason          text,
  current_quote_id     text,
  accepted_policies    jsonb,
  accepted_at          timestamptz,
  confirmation         jsonb,
  provisioning_result  jsonb,
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL,
  updated_at           timestamptz NOT NULL
);
CREATE INDEX orders_lead_idx ON orders (lead_id);
CREATE INDEX orders_state_idx ON orders (state);

CREATE TABLE quotes (
  id                     text PRIMARY KEY,
  order_id               text NOT NULL REFERENCES orders(id),
  product_type           text NOT NULL,
  sku                    text NOT NULL,
  quantity               integer NOT NULL,
  term_months            integer,
  billable_units         integer NOT NULL,
  list_unit_price_minor  bigint NOT NULL,
  list_currency          char(3) NOT NULL,
  fx                     jsonb,
  amount_minor           bigint NOT NULL CHECK (amount_minor > 0),
  currency               char(3) NOT NULL,
  price_table_version    text NOT NULL,
  policy_refs            jsonb NOT NULL,
  valid_until            timestamptz NOT NULL,
  created_at             timestamptz NOT NULL
);
ALTER TABLE orders ADD CONSTRAINT orders_current_quote_fk FOREIGN KEY (current_quote_id) REFERENCES quotes(id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE charges (
  id                  text PRIMARY KEY,
  quote_id            text NOT NULL UNIQUE REFERENCES quotes(id), -- one charge per quote
  order_id            text NOT NULL REFERENCES orders(id),
  provider            text NOT NULL,
  idempotency_key     text NOT NULL UNIQUE,
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  currency            char(3) NOT NULL,
  status              text NOT NULL CHECK (status IN ('creating','qr_issued','paid','expired','cancel_requested','cancelled','failed','rejected_mismatch')),
  provider_charge_id  text,
  provider_reference  text,
  expires_at          timestamptz,
  qr                  jsonb,
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL
);
CREATE UNIQUE INDEX charges_provider_id_uidx ON charges (provider, provider_charge_id) WHERE provider_charge_id IS NOT NULL;
CREATE UNIQUE INDEX charges_provider_ref_uidx ON charges (provider, provider_reference) WHERE provider_reference IS NOT NULL;

-- Verified provider events; (provider, event_id) unique = replay/redelivery dedupe.
CREATE TABLE payment_events (
  id            text PRIMARY KEY,
  provider      text NOT NULL,
  event_id      text NOT NULL,
  event_type    text NOT NULL,
  data          jsonb NOT NULL,
  signed_at     timestamptz NOT NULL,
  received_at   timestamptz NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending','processed','ignored','rejected')),
  outcome       text,
  processed_at  timestamptz,
  UNIQUE (provider, event_id)
);
CREATE INDEX payment_events_pending_idx ON payment_events (received_at) WHERE status = 'pending';

-- ---------------------------------------------------------------- ledger (append-only)
CREATE TABLE ledger_entries (
  id                 text PRIMARY KEY,
  seq                bigint NOT NULL UNIQUE,
  at                 timestamptz NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('payment_received','settlement_reported','reversal')),
  order_id           text REFERENCES orders(id),
  amount_minor       bigint NOT NULL,
  currency           char(3) NOT NULL,
  refs               jsonb NOT NULL,
  reverses_entry_id  text REFERENCES ledger_entries(id),
  memo               text NOT NULL,
  created_by         text NOT NULL,
  prev_hash          char(64) NOT NULL,
  entry_hash         char(64) NOT NULL UNIQUE
);
CREATE UNIQUE INDEX ledger_payment_once_uidx ON ledger_entries ((refs->>'paymentProvider'), (refs->>'chargeId')) WHERE kind = 'payment_received';
CREATE UNIQUE INDEX ledger_settlement_once_uidx ON ledger_entries ((refs->>'paymentProvider'), (refs->>'dispersionId')) WHERE kind = 'settlement_reported';
CREATE UNIQUE INDEX ledger_reversal_once_uidx ON ledger_entries (reverses_entry_id) WHERE reverses_entry_id IS NOT NULL;
CREATE INDEX ledger_at_idx ON ledger_entries (at);

CREATE FUNCTION ledger_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: % is not allowed (write a reversing entry instead)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER ledger_no_update_delete BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();

-- ---------------------------------------------------------------- support & board
CREATE TABLE cases (
  id                       text PRIMARY KEY,
  lead_id                  text NOT NULL REFERENCES leads(id),
  order_id                 text REFERENCES orders(id),
  category                 text NOT NULL,
  status                   text NOT NULL CHECK (status IN ('open','pending_customer','resolved','escalated')),
  summary                  text NOT NULL,
  involves_money_or_legal  boolean NOT NULL,
  created_by               text NOT NULL,
  created_at               timestamptz NOT NULL,
  updated_at               timestamptz NOT NULL
);
CREATE INDEX cases_lead_idx ON cases (lead_id);

CREATE TABLE board_tasks (
  id           text PRIMARY KEY,
  kind         text NOT NULL,
  reason       text NOT NULL,
  order_id     text,
  lead_id      text,
  refs         jsonb NOT NULL,
  status       text NOT NULL CHECK (status IN ('open','resolved')),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL,
  resolved_at  timestamptz,
  resolved_by  text
);
CREATE INDEX board_tasks_open_idx ON board_tasks (created_at) WHERE status = 'open';

CREATE TABLE outbox (
  id           text PRIMARY KEY,
  lead_id      text NOT NULL REFERENCES leads(id),
  thread_id    text,
  channel      text NOT NULL,
  kind         text NOT NULL,
  template_id  text,
  order_id     text,
  body         text NOT NULL,
  band         text NOT NULL CHECK (band IN ('auto','draft_for_approval','never')),
  reasons      jsonb NOT NULL,
  status       text NOT NULL CHECK (status IN ('sent','pending_approval','approved','rejected','blocked')),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL,
  decided_by   text,
  decided_at   timestamptz
);
CREATE INDEX outbox_pending_idx ON outbox (created_at) WHERE status = 'pending_approval';

-- ---------------------------------------------------------------- pricing configuration
-- Versioned price tables (validated JSON). Loaded by code; never written by agents.
CREATE TABLE price_tables (
  version     text PRIMARY KEY,
  data        jsonb NOT NULL,
  active      boolean NOT NULL DEFAULT false,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL
);
CREATE UNIQUE INDEX price_tables_one_active_uidx ON price_tables (active) WHERE active;

-- ---------------------------------------------------------------- knowledge base
CREATE TABLE kb_documents (
  id            text PRIMARY KEY,
  doc_id        text NOT NULL,
  version       integer NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('policy','faq','script','product_sheet','contract_summary')),
  title         text NOT NULL,
  locale        text NOT NULL,
  product_type  text,
  policy_key    text,
  source_ref    text NOT NULL,
  facts         jsonb NOT NULL,
  content       text NOT NULL,
  status        text NOT NULL CHECK (status IN ('draft','active','retired')),
  valid_from    timestamptz NOT NULL,
  valid_to      timestamptz,
  published_by  text NOT NULL,
  content_hash     char(64) NOT NULL,
  embedding_model  text NOT NULL,
  sync_source   text,
  created_at    timestamptz NOT NULL,
  UNIQUE (doc_id, version),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX kb_documents_one_active_uidx ON kb_documents (doc_id) WHERE status = 'active';
CREATE INDEX kb_documents_policy_idx ON kb_documents (policy_key, valid_from);

CREATE TABLE kb_chunks (
  id               text PRIMARY KEY,
  document_id      text NOT NULL REFERENCES kb_documents(id),
  chunk_index      integer NOT NULL,
  text             text NOT NULL,
  embedding        public.vector(256) NOT NULL,
  embedding_model  text NOT NULL,
  tsv              tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED,
  UNIQUE (document_id, chunk_index)
);
CREATE INDEX kb_chunks_embedding_idx ON kb_chunks USING hnsw (embedding public.vector_cosine_ops);
CREATE INDEX kb_chunks_tsv_idx ON kb_chunks USING gin (tsv);
