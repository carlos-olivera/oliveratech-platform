-- 002_whatsapp.sql — WhatsApp Cloud API channel (additive).
-- Inbox of verified webhook deliveries, per-message channel facts (wamid, type, delivery status),
-- attention work items, and the monthly service-message counter. No message content is stored here:
-- inbound text lives in interactions, outbound text in outbox (both erased with the data subject).

-- Outbox: approved messages the channel refused or could not deliver.
ALTER TABLE outbox DROP CONSTRAINT outbox_status_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_status_check
  CHECK (status IN ('sent','pending_approval','approved','rejected','blocked','failed'));

-- Verified webhook deliveries, stored before the 200 response and processed asynchronously.
-- event_key = sha256(raw body): Meta retries resend the same bytes. `data` is the minimized normalized
-- batch and is cleared (NULL) once the event is processed or finally failed.
CREATE TABLE whatsapp_events (
  id            text PRIMARY KEY,
  event_key     char(64) NOT NULL UNIQUE,
  data          jsonb,
  received_at   timestamptz NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending','processed','failed')),
  attempts      integer NOT NULL DEFAULT 0,
  outcome       text,
  processed_at  timestamptz
);
CREATE INDEX whatsapp_events_pending_idx ON whatsapp_events (received_at) WHERE status = 'pending';

-- One row per WhatsApp message. wamid UNIQUE = inbound idempotency and status-webhook join key.
CREATE TABLE whatsapp_messages (
  id                text PRIMARY KEY,
  wamid             text UNIQUE,
  direction         text NOT NULL CHECK (direction IN ('inbound','outbound')),
  lead_id           text NOT NULL REFERENCES leads(id),
  thread_id         text REFERENCES threads(id),
  outbox_id         text REFERENCES outbox(id),
  msg_type          text NOT NULL,
  template_name     text,
  purpose           text,
  status            text NOT NULL CHECK (status IN ('received','accepted','sent','delivered','read','failed')),
  status_at         timestamptz NOT NULL,
  error_code        integer,
  error_title       text,
  pricing_category  text,
  billable          boolean,
  at                timestamptz NOT NULL,
  created_at        timestamptz NOT NULL
);
CREATE INDEX whatsapp_messages_thread_idx ON whatsapp_messages (thread_id, at DESC);
CREATE INDEX whatsapp_messages_lead_idx ON whatsapp_messages (lead_id);
CREATE INDEX whatsapp_messages_outbox_idx ON whatsapp_messages (outbox_id) WHERE outbox_id IS NOT NULL;

-- Work queue for the attention agent (read over MCP). At most one open item per thread.
CREATE TABLE channel_work_items (
  id                 text PRIMARY KEY,
  channel            text NOT NULL,
  lead_id            text NOT NULL REFERENCES leads(id),
  thread_id          text NOT NULL REFERENCES threads(id),
  status             text NOT NULL CHECK (status IN ('open','handled')),
  pending_count      integer NOT NULL CHECK (pending_count > 0),
  last_message_type  text NOT NULL,
  last_inbound_at    timestamptz NOT NULL,
  created_at         timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL,
  handled_at         timestamptz,
  handled_by         text,
  note               text
);
CREATE UNIQUE INDEX channel_work_items_open_uidx ON channel_work_items (thread_id) WHERE status = 'open';
CREATE INDEX channel_work_items_queue_idx ON channel_work_items (last_inbound_at) WHERE status = 'open';
CREATE INDEX channel_work_items_lead_idx ON channel_work_items (lead_id);

-- Service (free-form) and template messages accepted by the Graph API per calendar month (UTC).
CREATE TABLE whatsapp_usage_monthly (
  month          char(7) PRIMARY KEY CHECK (month ~ '^\d{4}-\d{2}$'),
  service_sent   integer NOT NULL DEFAULT 0,
  template_sent  integer NOT NULL DEFAULT 0,
  warned_at      timestamptz,
  exceeded_at    timestamptz
);
