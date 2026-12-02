/**
 * Daily-verse Worker (workers/daily-verse/src/index.js): suppression
 * filter, per-day dedup, one-click unsubscribe headers.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain JS Worker module without type declarations
import { sendDailyBatch } from '../../workers/daily-verse/src/index.js';
import { listFixtureDeliveries, makeD1Fixture } from '../helpers/d1-fixture';

function bundleFetch() {
  const bundle = {
    text: { title_en: 'Śiva Sūtras' },
    verses: Array.from({ length: 22 }, (_, i) => ({
      id: i + 1,
      chapter: 1,
      verse_num: i + 1,
      devanagari: `deva${i + 1}`,
      iast: `iast${i + 1}`,
    })),
    translations: [{ verse_id: 21, lang: 'en', translation_text: 'tr21' }],
  };
  return async () => Response.json(bundle);
}

function seed(db: ReturnType<typeof makeD1Fixture>['db']) {
  const ins = db.prepare(
    `INSERT INTO subscribers (email_hash, email, language, subscribed_at, unsubscribe_token, region, confirmed, suppressed_at)
     VALUES (?, ?, 'en', '2026-11-01', ?, 'us', ?, ?)`,
  );
  ins.run('h1', 'ok@example.com', 'A'.repeat(32), 1, null);
  ins.run('h2', 'bounced@example.com', 'B'.repeat(32), 1, '2026-11-29 22:24:00');
  ins.run('h3', 'pending@example.com', 'C'.repeat(32), 0, null);
}

describe('daily-verse Worker', () => {
  it('sends only to confirmed, unsuppressed subscribers, once per day, with one-click headers', async () => {
    const { db, d1, close } = makeD1Fixture();
    seed(db);
    const sentMessages: Array<Record<string, unknown>> = [];
    const provider = {
      async send(message: Record<string, unknown>) {
        sentMessages.push(message);
        return { providerId: `p${sentMessages.length}` };
      },
    };
    const env = {
      PII_DB: d1,
      PUBLIC_BASE_URL: 'https://sohamhamso.org',
      RESEND_FROM: 'Sohamhamso Daily Verse <daily@mail.sohamhamso.org>',
      MAX_DAILY_SENDS: '50',
    };
    const now = new Date('2026-12-01T13:00:00Z');
    const first = await sendDailyBatch(env, {
      region: 'us',
      now,
      provider,
      fetchImpl: bundleFetch(),
    });
    expect(first).toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(sentMessages[0].to).toEqual(['ok@example.com']);
    expect(sentMessages[0].subject).toBe('Śiva Sūtras 1.21');
    const headers = sentMessages[0].headers as Record<string, string>;
    expect(headers['List-Unsubscribe']).toBe(
      `<https://sohamhamso.org/api/unsubscribe?token=${'A'.repeat(32)}>`,
    );
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    const again = await sendDailyBatch(env, {
      region: 'us',
      now,
      provider,
      fetchImpl: bundleFetch(),
    });
    expect(again.attempted).toBe(0);
    expect(listFixtureDeliveries(db)).toHaveLength(1);
    close();
  });
});
