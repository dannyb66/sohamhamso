# Email deliverability and signup-abuse controls

Applied 2026-12-01 after confirmation emails were found landing in Gmail Spam
and a burst of ~116 bot-like signups (0 confirmations) hit the form.

## DNS / sender (Cloudflare + Resend)

| Control | Where | State |
|---|---|---|
| DMARC `v=DMARC1; p=none; rua=…@dmarc-reports.cloudflare.net` | `_dmarc.sohamhamso.org` (Cloudflare DMARC Management) | live; review reports, move to `p=quarantine` after ~2–4 clean weeks |
| Sending subdomain `mail.sohamhamso.org` | Resend domain + DKIM `resend._domainkey.mail`, CNAME `send.mail`, `rsend.mail` | verified |
| From | `Sohamhamso Daily Verse <daily@mail.sohamhamso.org>` | `RESEND_FROM` secret (Pages + daily Worker) |
| Open/click tracking | Resend domain settings | off (privacy) |
| Google Postmaster Tools | postmaster.google.com, DNS TXT on `sohamhamso.org` | reputation data appears only at higher Gmail volume |

The root domain `sohamhamso.org` stays verified in Resend so the switch-over is
reversible; remove it once the subdomain has a clean sending history.

## Signup abuse

* **Cloudflare Turnstile** (`sohamhamso-subscribe` widget, site key in
  `src/lib/turnstile.ts`): loaded lazily on first interaction with the form,
  `interaction-only`. The server verifies the token when
  `TURNSTILE_SECRET_KEY` is set and skips (with a log line) when it is not.
* **Honeypot** field `website`: filled ⇒ fake success, nothing stored or sent.
* **Rate limit** (Cloudflare WAF, free-plan slot): `/api/subscribe`,
  3 requests / 10 s per IP, block 10 s.
* **Confirmation resend window**: at most one confirmation email per address
  per 24 h (`CONFIRMATION_RESEND_WINDOW_MS`).

## Bounce / complaint suppression

Resend webhook → `POST /api/resend-webhook` (Svix-signed,
`RESEND_WEBHOOK_SECRET`). Permanent bounces and spam complaints set
`subscribers.suppressed_at` / `suppressed_reason` (migration 0005) for every
row with that email hash. Suppressed rows get no confirmation resend and no
daily verse.

## Daily Worker

Source lives in `workers/daily-verse/` (previously dashboard-only). It
filters `suppressed_at IS NULL` and sends RFC 8058 one-click unsubscribe headers;
`/api/unsubscribe` accepts the one-click `POST`.

### Reading order (per subscriber)

Each subscriber reads the whole corpus in order, one unit a day, continuing
from their last delivery (`subscriber_deliveries.verse_path`); new subscribers
start at Śiva Sūtras 1.1. Order: Śiva Sūtras → Vijñāna Bhairava → Spanda →
Pratyabhijñā-hṛdayam → Parātrīśikā → Śivadṛṣṭi → Īśvarapratyabhijñā-kārikā →
Tantrasāra → Gītārtha-saṅgraha → Karpūrādi Stotra → Mahānirvāṇa Tantra, then
it restarts. The build writes `/_data/corpus/mail/index.json` (ordered keys)
and English-only `chunk-N.json` files (50 units each) via
`scripts/static-corpus-export.ts`; the Worker loads the index plus one chunk.

### Reliability

* Crons: `0 6` (EU) and `0 13` (US) send; `30 6` / `30 13` retry whatever the
  first run missed. Per-day dedup + Resend idempotency keys prevent doubles.
* Batches of 50 in a loop up to `MAX_DAILY_SENDS` per run (default 90 —
  Resend's free plan caps ALL mail at 100/day). Least-recently-served first.
* Transient Resend errors (0/408/429/5xx) are retried once in-run.
* Alert email to the `ALERT_EMAIL` secret when a run aborts (corpus
  unreachable), has failed sends, or hits the cap.
* Workers Logs enabled (`[observability]`).

### Design

"Manuscript + word by word": centred Devanagari (one line per pāda), IAST,
a rule, the English translation, then a word-by-word table. No buttons or
interactive parts; the only link is Unsubscribe.

**Order of operations:** apply migration 0005 to `sohamhamso-pii` *before*
deploying the Worker (its query references `suppressed_at`).
