/**
 * Cloudflare Turnstile — bot check for the daily-verse subscribe form.
 *
 * The site key is public by design (it ships in page HTML). The secret
 * key lives only in the `TURNSTILE_SECRET_KEY` Pages secret.
 *
 * Rollout contract: when the secret is NOT configured the server skips
 * verification (and logs once) so a deploy that lands before the secret
 * is set does not break subscriptions. Once the secret exists, every
 * subscribe POST must carry a valid token.
 */

export const TURNSTILE_SITE_KEY = '0x4AAAAAAGb5vCms0yPJ7SM7';

export const TURNSTILE_SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__shTurnstileReady';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export type TurnstileResult =
  | { ok: true; skipped: boolean }
  | { ok: false; reason: 'missing-token' | 'rejected' | 'unreachable'; codes?: string[] };

let _skipWarned = false;

export async function verifyTurnstile(args: {
  secret?: string;
  token?: string;
  remoteIp?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<TurnstileResult> {
  if (!args.secret) {
    if (!_skipWarned) {
      console.warn('[turnstile] TURNSTILE_SECRET_KEY not set — verification skipped.');
      _skipWarned = true;
    }
    return { ok: true, skipped: true };
  }
  const token = (args.token ?? '').trim();
  if (!token) return { ok: false, reason: 'missing-token' };

  const body = new FormData();
  body.set('secret', args.secret);
  body.set('response', token);
  if (args.remoteIp) body.set('remoteip', args.remoteIp);

  try {
    const res = await (args.fetchImpl ?? fetch)(SITEVERIFY_URL, { method: 'POST', body });
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
    if (data.success === true) return { ok: true, skipped: false };
    return { ok: false, reason: 'rejected', codes: data['error-codes'] ?? [] };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
}
