/**
 * Deliverability + signup-abuse guards:
 *   - honeypot, Turnstile, 24h confirmation resend window, suppression
 *     (src/pages/api/subscribe.ts)
 *   - Resend webhook signature + suppression (src/pages/api/resend-webhook.ts)
 *   - confirmation template copy + today's verse
 *   - daily verse rotation parity with the deployed Worker
 *
 * Run with: `bun --bun vitest run tests/unit/subscribe-abuse-guards.test.ts`
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { confirmEmail } from '../../pipeline/email/templates/confirm-email';
import { dailyVerseIndex, pickDailyVerse } from '../../src/lib/daily-verse';
import {
  type SubscriberDb,
  SubscriberUniqueViolation,
  __setSubscriberDbForTests,
} from '../../src/lib/subscriber-db';
import { signSvix, verifySvix } from '../../src/lib/svix-verify';
import { suppressionReason, POST as webhookPOST } from '../../src/pages/api/resend-webhook';
import { POST, parseD1Datetime } from '../../src/pages/api/subscribe';

const SECRET = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;

beforeAll(() => {
  process.env.SUBSCRIBER_HASH_PEPPER = 'test-pepper-guards';
});

afterEach(() => {
  __setSubscriberDbForTests(null);
  vi.unstubAllGlobals();
});

type Env = Record<string, unknown>;

function call(body: unknown, env: Env = {}): Promise<Response> {
  const request = new Request('http://localhost/api/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return Promise.resolve(
    POST({ request, locals: { runtime: { env } } } as unknown as Parameters<typeof POST>[0]),
  );
}

function fakeDb(existing: Awaited<ReturnType<NonNullable<SubscriberDb['findSubscriber']>>>) {
  const inserted: unknown[] = [];
  const db: SubscriberDb = {
    async insertSubscriber(row) {
      if (existing) throw new SubscriberUniqueViolation();
      inserted.push(row);
    },
    async isAlreadySubscribed() {
      return existing != null;
    },
    async findSubscriber() {
      return existing;
    },
    async markConfirmationDelivery() {},
  };
  __setSubscriberDbForTests(db);
  return inserted;
}

/** Counts calls per host; Resend returns 200, siteverify returns `verify`. */
function stubFetch(verify: { success: boolean } = { success: true }) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url.includes('siteverify')) return Response.json(verify);
      return Response.json({ id: 'msg_1' });
    }),
  );
  return calls;
}

const RESEND = { RESEND_API_KEY: 're_test', RESEND_FROM: 'x <daily@mail.example.org>' };

function d1Ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);
}

describe('honeypot', () => {
  it('fakes success and stores nothing when the hidden field is filled', async () => {
    const inserted = fakeDb(null);
    const calls = stubFetch();
    const res = await call({ email: 'bot@example.com', website: 'http://spam' }, RESEND);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
    expect(inserted).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe('Turnstile', () => {
  it('rejects a missing token when the secret is configured', async () => {
    fakeDb(null);
    stubFetch();
    const res = await call({ email: 'a@example.com' }, { TURNSTILE_SECRET_KEY: 'sk' });
    expect(res.status).toBe(400);
  });

  it('rejects a token Cloudflare says is invalid', async () => {
    fakeDb(null);
    stubFetch({ success: false });
    const res = await call(
      { email: 'a@example.com', turnstileToken: 'bad' },
      { TURNSTILE_SECRET_KEY: 'sk' },
    );
    expect(res.status).toBe(400);
  });

  it('accepts a valid token', async () => {
    const inserted = fakeDb(null);
    stubFetch({ success: true });
    const res = await call(
      { email: 'a@example.com', turnstileToken: 'good' },
      { TURNSTILE_SECRET_KEY: 'sk' },
    );
    expect(res.status).toBe(200);
    expect(inserted).toHaveLength(1);
  });

  it('skips verification while the secret is not configured (rollout)', async () => {
    const inserted = fakeDb(null);
    stubFetch();
    const res = await call({ email: 'a@example.com' });
    expect(res.status).toBe(200);
    expect(inserted).toHaveLength(1);
  });
});

describe('confirmation resend window + suppression', () => {
  const base = { unsubscribe_token: 'T'.repeat(32), confirmed: false };
  const resendCalls = (calls: string[]) => calls.filter((u) => u.includes('api.resend.com'));

  it('does not resend within 24h of the last confirmation', async () => {
    fakeDb({ ...base, email_sent_at: d1Ago(60 * 60 * 1000), suppressed_at: null });
    const calls = stubFetch();
    const res = await call({ email: 'a@example.com' }, RESEND);
    expect(res.status).toBe(200);
    expect(resendCalls(calls)).toHaveLength(0);
  });

  it('resends after 24h', async () => {
    fakeDb({ ...base, email_sent_at: d1Ago(25 * 60 * 60 * 1000), suppressed_at: null });
    const calls = stubFetch();
    await call({ email: 'a@example.com' }, RESEND);
    expect(resendCalls(calls)).toHaveLength(1);
  });

  it('never mails a suppressed address', async () => {
    fakeDb({ ...base, email_sent_at: null, suppressed_at: '2026-11-29 22:24:00' });
    const calls = stubFetch();
    const res = await call({ email: 'a@example.com' }, RESEND);
    expect(res.status).toBe(200);
    expect(resendCalls(calls)).toHaveLength(0);
  });

  it('parses D1 datetime() strings as UTC', () => {
    expect(parseD1Datetime('2026-12-01 21:19:00')).toBe(Date.parse('2026-12-01T21:19:00Z'));
    expect(parseD1Datetime(null)).toBeNull();
  });
});

describe('Resend webhook', () => {
  async function signed(event: unknown, secret = SECRET) {
    const body = JSON.stringify(event);
    const id = 'msg_test';
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signSvix(secret, id, ts, body);
    return new Request('http://localhost/api/resend-webhook', {
      method: 'POST',
      headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` },
      body,
    });
  }

  function callHook(request: Request) {
    return Promise.resolve(
      webhookPOST({
        request,
        locals: { runtime: { env: { RESEND_WEBHOOK_SECRET: SECRET } } },
      } as unknown as Parameters<typeof webhookPOST>[0]),
    );
  }

  it('verifies a correct signature and rejects a tampered body / stale timestamp', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signSvix(SECRET, 'id1', ts, '{"a":1}');
    const ok = { secret: SECRET, id: 'id1', timestamp: ts, signature: `v1,${sig}` };
    expect(await verifySvix({ ...ok, body: '{"a":1}' })).toBe(true);
    expect(await verifySvix({ ...ok, body: '{"a":2}' })).toBe(false);
    expect(await verifySvix({ ...ok, body: '{"a":1}', nowSeconds: Number(ts) + 3600 })).toBe(false);
  });

  it('suppresses on permanent bounce and complaint only', () => {
    expect(
      suppressionReason({ type: 'email.bounced', data: { bounce: { type: 'Permanent' } } }),
    ).toBe('bounced');
    expect(
      suppressionReason({ type: 'email.bounced', data: { bounce: { type: 'Transient' } } }),
    ).toBeNull();
    expect(suppressionReason({ type: 'email.complained' })).toBe('complained');
    expect(suppressionReason({ type: 'email.delivered' })).toBeNull();
  });

  it('401s a bad signature and suppresses on a valid complaint', async () => {
    const suppressed: Array<[string, string]> = [];
    __setSubscriberDbForTests({
      async insertSubscriber() {},
      async isAlreadySubscribed() {
        return false;
      },
      async suppressByHash(hash, reason) {
        suppressed.push([hash, reason]);
        return 1;
      },
    });
    const bad = await signed(
      { type: 'email.complained', data: { to: ['x@example.com'] } },
      `whsec_${btoa('wrong-secret-wrong-secret-wrong!')}`,
    );
    expect((await callHook(bad)).status).toBe(401);

    const good = await signed({ type: 'email.complained', data: { to: ['X@Example.com'] } });
    const res = await callHook(good);
    expect(res.status).toBe(200);
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0][1]).toBe('complained');
  });
});

describe('confirmation email copy', () => {
  const verse = {
    title: 'Śiva Sūtras 1.21',
    path: '/trika/siva-sutras/1/21',
    devanagari: 'शुद्धविद्योदयाच्चक्रेशत्वसिद्धिः ॥२१॥',
    iast: 'śuddha-vidyodayāc cakreśatva-siddhiḥ',
    translation: 'By the arising of Pure Wisdom, mastery of the wheel is attained.',
  };

  it("includes today's verse in html and text when provided", () => {
    const out = confirmEmail({
      lang: 'en',
      unsubscribeToken: 'T'.repeat(32),
      baseUrl: 'https://sohamhamso.org',
      verse,
    });
    expect(out.html).toContain(verse.devanagari);
    expect(out.text).toContain(verse.iast);
    expect(out.html).toContain('https://sohamhamso.org/trika/siva-sutras/1/21');
  });

  it('makes no expiry claim the server does not enforce', () => {
    const out = confirmEmail({
      lang: 'en',
      unsubscribeToken: 'T'.repeat(32),
      baseUrl: 'https://sohamhamso.org',
    });
    expect(out.html).not.toMatch(/expires/i);
    expect(out.text).not.toMatch(/expires/i);
  });
});

describe('daily verse rotation parity with the Worker', () => {
  it('2026-12-01 → Śiva Sūtras 1.21 (index 20 of 22), as delivered in production', () => {
    expect(dailyVerseIndex('2026-12-01', 22)).toBe(20);
    expect(dailyVerseIndex('2026-09-21', 22)).toBe(15); // delivered 1.16 that day
  });

  it('picks the verse + English translation from a bundle', () => {
    const bundle = {
      text: { title_en: 'Śiva Sūtras' },
      verses: Array.from({ length: 22 }, (_, i) => ({
        id: i + 1,
        chapter: 1,
        verse_num: i + 1,
        devanagari: `v${i + 1}`,
        iast: `i${i + 1}`,
      })),
      translations: [{ verse_id: 21, lang: 'en', translation_text: 'tr21' }],
    };
    const v = pickDailyVerse(bundle, new Date('2026-12-01T13:00:00Z'));
    expect(v?.title).toBe('Śiva Sūtras 1.21');
    expect(v?.translation).toBe('tr21');
  });
});
