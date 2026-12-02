/**
 * Daily-verse Worker (workers/daily-verse/src/index.js):
 *   - per-subscriber reading order (continue from last delivery, wrap at end)
 *   - suppression filter, per-day dedup, one-click unsubscribe headers
 *   - batching past 50, per-run cap, transient retry, alerts
 *   - "Manuscript + word by word" rendering (no links but unsubscribe)
 */
import { describe, expect, it } from 'vitest';
import {
  EmailProviderError,
  devanagariLines,
  parseCron,
  renderDailyEmail,
  runScheduled,
  sendDailyBatch,
} from '../../workers/daily-verse/src/index.js';
import { listFixtureDeliveries, makeD1Fixture } from '../helpers/d1-fixture';

type Unit = Record<string, unknown>;

function unit(key: string, i: number, extra: Partial<Unit> = {}): Unit {
  const [slug, ch, v] = key.split('/');
  return {
    key,
    path: `/trika/${slug}/${ch}/${v}`,
    text_title: slug === 'siva-sutras' ? 'Śiva Sūtras' : 'Vijñāna Bhairava Tantra',
    chapter: Number(ch),
    verse_num: Number(v),
    position: i + 1,
    text_total: 3,
    section_type: 'verse',
    devanagari: `पद${i} । अपरम् ॥${i}॥`,
    iast: `pada${i} | aparam`,
    translation: `translation ${key}`,
    glosses: [[`word${i}`, `gloss${i}`]],
    ...extra,
  };
}

const KEYS = [
  'siva-sutras/1/1',
  'siva-sutras/1/2',
  'siva-sutras/2/1',
  'vijnana-bhairava-tantra/1/1',
];

/** Serves /_data/corpus/mail/* with chunk_size 2. */
function corpusFetch(calls: string[] = []) {
  const units = KEYS.map((k, i) => unit(k, i));
  return async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    if (url.endsWith('/mail/index.json'))
      return Response.json({ version: 1, chunk_size: 2, keys: KEYS });
    const m = url.match(/chunk-(\d+)\.json$/);
    if (m) {
      const start = Number(m[1]) * 2;
      return Response.json({ version: 1, start, units: units.slice(start, start + 2) });
    }
    return new Response('nope', { status: 404 });
  };
}

function seedSubscriber(
  db: ReturnType<typeof makeD1Fixture>['db'],
  n: number,
  opts: { confirmed?: number; suppressed?: string | null } = {},
) {
  db.prepare(
    `INSERT INTO subscribers (email_hash, email, language, subscribed_at, unsubscribe_token, region, confirmed, suppressed_at)
     VALUES (?, ?, 'en', '2026-11-01', ?, 'us', ?, ?)`,
  ).run(
    `h${n}`,
    `s${n}@example.com`,
    String(n).padStart(32, 'T'),
    opts.confirmed ?? 1,
    opts.suppressed ?? null,
  );
}

function recorder(failFirst = 0, status = 503) {
  const sent: Array<Record<string, unknown>> = [];
  let failures = failFirst;
  return {
    sent,
    async send(message: Record<string, unknown>) {
      if (failures > 0) {
        failures -= 1;
        throw new EmailProviderError(status, 'boom');
      }
      sent.push(message);
      return { providerId: `p${sent.length}` };
    },
  };
}

const ENV_BASE = {
  PUBLIC_BASE_URL: 'https://sohamhamso.org',
  RESEND_FROM: 'Sohamhamso Daily Verse <daily@mail.sohamhamso.org>',
  MAX_DAILY_SENDS: '90',
};

describe('reading order', () => {
  it('starts new subscribers at the first unit and continues from the last delivery', async () => {
    const { db, d1, close } = makeD1Fixture();
    seedSubscriber(db, 1);
    seedSubscriber(db, 2);
    db.prepare(
      `INSERT INTO subscriber_deliveries (subscriber_id, delivery_date, verse_path) VALUES (2, '2026-11-30', '/trika/siva-sutras/1/2')`,
    ).run();
    const provider = recorder();
    const env = { ...ENV_BASE, PII_DB: d1 };
    const res = await sendDailyBatch(env, {
      region: 'us',
      now: new Date('2026-12-01T13:00:00Z'),
      provider,
      fetchImpl: corpusFetch(),
    });
    expect(res).toMatchObject({ attempted: 2, sent: 2, failed: 0 });
    const bySub = Object.fromEntries(
      listFixtureDeliveries(db)
        .filter((d) => d.delivery_date === '2026-12-01')
        .map((d) => [d.subscriber_id, d.verse_path]),
    );
    expect(bySub[1]).toBe('/trika/siva-sutras/1/1');
    expect(bySub[2]).toBe('/trika/siva-sutras/2/1'); // crosses into the next chapter/chunk
    close();
  });

  it('wraps to the beginning after the last unit', async () => {
    const { db, d1, close } = makeD1Fixture();
    seedSubscriber(db, 1);
    db.prepare(
      `INSERT INTO subscriber_deliveries (subscriber_id, delivery_date, verse_path) VALUES (1, '2026-11-30', '/trika/vijnana-bhairava-tantra/1/1')`,
    ).run();
    const provider = recorder();
    await sendDailyBatch(
      { ...ENV_BASE, PII_DB: d1 },
      {
        region: 'us',
        now: new Date('2026-12-01T13:00:00Z'),
        provider,
        fetchImpl: corpusFetch(),
      },
    );
    expect(provider.sent[0].subject).toBe('Śiva Sūtras 1.1');
    close();
  });
});

describe('guards', () => {
  it('skips unconfirmed and suppressed rows, dedups per day, sends one-click headers', async () => {
    const { db, d1, close } = makeD1Fixture();
    seedSubscriber(db, 1);
    seedSubscriber(db, 2, { suppressed: '2026-11-29 22:24:00' });
    seedSubscriber(db, 3, { confirmed: 0 });
    const provider = recorder();
    const env = { ...ENV_BASE, PII_DB: d1 };
    const now = new Date('2026-12-01T13:00:00Z');
    await sendDailyBatch(env, { region: 'us', now, provider, fetchImpl: corpusFetch() });
    expect(provider.sent.map((m) => m.to)).toEqual([['s1@example.com']]);
    const headers = provider.sent[0].headers as Record<string, string>;
    expect(headers['List-Unsubscribe']).toBe(
      `<https://sohamhamso.org/api/unsubscribe?token=${'1'.padStart(32, 'T')}>`,
    );
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(provider.sent[0].html).toContain('href="https://sohamhamso.org/trika/siva-sutras/1/1"');
    const again = await sendDailyBatch(env, {
      region: 'us',
      now,
      provider,
      fetchImpl: corpusFetch(),
    });
    expect(again.attempted).toBe(0);
    close();
  });

  it('batches past 50 and stops at the per-run cap', async () => {
    const { db, d1, close } = makeD1Fixture();
    for (let n = 1; n <= 60; n++) seedSubscriber(db, n);
    const provider = recorder();
    const res = await sendDailyBatch(
      { ...ENV_BASE, MAX_DAILY_SENDS: '55', PII_DB: d1 },
      {
        region: 'us',
        now: new Date('2026-12-01T13:00:00Z'),
        provider,
        fetchImpl: corpusFetch(),
      },
    );
    expect(res).toMatchObject({ sent: 55, capped: true });
    close();
  });

  it('retries a transient provider error once in-run', async () => {
    const { db, d1, close } = makeD1Fixture();
    seedSubscriber(db, 1);
    const provider = recorder(1, 503);
    const res = await sendDailyBatch(
      { ...ENV_BASE, PII_DB: d1 },
      {
        region: 'us',
        now: new Date('2026-12-01T13:00:00Z'),
        provider,
        fetchImpl: corpusFetch(),
        retryDelayMs: 0,
      },
    );
    expect(res).toMatchObject({ sent: 1, failed: 0 });
    close();
  });
});

describe('alerts', () => {
  it('emails ALERT_EMAIL when sends fail, and when the corpus cannot load', async () => {
    const { db, d1, close } = makeD1Fixture();
    seedSubscriber(db, 1);
    const provider = recorder(2, 400); // permanent error, not retried
    const env = { ...ENV_BASE, PII_DB: d1, ALERT_EMAIL: 'ops@example.com' };
    await runScheduled(env, {
      region: 'us',
      retry: false,
      now: new Date('2026-12-01T13:00:00Z'),
      provider,
      fetchImpl: corpusFetch(),
    });
    // first send failed (400), second call is the alert
    expect(provider.sent).toHaveLength(0);

    const ok = recorder();
    const broken = async () => new Response('down', { status: 503 });
    await expect(
      runScheduled(env, {
        region: 'us',
        retry: true,
        now: new Date('2026-12-01T13:30:00Z'),
        provider: ok,
        fetchImpl: broken,
      }),
    ).rejects.toThrow();
    // corpus failure is reported per subscriber (counted as failed) → alert sent
    expect(ok.sent.some((m) => (m.to as string[])[0] === 'ops@example.com')).toBe(true);
    close();
  });

  it('maps cron strings to region and retry', () => {
    expect(parseCron('0 6 * * *')).toEqual({ region: 'eu', retry: false });
    expect(parseCron('30 13 * * *')).toEqual({ region: 'us', retry: true });
  });
});

describe('rendering', () => {
  it('splits Devanagari at daṇḍas and drops the verse number', () => {
    expect(devanagariLines('यत्र यत्र मनो याति । तत्र तत्र शिवावस्था ॥४७॥')).toEqual([
      'यत्र यत्र मनो याति ।',
      'तत्र तत्र शिवावस्था ॥',
    ]);
  });

  it('renders the full verse, translation, word-by-word, a link to the verse page and unsubscribe', () => {
    const u = unit('vijnana-bhairava-tantra/1/47', 0, {
      devanagari: 'यत्र यत्र मनो याति । तत्र तत्र शिवावस्था ॥४७॥',
      iast: 'yatra yatra mano yāti | tatra tatra śivāvasthā',
      translation: 'Wherever the mind goes, there is the state of Śiva.',
      glosses: [
        ['yatra yatra', 'wherever'],
        ['manaḥ', 'the mind'],
      ],
      position: 47,
      text_total: 163,
    });
    const { subject, html, text } = renderDailyEmail(
      u,
      'https://sohamhamso.org/api/unsubscribe?token=X',
      'https://sohamhamso.org/trika/vijnana-bhairava-tantra/1/47',
    );
    expect(subject).toBe('Vijñāna Bhairava Tantra 1.47');
    expect(html).toContain('यत्र यत्र मनो याति ।<br>तत्र तत्र शिवावस्था ॥');
    expect(html).toContain('Verse 47 of 163');
    expect(html).toContain('Word by word');
    expect((html.match(/<a /g) ?? []).length).toBe(2);
    expect(html).toContain('href="https://sohamhamso.org/trika/vijnana-bhairava-tantra/1/47"');
    expect(html).toContain('Continue reading on sohamhamso.org');
    expect(text).toContain('yatra yatra — wherever');
    expect(text).toContain(
      'Continue reading on sohamhamso.org: https://sohamhamso.org/trika/vijnana-bhairava-tantra/1/47',
    );
  });
});
