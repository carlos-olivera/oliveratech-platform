-- 013_web_resume.sql — ADDITIVE ONLY (extends 004/005). Web resume links: a single-use handoff token minted by
-- code (POST /public/web-agent/resume) for a lead with a recent purchase, so a customer whose website chat
-- closed can continue it in the same browser. Such a link has neither a WhatsApp thread nor a customer; it is
-- tied to the lead only. Only sha256(token) is stored, as for every handoff link. Re-runnable.

ALTER TABLE handoff_links DROP CONSTRAINT IF EXISTS handoff_links_reason_check;
ALTER TABLE handoff_links ADD CONSTRAINT handoff_links_reason_check
  CHECK (reason IN ('quote','purchase','long_support','voice_note','other','account','web_resume'));
ALTER TABLE handoff_links DROP CONSTRAINT IF EXISTS handoff_links_scope_check;
ALTER TABLE handoff_links ADD CONSTRAINT handoff_links_scope_check
  CHECK (thread_id IS NOT NULL OR customer_id IS NOT NULL OR reason = 'web_resume');
-- Per-lead rate limit and revocation of the previous unused web resume link.
CREATE INDEX IF NOT EXISTS handoff_links_web_resume_idx ON handoff_links (lead_id, created_at)
  WHERE reason = 'web_resume';
