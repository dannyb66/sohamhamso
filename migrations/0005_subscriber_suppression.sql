-- Suppression list: set by the Resend webhook (/api/resend-webhook) on a
-- permanent bounce or a spam complaint. Suppressed rows never receive a
-- confirmation resend or a daily verse again.
ALTER TABLE subscribers ADD COLUMN suppressed_at TEXT;
ALTER TABLE subscribers ADD COLUMN suppressed_reason TEXT;
