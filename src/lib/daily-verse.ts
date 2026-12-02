/**
 * Today's daily verse — shared by the confirmation email so a new
 * subscriber sees the same verse the daily Worker sends that day.
 *
 * MUST stay in lock-step with `workers/daily-verse/src/index.js`
 * (`dailyVerseIndex` + `loadVerse`): same bundle, same UTC day key,
 * same modulo rotation.
 */
import { readStaticCorpusJson } from './static-corpus-read';

type Bundle = {
  text: { title_en: string };
  verses: Array<{
    id: number;
    chapter: number;
    verse_num: number;
    devanagari: string;
    iast?: string | null;
  }>;
  translations: Array<{ verse_id: number; lang: string; translation_text: string }>;
};

export type DailyVerse = {
  title: string;
  path: string;
  devanagari: string;
  iast: string;
  translation: string;
};

export const DAILY_BUNDLE_PATH = 'siva-sutras/1.json';

export function dailyVerseIndex(day: string, count: number): number {
  const epochDay = Math.floor(Date.parse(`${day}T00:00:00Z`) / 864e5);
  return ((epochDay % count) + count) % count;
}

export function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function pickDailyVerse(bundle: Bundle, now: Date, lang = 'en'): DailyVerse | null {
  if (!bundle?.verses?.length) return null;
  const verse = bundle.verses[dailyVerseIndex(dayKey(now), bundle.verses.length)];
  if (!verse) return null;
  const translation =
    bundle.translations?.find((t) => t.verse_id === verse.id && t.lang === lang)
      ?.translation_text ?? '';
  return {
    title: `${bundle.text.title_en} ${verse.chapter}.${verse.verse_num}`,
    path: `/trika/siva-sutras/${verse.chapter}/${verse.verse_num}`,
    devanagari: verse.devanagari,
    iast: verse.iast ?? '',
    translation,
  };
}

/** Best effort: returns null on any failure so the caller can still send. */
export async function loadDailyVerse(args: {
  assets?: { fetch: (request: Request) => Promise<Response> };
  baseUrl?: URL;
  now?: Date;
}): Promise<DailyVerse | null> {
  try {
    const bundle = await readStaticCorpusJson<Bundle>(DAILY_BUNDLE_PATH, {
      assets: args.assets,
      baseUrl: args.baseUrl,
    });
    return bundle ? pickDailyVerse(bundle, args.now ?? new Date()) : null;
  } catch {
    return null;
  }
}
