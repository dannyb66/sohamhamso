// sohamhamso daily-verse sender (Cloudflare Worker, cron-triggered).
//
// Each confirmed subscriber reads the corpus in order, one unit per day,
// continuing from their last delivery (subscriber_deliveries.verse_path):
// Śiva Sūtras → Vijñāna Bhairava → Spanda → Pratyabhijñā-hṛdayam → … (order
// fixed in scripts/static-corpus-export.ts). New subscribers start at the
// first unit. Nobody receives the same unit twice until the whole corpus
// has been read, after which the order restarts.
//
// Corpus data: /_data/corpus/mail/index.json (ordered keys) plus one
// English-only chunk of 50 units per lookup, so a run never parses a large
// bundle.
//
// Reliability:
//   - crons at :00 send; crons at :30 retry anything the :00 run missed
//     (per-day dedup in subscriber_deliveries + Resend idempotency keys make
//     the retry safe);
//   - batches of 50 in a loop up to MAX_DAILY_SENDS per run (no silent
//     starvation: least-recently-served subscribers go first);
//   - transient provider errors (0/408/429/5xx) are retried once in-run;
//   - an alert email goes to ALERT_EMAIL when a run fails to load the
//     corpus, has failed sends, or hits the per-run cap.
//
// Design: "Manuscript + word by word" — centred verse (Devanagari, then
// IAST), a rule, the English translation, then a word-by-word table. No
// buttons or interactive parts; two plain text links: "Continue reading on
// sohamhamso.org" (the unit's page on the site) and Unsubscribe.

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

// crypto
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

// schedule
function dateKey(date) {
  return date.toISOString().slice(0, 10);
}

/** "M H * * *" → region by hour (06 UTC = EU, else US); minute 30 = retry run. */
function parseCron(cron) {
  const [minute, hour] = String(cron).split(' ');
  return { region: hour === '6' ? 'eu' : 'us', retry: minute === '30' };
}

// corpus
/** Loads the reading order once per run and chunks on demand. */
function makeCorpus(baseUrl, fetchImpl) {
  let indexPromise = null;
  const chunks = new Map();
  const getJson = async (path) => {
    const response = await fetchImpl(new URL(path, baseUrl));
    if (!response.ok) throw new Error(`Corpus asset unavailable: ${path} → ${response.status}`);
    return response.json();
  };
  const index = () => {
    if (!indexPromise) {
      indexPromise = getJson('/_data/corpus/mail/index.json').then((data) => {
        if (!data?.keys?.length) throw new Error('Mail reading order is empty.');
        return { ...data, positionOf: new Map(data.keys.map((key, i) => [key, i])) };
      });
    }
    return indexPromise;
  };
  return {
    index,
    /** Next unit after the last delivered path (or the first unit). */
    async nextFor(lastPath) {
      const idx = await index();
      const key = lastPath ? lastPath.split('/').slice(2).join('/') : null;
      const last = key ? idx.positionOf.get(key) : undefined;
      const next = last === undefined ? 0 : (last + 1) % idx.keys.length;
      const chunkNo = Math.floor(next / idx.chunk_size);
      if (!chunks.has(chunkNo))
        chunks.set(chunkNo, getJson(`/_data/corpus/mail/chunk-${chunkNo}.json`));
      const chunk = await chunks.get(chunkNo);
      const unit = chunk.units[next - chunk.start];
      if (!unit) throw new Error(`Mail unit ${next} missing from chunk ${chunkNo}.`);
      return unit;
    },
  };
}

// rendering
const DEVANAGARI_STACK =
  "'Noto Serif Devanagari','Kohinoor Devanagari','Devanagari Sangam MN','Nirmala UI',Mangal,serif";

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Verse text → display lines: drop the trailing number, break at each daṇḍa. */
function devanagariLines(text) {
  const clean = text.replace(/\s*॥\s*[०-९0-9.]+\s*॥\s*$/u, '').trim();
  const parts = clean
    .split('।')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.map((part, i) => (i < parts.length - 1 ? `${part} ।` : `${part} ॥`));
}

function iastLines(text) {
  return text
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
}

function unitLabel(unit) {
  const kind = unit.section_type === 'prose' ? 'Passage' : 'Verse';
  return `${kind} ${unit.position} of ${unit.text_total}`;
}

export function renderDailyEmail(unit, unsubscribeUrl, verseUrl) {
  const isProse = unit.section_type === 'prose';
  const deva = isProse ? [unit.devanagari.trim()] : devanagariLines(unit.devanagari);
  const iast = isProse ? [unit.iast.trim()] : iastLines(unit.iast);
  const subject = `${unit.text_title} ${unit.chapter}.${unit.verse_num}`;
  const align = isProse ? 'left' : 'center';
  const glossRows = (unit.glosses ?? [])
    .map(
      ([word, gloss]) =>
        `<tr><td style="padding:7px 14px 7px 0;border-top:1px solid #e3d8c2;font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:15px;line-height:1.4;color:#3b2f1e;vertical-align:top;white-space:nowrap;">${escapeHtml(word)}</td><td style="padding:7px 0;border-top:1px solid #e3d8c2;font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:1.5;color:#3b2f1e;vertical-align:top;">${escapeHtml(gloss)}</td></tr>`,
    )
    .join('');
  const preheader = unit.translation.slice(0, 110);
  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    `<title>${escapeHtml(subject)}</title>`,
    '</head>',
    '<body style="margin:0;padding:0;background:#f6f0e4;">',
    `<div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(preheader)}</div>`,
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f6f0e4;">',
    '<tr><td align="center" style="padding:40px 16px;">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;">',
    `<tr><td style="text-align:center;padding-bottom:6px;font-family:Georgia,'Times New Roman',serif;font-size:12px;letter-spacing:0.16em;text-transform:uppercase;color:#a0522d;">${escapeHtml(unit.text_title)} · ${unit.chapter}.${unit.verse_num}</td></tr>`,
    `<tr><td style="text-align:center;padding-bottom:28px;font-family:Georgia,'Times New Roman',serif;font-size:13px;color:#9a8a6c;">${escapeHtml(unitLabel(unit))}</td></tr>`,
    `<tr><td lang="sa" style="text-align:${align};padding-bottom:22px;font-family:${DEVANAGARI_STACK};font-size:${isProse ? 21 : 25}px;line-height:1.7;color:#241c12;">${deva.map(escapeHtml).join('<br>')}</td></tr>`,
    `<tr><td style="text-align:${align};padding-bottom:26px;font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:17px;line-height:1.6;color:#6b5a40;">${iast.map(escapeHtml).join('<br>')}</td></tr>`,
    '<tr><td align="center" style="padding-bottom:26px;"><table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td width="40" style="border-top:1px solid #c9b994;font-size:0;line-height:0;">&nbsp;</td></tr></table></td></tr>',
    `<tr><td style="text-align:${align};padding-bottom:30px;font-family:Georgia,'Times New Roman',serif;font-size:18px;line-height:1.7;color:#241c12;">${escapeHtml(unit.translation)}</td></tr>`,
    glossRows
      ? `<tr><td style="padding-bottom:6px;font-family:Georgia,'Times New Roman',serif;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#8a7a5f;">Word by word</td></tr><tr><td><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${glossRows}</table></td></tr>`
      : '',
    verseUrl
      ? `<tr><td style="padding-top:30px;text-align:center;font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:1.6;"><a href="${escapeHtml(verseUrl)}" style="color:#a0522d;text-decoration:underline;">Continue reading on sohamhamso.org →</a></td></tr>`
      : '',
    `<tr><td style="padding-top:34px;text-align:center;font-family:Georgia,'Times New Roman',serif;font-size:12px;line-height:1.6;color:#9a8f7c;">You subscribed at sohamhamso.org · <a href="${escapeHtml(unsubscribeUrl)}" style="color:#9a8f7c;">Unsubscribe</a></td></tr>`,
    '</table>',
    '</td></tr>',
    '</table>',
    '</body>',
    '</html>',
  ]
    .filter(Boolean)
    .join('\n');
  const text = [
    `${unit.text_title} ${unit.chapter}.${unit.verse_num} — ${unitLabel(unit)}`,
    '',
    ...deva,
    '',
    ...iast,
    '',
    unit.translation,
    '',
    ...(unit.glosses?.length
      ? ['Word by word', ...unit.glosses.map(([word, gloss]) => `  ${word} — ${gloss}`), '']
      : []),
    ...(verseUrl ? [`Continue reading on sohamhamso.org: ${verseUrl}`, ''] : []),
    '---',
    `Unsubscribe: ${unsubscribeUrl}`,
  ].join('\n');
  return { subject, html, text };
}

// sending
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

const BATCH = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendWithRetry(provider, message, options, retryDelayMs) {
  try {
    return await provider.send(message, options);
  } catch (error) {
    if (!isTransientProviderError(error)) throw error;
    await sleep(retryDelayMs);
    return provider.send(message, options);
  }
}

async function sendDailyBatch(env, options) {
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? fetch;
  const day = dateKey(now);
  const cap = Math.max(1, Number.parseInt(env.MAX_DAILY_SENDS ?? '90', 10) || 90);
  const corpus = options.corpus ?? makeCorpus(env.PUBLIC_BASE_URL, fetchImpl);
  const provider =
    options.provider ?? new ResendProvider(env.RESEND_API_KEY, options.fetchImpl ?? fetch);
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const result = {
    attempted: 0,
    sent: 0,
    failed: 0,
    capped: false,
    date: day,
    region: options.region,
    errors: [],
  };
  const skip = [];
  // Fail fast (and alert once) if the reading order itself is unreachable.
  await corpus.index();

  while (result.attempted < cap) {
    const rows = await env.PII_DB.prepare(
      `SELECT s.id, s.email, s.email_ciphertext, s.email_nonce, s.language, s.unsubscribe_token,
              (SELECT d.verse_path FROM subscriber_deliveries d
                WHERE d.subscriber_id = s.id ORDER BY d.delivery_date DESC LIMIT 1) AS last_path,
              (SELECT MAX(d.delivery_date) FROM subscriber_deliveries d
                WHERE d.subscriber_id = s.id) AS last_date
         FROM subscribers s
        WHERE s.confirmed = 1 AND s.region = ?
          AND s.suppressed_at IS NULL
          AND (s.email IS NOT NULL OR (s.email_ciphertext IS NOT NULL AND s.email_nonce IS NOT NULL))
          AND NOT EXISTS (
            SELECT 1 FROM subscriber_deliveries d
             WHERE d.subscriber_id = s.id AND d.delivery_date = ?
          )
          AND s.id NOT IN (SELECT value FROM json_each(?))
        ORDER BY last_date ASC NULLS FIRST, s.id
        LIMIT ?`,
    )
      .bind(options.region, day, JSON.stringify(skip), Math.min(BATCH, cap - result.attempted))
      .all();
    if (!rows.results.length) break;

    for (const row of rows.results) {
      result.attempted += 1;
      try {
        const unit = await corpus.nextFor(row.last_path);
        const to = await resolveSubscriberEmail(row, env.SUBSCRIBER_EMAIL_KEY);
        const unsubscribeUrl = new URL('/api/unsubscribe', env.PUBLIC_BASE_URL);
        unsubscribeUrl.searchParams.set('token', row.unsubscribe_token);
        const verseUrl = new URL(unit.path, env.PUBLIC_BASE_URL).toString();
        const { subject, html, text } = renderDailyEmail(unit, unsubscribeUrl.toString(), verseUrl);
        const message = {
          from: env.RESEND_FROM,
          to: [to],
          subject,
          html,
          text,
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
          tags: [{ name: 'type', value: 'daily' }],
          ...(env.RESEND_REPLY_TO ? { reply_to: env.RESEND_REPLY_TO } : {}),
        };
        const sent = await sendWithRetry(
          provider,
          message,
          { idempotencyKey: `daily-verse/${day}/${row.id}` },
          retryDelayMs,
        );
        await env.PII_DB.prepare(
          `INSERT OR IGNORE INTO subscriber_deliveries
             (subscriber_id, delivery_date, verse_path, provider_id)
           VALUES (?, ?, ?, ?)`,
        )
          .bind(row.id, day, unit.path, sent.providerId)
          .run();
        result.sent += 1;
      } catch (error) {
        result.failed += 1;
        // Skip this row for the rest of the run so the loop cannot spin on it.
        skip.push(row.id);
        const status = error instanceof EmailProviderError ? error.status : 0;
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push(
          `subscriber ${row.id}: ${status ? `HTTP ${status} ` : ''}${message}`.slice(0, 300),
        );
        console.error(
          `[daily-verse] delivery failed subscriber=${row.id} status=${status}`,
          message,
        );
      }
    }
  }
  if (result.attempted >= cap) result.capped = true;
  return result;
}

// alerts
async function sendAlert(env, provider, subject, lines, idempotencyKey) {
  if (!env.ALERT_EMAIL || !env.RESEND_FROM) return;
  try {
    await provider.send(
      {
        from: env.RESEND_FROM,
        to: [env.ALERT_EMAIL],
        subject: `[sohamhamso daily] ${subject}`,
        text: lines.join('\n'),
        tags: [{ name: 'type', value: 'alert' }],
      },
      { idempotencyKey },
    );
  } catch (error) {
    console.error('[daily-verse] alert failed', error instanceof Error ? error.message : error);
  }
}

async function runScheduled(env, { region, retry, now = new Date(), fetchImpl, provider }) {
  const p = provider ?? new ResendProvider(env.RESEND_API_KEY, fetchImpl ?? fetch);
  const label = `${dateKey(now)} ${region}${retry ? ' retry' : ''}`;
  const key = `alert/${dateKey(now)}/${region}/${retry ? 'retry' : 'main'}`;
  try {
    const result = await sendDailyBatch(env, { region, now, fetchImpl, provider: p });
    console.log('[daily-verse] run', JSON.stringify({ ...result, retry }));
    if (result.failed > 0 || result.capped) {
      await sendAlert(
        env,
        p,
        `${result.failed} failed, ${result.sent} sent${result.capped ? ', cap reached' : ''} (${label})`,
        [
          `Run: ${label}`,
          `Attempted ${result.attempted}, sent ${result.sent}, failed ${result.failed}.`,
          result.capped
            ? `Hit MAX_DAILY_SENDS (${env.MAX_DAILY_SENDS ?? '90'}); remaining subscribers wait for the next run.`
            : '',
          retry
            ? 'This was the retry run; failures here are not retried again today.'
            : 'The :30 retry run will try failed subscribers again.',
          '',
          ...result.errors,
        ].filter(Boolean),
        key,
      );
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[daily-verse] run aborted', message);
    await sendAlert(env, p, `run aborted (${label})`, [`Run: ${label}`, message], key);
    throw error;
  }
}

export default {
  async scheduled(controller, env) {
    await runScheduled(env, parseCron(controller.cron));
  },
  async fetch(request, env) {
    if (!env.CRON_SECRET || request.headers.get('Authorization') !== `Bearer ${env.CRON_SECRET}`) {
      return new Response('Unauthorized', { status: 401 });
    }
    const url = new URL(request.url);
    const region = url.searchParams.get('region') === 'eu' ? 'eu' : 'us';
    return Response.json(await runScheduled(env, { region, retry: true }));
  },
};

export {
  EmailProviderError,
  decryptEmail,
  devanagariLines,
  makeCorpus,
  parseCron,
  runScheduled,
  sendDailyBatch,
};
