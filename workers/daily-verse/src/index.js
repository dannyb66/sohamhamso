// sohamhamso daily-verse sender (Cloudflare Worker, cron-triggered).
//
// Recovered from the deployed bundle (version caf3248e, 2026-09-21) and
// checked in. Changes in this revision:
//   - skip suppressed subscribers (hard bounce / spam complaint, set by
//     /api/resend-webhook on the Pages site; migration 0005);
//   - RFC 8058 one-click unsubscribe headers (List-Unsubscribe +
//     List-Unsubscribe-Post) pointing at /api/unsubscribe, which now
//     accepts POST;
//   - optional Reply-To (RESEND_REPLY_TO) and a `type=daily` tag.
//
// Verse rotation MUST stay in lock-step with src/lib/daily-verse.ts.

// provider
class EmailProviderError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'EmailProviderError';
    this.status = status;
  }
}

class ResendProvider {
  constructor(apiKey, fetchImpl = fetch) {
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async send(message, options = {}) {
    let response;
    try {
      const headers = {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      };
      if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
      response = await this.fetchImpl.call(globalThis, 'https://api.resend.com/emails', {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
      });
    } catch (error) {
      throw new EmailProviderError(
        0,
        `Resend request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const body = await response.text().catch(() => '');
    if (!response.ok) {
      throw new EmailProviderError(response.status, `Resend failed: ${response.status} ${body}`);
    }
    let providerId = null;
    try {
      const parsed = JSON.parse(body);
      const id = parsed.id ?? parsed.data?.id;
      providerId = typeof id === 'string' ? id : null;
    } catch {}
    return { providerId };
  }
}

function isTransientProviderError(error) {
  if (!(error instanceof EmailProviderError)) return false;
  return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}

// index
function fromBase64Url(value) {
  const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  const raw = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0)).buffer;
}

async function decryptEmail(ciphertext, nonce, keyValue) {
  if (!keyValue) throw new Error('SUBSCRIBER_EMAIL_KEY is unavailable.');
  const keyBytes = fromBase64Url(keyValue);
  if (keyBytes.byteLength !== 32) throw new Error('SUBSCRIBER_EMAIL_KEY must decode to 32 bytes.');
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  const value = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(nonce) },
    key,
    fromBase64Url(ciphertext),
  );
  return new TextDecoder().decode(value);
}

function dateKey(date) {
  return date.toISOString().slice(0, 10);
}

function regionForCron(cron) {
  return cron.startsWith('0 6 ') ? 'eu' : 'us';
}

function dailyVerseIndex(day, count) {
  const epochDay = Math.floor(Date.parse(`${day}T00:00:00Z`) / 864e5);
  return ((epochDay % count) + count) % count;
}

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

async function loadVerse(baseUrl, day, fetchImpl) {
  const response = await fetchImpl(new URL('/api/corpus/daily', baseUrl));
  if (!response.ok) throw new Error(`Corpus asset unavailable: ${response.status}`);
  const bundle = await response.json();
  if (!bundle.verses.length) throw new Error('Corpus asset has no verses.');
  const verse = bundle.verses[dailyVerseIndex(day, bundle.verses.length)];
  const translation =
    bundle.translations.find((item) => item.verse_id === verse.id && item.lang === 'en')
      ?.translation_text ?? '';
  return {
    path: `/trika/siva-sutras/${verse.chapter}/${verse.verse_num}`,
    title: `${bundle.text.title_en} ${verse.chapter}.${verse.verse_num}`,
    devanagari: verse.devanagari,
    iast: verse.iast ?? '',
    translation,
  };
}

const DEVANAGARI_STACK =
  "'Noto Serif Devanagari','Kohinoor Devanagari','Devanagari Sangam MN','Nirmala UI',Mangal,serif";

async function sendDailyBatch(env, options) {
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? fetch;
  const day = dateKey(now);
  const limit = Math.min(50, Math.max(1, Number.parseInt(env.MAX_DAILY_SENDS ?? '50', 10) || 50));
  const rows = await env.PII_DB.prepare(
    `SELECT s.id, s.email, s.email_ciphertext, s.email_nonce, s.language, s.unsubscribe_token
       FROM subscribers s
      WHERE s.confirmed = 1 AND s.region = ?
        AND s.suppressed_at IS NULL
        AND (s.email IS NOT NULL OR (s.email_ciphertext IS NOT NULL AND s.email_nonce IS NOT NULL))
        AND NOT EXISTS (
          SELECT 1 FROM subscriber_deliveries d
           WHERE d.subscriber_id = s.id AND d.delivery_date = ?
        )
      ORDER BY s.id LIMIT ?`,
  )
    .bind(options.region, day, limit)
    .all();
  if (!rows.results.length)
    return { attempted: 0, sent: 0, failed: 0, date: day, region: options.region };

  const verse = await loadVerse(env.PUBLIC_BASE_URL, day, fetchImpl);
  const provider =
    options.provider ?? new ResendProvider(env.RESEND_API_KEY, options.fetchImpl ?? fetch);
  const verseUrl = new URL(verse.path, env.PUBLIC_BASE_URL).toString();
  let sent = 0;
  let failed = 0;
  for (const row of rows.results) {
    try {
      const to = await resolveSubscriberEmail(row, env.SUBSCRIBER_EMAIL_KEY);
      const unsubscribeUrl = new URL('/api/unsubscribe', env.PUBLIC_BASE_URL);
      unsubscribeUrl.searchParams.set('token', row.unsubscribe_token);
      const message = {
        from: env.RESEND_FROM,
        to: [to],
        subject: verse.title,
        text: `${verse.devanagari}

${verse.iast}

${verse.translation}

Read: ${verseUrl}
Unsubscribe: ${unsubscribeUrl}`,
        html: `<p lang="sa" style="font-size:24px;font-family:${DEVANAGARI_STACK}">${escapeHtml(verse.devanagari)}</p><p><em>${escapeHtml(verse.iast)}</em></p><p>${escapeHtml(verse.translation)}</p><p><a href="${verseUrl}">Read on sohamhamso</a></p><p style="font-size:12px"><a href="${unsubscribeUrl}">Unsubscribe</a></p>`,
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
        tags: [{ name: 'type', value: 'daily' }],
        ...(env.RESEND_REPLY_TO ? { reply_to: env.RESEND_REPLY_TO } : {}),
      };
      const result = await provider.send(message, {
        idempotencyKey: `daily-verse/${day}/${row.id}`,
      });
      await env.PII_DB.prepare(
        `INSERT OR IGNORE INTO subscriber_deliveries
           (subscriber_id, delivery_date, verse_path, provider_id)
         VALUES (?, ?, ?, ?)`,
      )
        .bind(row.id, day, verse.path, result.providerId)
        .run();
      sent += 1;
    } catch (error) {
      failed += 1;
      const status = error instanceof EmailProviderError ? error.status : 0;
      const retryable = isTransientProviderError(error);
      console.error(
        `[daily-verse] delivery failed subscriber=${row.id} status=${status} retryable=${retryable}`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { attempted: rows.results.length, sent, failed, date: day, region: options.region };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function resolveSubscriberEmail(row, keyValue) {
  const plaintext = row.email?.trim().toLowerCase();
  if (plaintext && EMAIL_RE.test(plaintext)) return plaintext;
  if (!row.email_ciphertext || !row.email_nonce) {
    throw new Error(`Subscriber ${row.id} has no deliverable email address.`);
  }
  const decrypted = (await decryptEmail(row.email_ciphertext, row.email_nonce, keyValue))
    .trim()
    .toLowerCase();
  if (!EMAIL_RE.test(decrypted))
    throw new Error(`Subscriber ${row.id} has malformed email address.`);
  return decrypted;
}

export default {
  async scheduled(controller, env) {
    await sendDailyBatch(env, { region: regionForCron(controller.cron) });
  },
  async fetch(request, env) {
    if (!env.CRON_SECRET || request.headers.get('Authorization') !== `Bearer ${env.CRON_SECRET}`) {
      return new Response('Unauthorized', { status: 401 });
    }
    const region = new URL(request.url).searchParams.get('region') === 'eu' ? 'eu' : 'us';
    return Response.json(await sendDailyBatch(env, { region }));
  },
};

export { decryptEmail, sendDailyBatch };
