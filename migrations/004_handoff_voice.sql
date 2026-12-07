-- 004_handoff_voice.sql — ADDITIVE ONLY (001–003 are frozen and deployed): WhatsApp → web handoff links,
-- web-agent conversation links and per-conversation usage rows, and the new `web_attention` agent role.
-- No existing column is altered or dropped and no existing row is touched. Re-runnable.

-- New role: the web agent (ElevenLabs chat + voice) = attention without the WhatsApp work queue.
ALTER TABLE agents DROP CONSTRAINT IF EXISTS agents_role_check;
ALTER TABLE agents ADD CONSTRAINT agents_role_check
  CHECK (role IN ('attention','web_attention','sales','support','marketing','finance_supervisor','ceo','qa','channel_gateway'));

-- Single-use handoff links. Only sha256(token) is stored; the token exists only in the customer's URL.
CREATE TABLE IF NOT EXISTS handoff_links (
  id                 text PRIMARY KEY,
  token_hash         char(64) NOT NULL UNIQUE,
  lead_id            text NOT NULL REFERENCES leads(id),
  thread_id          text NOT NULL REFERENCES threads(id),
  reason             text NOT NULL CHECK (reason IN ('quote','purchase','long_support','voice_note','other')),
  created_by         text NOT NULL,
  created_at         timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL,
  consumed_at        timestamptz,
  consumed_by        text,
  revoked_at         timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS handoff_links_thread_idx ON handoff_links (thread_id, created_at);
CREATE INDEX IF NOT EXISTS handoff_links_lead_idx ON handoff_links (lead_id);
CREATE INDEX IF NOT EXISTS handoff_links_created_idx ON handoff_links (created_at);
CREATE INDEX IF NOT EXISTS handoff_links_consumed_idx ON handoff_links (consumed_at) WHERE consumed_at IS NOT NULL;

-- Web-agent conversation (correlation id sent by the agent as X-Correlation-Id) → lead.
CREATE TABLE IF NOT EXISTS web_conversation_links (
  correlation_id  text PRIMARY KEY CHECK (correlation_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  lead_id         text NOT NULL REFERENCES leads(id),
  handoff_id      text REFERENCES handoff_links(id),
  first_seen_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS web_conversation_links_lead_idx ON web_conversation_links (lead_id);

-- One usage row per finished web-agent conversation (post-call webhook). No transcript, audio or
-- summary column by design; subject_key is an HMAC of the opaque browser id, never the id itself.
CREATE TABLE IF NOT EXISTS web_conversations (
  conversation_id  text PRIMARY KEY,
  channel          text NOT NULL CHECK (channel IN ('web_voice','web_chat')),
  started_at       timestamptz NOT NULL,
  duration_secs    integer NOT NULL CHECK (duration_secs >= 0),
  lead_id          text REFERENCES leads(id),
  handoff_id       text REFERENCES handoff_links(id),
  subject_key      char(64),
  call_successful  text CHECK (call_successful IS NULL OR call_successful IN ('success','failure','unknown')),
  recorded_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS web_conversations_started_idx ON web_conversations (started_at);
CREATE INDEX IF NOT EXISTS web_conversations_subject_idx ON web_conversations (subject_key, started_at)
  WHERE subject_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS web_conversations_lead_idx ON web_conversations (lead_id) WHERE lead_id IS NOT NULL;

-- Read paths for channel usage (new indexes only).
CREATE INDEX IF NOT EXISTS outbox_marketing_decided_idx ON outbox (decided_at) WHERE kind = 'marketing';
CREATE INDEX IF NOT EXISTS whatsapp_messages_at_idx ON whatsapp_messages (at);
