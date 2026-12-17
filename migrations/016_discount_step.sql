-- 016_discount_step.sql — ADDITIVE ONLY (depends on 001). Discount-code question before the QR (owner request,
-- 17 Dec 2026): an agent's issue_charge refuses (discount_step_required) until the step «¿Tienes un código de
-- descuento?» was settled for the quote: a code applied (apply_discount_code), removed (remove_discount_code) or
-- declined (decline_discount_code). This column records when it was settled; null = not settled yet (a quote that
-- carries a code counts as settled). Set once, never cleared. Quotes that already have a charge are not gated.
-- Re-runnable.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS discount_step_done_at timestamptz;
