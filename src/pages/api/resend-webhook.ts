/**
 * POST /api/resend-webhook — Resend delivery events → suppression list.
 *
 * Resend signs every webhook with Svix. We verify the signature with
 * RESEND_WEBHOOK_SECRET (the `whsec_…` value from the Resend dashboard),
 * then act on:
 *   - email.bounced with a Permanent bounce  → suppress the address
 *   - email.complained (marked as spam)       → suppress the address
 * Everything else is acknowledged and ignored. Transient bounces are not
 * suppressed (the mailbox may recover).
 *
 * Suppressed rows (`subscribers.suppressed_at`) never get another
 * confirmation email (see /api/subscribe) or daily verse (the daily
 * Worker filters `suppressed_at IS NULL`). Matching is by HMAC email
 * hash, so it keeps working after the plaintext column is dropped.
 *
 * Responses: 401 on a bad/missing signature, 503 when not configured,
 * otherwise 200 so Resend does not retry a handled event.
 */
import type { APIRoute } from 'astro';
import { type D1Database, getSubscriberDb } from '../../lib/subscriber-db';
import { hashEmail } from '../../lib/subscriber-hash';
import { verifySvix } from '../../lib/svix-verify';

export const prerender = false;

type ResendEvent = {
  type?: string;
  data?: {
    to?: string[] | string;
    bounce?: { type?: string; subType?: string; message?: string };
  };
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** Which events suppress, and the reason recorded on the row. */
export function suppressionReason(event: ResendEvent): string | null {
  if (event.type === 'email.complained') return 'complained';
  if (event.type === 'email.bounced') {
    const kind = (event.data?.bounce?.type ?? '').toLowerCase();
    // Resend reports Permanent / Transient / Undetermined. Only a
    // permanent bounce proves the address is dead.
    return kind === 'permanent' ? 'bounced' : null;
  }
  return null;
}

export const POST: APIRoute = async ({ request, locals }) => {
  const env = (
    locals as
      | {
          runtime?: {
            env?: {
              PII_DB?: D1Database;
              RESEND_WEBHOOK_SECRET?: string;
              SUBSCRIBER_HASH_PEPPER?: string;
            };
          };
        }
      | undefined
  )?.runtime?.env;

  const secret = env?.RESEND_WEBHOOK_SECRET ?? process.env.RESEND_WEBHOOK_SECRET;
  const pepper = env?.SUBSCRIBER_HASH_PEPPER ?? process.env.SUBSCRIBER_HASH_PEPPER;
  if (!secret || !pepper) {
    console.error('[resend-webhook] RESEND_WEBHOOK_SECRET or SUBSCRIBER_HASH_PEPPER missing');
    return json({ ok: false }, 503);
  }

  const body = await request.text();
  const valid = await verifySvix({
    secret,
    id: request.headers.get('svix-id'),
    timestamp: request.headers.get('svix-timestamp'),
    signature: request.headers.get('svix-signature'),
    body,
  });
  if (!valid) return json({ ok: false }, 401);

  let event: ResendEvent;
  try {
    event = JSON.parse(body) as ResendEvent;
  } catch {
    return json({ ok: true, ignored: 'unparseable' });
  }

  const reason = suppressionReason(event);
  if (!reason) return json({ ok: true, ignored: event.type ?? 'unknown' });

  const rawTo = event.data?.to;
  const recipients = (Array.isArray(rawTo) ? rawTo : [rawTo]).filter(
    (to): to is string => typeof to === 'string' && to.includes('@'),
  );

  const db = await getSubscriberDb(env);
  let suppressed = 0;
  for (const to of recipients) {
    suppressed += (await db.suppressByHash?.(hashEmail(to, pepper), reason)) ?? 0;
  }
  return json({ ok: true, reason, suppressed });
};

export const GET: APIRoute = () => json({ ok: false, message: 'POST only.' }, 405);
