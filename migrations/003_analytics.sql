-- 003_analytics.sql — ADDITIVE ONLY (001 and 002 are frozen and deployed): conversation insights, the KB-gap
-- list, the analytics emission dedupe table and read indexes for funnel/abandonment queries.
-- No existing column is altered or dropped and no existing row is touched. Re-runnable (IF NOT EXISTS).

-- One row per agent-recorded conversation outcome. No free-text column by design.
CREATE TABLE IF NOT EXISTS conversation_insights (
  id            text PRIMARY KEY,
  thread_id     text REFERENCES threads(id),
  lead_id       text NOT NULL REFERENCES leads(id),
  channel       text NOT NULL,
  locale        text NOT NULL,
  intent        text NOT NULL CHECK (intent IN ('pricing','purchase','renewal','transfer','activation','billing_payment','support_howto','terms_policy','complaint','other')),
  outcome       text NOT NULL CHECK (outcome IN ('resolved','unresolved','escalated','abandoned')),
  kb_gap        boolean NOT NULL DEFAULT false,
  recorded_by   text NOT NULL,
  recorded_at   timestamptz NOT NULL,
  recorded_day  date NOT NULL  -- UTC day of recorded_at (idempotency per thread/intent/outcome/day)
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_insights_once_uidx
  ON conversation_insights (lead_id, (COALESCE(thread_id, '')), intent, outcome, recorded_day);
CREATE INDEX IF NOT EXISTS conversation_insights_recorded_idx ON conversation_insights (recorded_at);
CREATE INDEX IF NOT EXISTS conversation_insights_lead_idx ON conversation_insights (lead_id);

-- Questions the knowledge base could not answer. Redacted text only; NOT linkable to a person
-- (no lead_id / thread_id).
CREATE TABLE IF NOT EXISTS unanswered_questions (
  id             text PRIMARY KEY,
  question_hash  char(64) NOT NULL,
  question       text NOT NULL CHECK (char_length(question) <= 300),
  locale         text NOT NULL,
  channel        text,
  intent         text CHECK (intent IS NULL OR intent IN ('pricing','purchase','renewal','transfer','activation','billing_payment','support_howto','terms_policy','complaint','other')),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','added_to_kb','dismissed')),
  occurrences    integer NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  first_seen_at  timestamptz NOT NULL,
  last_seen_at   timestamptz NOT NULL,
  best_score     numeric(6,3),
  resolved_by    text,
  resolved_at    timestamptz,
  UNIQUE (question_hash, locale)
);
CREATE INDEX IF NOT EXISTS unanswered_questions_listing_idx
  ON unanswered_questions (status, occurrences DESC, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS unanswered_questions_last_seen_idx ON unanswered_questions (last_seen_at);

-- Exactly-once dedupe for server-side analytics events emitted by the abandonment sweep.
CREATE TABLE IF NOT EXISTS analytics_emitted (
  kind        text NOT NULL,
  ref_id      text NOT NULL,
  emitted_at  timestamptz NOT NULL,
  PRIMARY KEY (kind, ref_id)
);
CREATE INDEX IF NOT EXISTS analytics_emitted_at_idx ON analytics_emitted (emitted_at);

-- Read paths (new indexes only) for funnel cohorts and the abandonment sweep.
CREATE INDEX IF NOT EXISTS quotes_created_at_idx ON quotes (created_at);
CREATE INDEX IF NOT EXISTS quotes_valid_until_idx ON quotes (valid_until);
CREATE INDEX IF NOT EXISTS charges_expires_at_idx ON charges (expires_at) WHERE status IN ('qr_issued','expired');
CREATE INDEX IF NOT EXISTS leads_created_at_idx ON leads (created_at);
