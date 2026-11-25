/**
 * Pure Talk voice helpers (no React Native imports, unit-tested in Node).
 */

const JUNK = new Set(['unknown', '—', '-', 'none', 'n/a', 'other']);

/** Dedupe the user's own names (reminders, bills, people…) for ASR biasing. */
export function buildTalkVocabulary(
  groups: Array<Array<string | null | undefined>>,
  max = 100
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const raw of group) {
      if (typeof raw !== 'string') continue;
      const s = raw.replace(/\s+/g, ' ').trim();
      if (s.length < 2 || s.length > 40) continue;
      const key = s.toLowerCase();
      if (JUNK.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Sibling endpoint of the chat URL (…/chat → …/transcribe). */
export function siblingApiUrl(chatUrl: string, endpoint: string): string {
  try {
    const u = new URL(chatUrl);
    u.pathname = /\/chat\/?$/.test(u.pathname)
      ? u.pathname.replace(/\/chat\/?$/, `/${endpoint}`)
      : `/${endpoint}`;
    u.search = '';
    return u.toString();
  } catch {
    return chatUrl.replace(/\/chat\/?$/, `/${endpoint}`);
  }
}

export type DeviceVoice = {
  identifier: string;
  name: string;
  language: string;
  quality?: string;
};

// macOS novelty / legacy voices that ship on iOS and sound awful for replies.
const NOVELTY =
  /^(albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|ralph|kathy|grandma|grandpa|eddy|flo|reed|rocko|sandy|shelley)\b/i;

/**
 * Best installed English voice: premium > enhanced > default, preferring the
 * device's own English locale, then en-US / en-GB / en-AU.
 */
export function pickBestVoice(voices: DeviceVoice[], deviceLocale = 'en-US'): DeviceVoice | null {
  const want = deviceLocale.replace('_', '-').toLowerCase();
  const localeRank = (lang: string) => {
    const l = lang.replace('_', '-').toLowerCase();
    if (l === want && l.startsWith('en')) return 0;
    return ['en-us', 'en-gb', 'en-au', 'en-ie', 'en-in', 'en-za'].indexOf(l) + 1 || 9;
  };
  const tier = (v: DeviceVoice) => {
    const id = v.identifier.toLowerCase();
    if (id.includes('premium')) return 0;
    if (id.includes('enhanced') || String(v.quality).toLowerCase() === 'enhanced') return 1;
    return 2;
  };
  const english = voices.filter(
    (v) => v.language?.toLowerCase().startsWith('en') && !NOVELTY.test(v.name || '') && !/eloquence/i.test(v.identifier)
  );
  if (!english.length) return null;
  const sorted = [...english].sort(
    (a, b) => tier(a) - tier(b) || localeRank(a.language) - localeRank(b.language)
  );
  const best = sorted[0];
  // Nothing better than the stock compact voice installed, let the OS choose.
  return tier(best) < 2 ? best : null;
}

/**
 * Short list of UAE names the on-device recognizer never expects. Fed to
 * Apple's contextualStrings (live preview); the server prompt has the full list.
 */
export const TALK_REGIONAL_HINTS = [
  'Etisalat', 'du', 'DEWA', 'SEWA', 'ADDC', 'Salik', 'Nol', 'Empower', 'Ejari',
  'Careem', 'Talabat', 'Noon', 'Carrefour', 'Lulu', 'Spinneys', 'Tabby', 'Tamara',
  'dirhams', 'AED',
];
