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

/**
 * Sibling endpoint of the chat URL (…/chat → …/transcribe). The endpoint may be
 * nested (`realtime/call`).
 */
export function siblingApiUrl(chatUrl: string, endpoint: string): string {
  const path = endpoint.replace(/^\/+/, '');
  try {
    const u = new URL(chatUrl);
    u.pathname = /\/chat\/?$/.test(u.pathname)
      ? u.pathname.replace(/\/chat\/?$/, `/${path}`)
      : `/${path}`;
    u.search = '';
    return u.toString();
  } catch {
    return chatUrl.replace(/\/chat\/?$/, `/${path}`);
  }
}

// ── Spoken form of screen-formatted replies ────────────────────────────────

const MORE_LINE = /^\+(\d+) more$/i;
const TIME_LIKE = /^\d{1,2}(:\d{2})?\s*(am|pm)\b|^\d{1,2}:\d{2}\b/i;
const TODAY_TOMORROW = /^(today|tomorrow)\b/i;
/** Headings the agenda replies use (lib/chat/localIntents.ts), optionally "… for Name". */
const KNOWN_AGENDA_HEADING =
  /^(today|tomorrow|overdue|done today|renewals|coming up|reminders|this week|next week|this month|next month|this weekend)(\s+for\s+.+)?$/i;

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function joinClauses(clauses: string[]): string {
  if (clauses.length <= 1) return clauses[0] ?? '';
  if (clauses.length === 2) return `${clauses[0]}, and ${clauses[1]}`;
  return `${clauses.slice(0, -1).join(', ')}, and ${clauses[clauses.length - 1]}`;
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

function endSentence(text: string): string {
  const t = text.trim();
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

/** "Walk" → "your walk"; longer habit titles ("Read 10 pages") read as they are. */
function habitPhrase(title: string): string {
  const t = title.trim();
  return /^\S+$/.test(t) ? `your ${t.toLowerCase()}` : lowerFirst(t);
}

/** "Today" / "Overdue" / "This week for Saara": a short label, not a sentence. */
function looksLikeAgendaHeading(line: string): boolean {
  return line.length <= 48 && !line.includes(' · ') && !/[.!?:]$/.test(line);
}

/**
 * What to SAY for a reply that is formatted for the screen.
 *
 * The agenda reply is a list ("Today\nA · Overdue\nB · Overdue\nC · Habit\n+2 more"),
 * which reads aloud as a run-on of titles and dots. This turns it into
 * sentences: "You've got 3 things today. A and B are overdue, and C is a habit.
 * There are 2 more on screen." Single-line replies are returned unchanged. The
 * screen keeps the list; use this for the spoken text only.
 */
export function toSpokenText(reply: string): string {
  const raw = typeof reply === 'string' ? reply : '';
  if (!raw.includes('\n')) return raw;
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return lines[0] ?? '';

  const [heading, ...rest] = lines;
  if (!looksLikeAgendaHeading(heading)) return lines.map(endSentence).join(' ');

  let moreCount = 0;
  const itemLines = rest.filter((line) => {
    const m = line.match(MORE_LINE);
    if (m) moreCount += Number(m[1]);
    return !m;
  });
  if (!itemLines.length) return lines.map(endSentence).join(' ');

  const items = itemLines.map((line) => {
    const at = line.lastIndexOf(' · ');
    return at > 0
      ? { title: line.slice(0, at).trim(), tag: line.slice(at + 3).trim() }
      : { title: line, tag: '' };
  });
  // A short first line is not enough: free text can look the same. Need a tag,
  // a "+N more" line, or one of the headings the agenda replies actually use.
  const isAgenda = items.some((i) => i.tag) || moreCount > 0 || KNOWN_AGENDA_HEADING.test(heading);
  if (!isAgenda) return lines.map(endSentence).join(' ');

  const h = heading.toLowerCase();
  // Habits aren't due items: "Walk is a habit" sounds like a label being read
  // out. Say them as a nudge after the rest ("You also still need to complete
  // your walk for the day."), and leave them out of the count. A done list is
  // different: those habits are finished, so they stay in the list.
  const nudgeHabits = h !== 'done today';
  const habitTitles = nudgeHabits
    ? items.filter((i) => i.tag.toLowerCase() === 'habit').map((i) => i.title)
    : [];
  if (habitTitles.length) {
    const others = items.filter((i) => i.tag.toLowerCase() !== 'habit');
    const nudge = `${others.length ? 'You also still need' : 'You still need'} to complete ${joinNames(
      habitTitles.map(habitPhrase)
    )} for the day.`;
    const more =
      moreCount > 0
        ? ` There ${moreCount === 1 ? 'is' : 'are'} ${moreCount} more on screen.`
        : '';
    if (!others.length) return `${nudge}${more}`;
    const rest = toSpokenText(
      [heading, ...others.map((i) => (i.tag ? `${i.title} · ${i.tag}` : i.title))].join('\n')
    );
    return `${rest} ${nudge}${more}`;
  }

  const count = items.length;
  const things = `${count} ${count === 1 ? 'thing' : 'things'}`;
  const intro =
    h === 'today'
      ? `You've got ${things} today.`
      : h === 'tomorrow'
        ? `You've got ${things} tomorrow.`
        : h === 'overdue'
          ? `You've got ${things} overdue.`
          : h === 'done today'
            ? `You've done ${things} today.`
            : `For ${lowerFirst(heading)}, you've got ${things}.`;

  // Items that share a tag read as one clause; dated or timed ones read one by one.
  const mixed = items.some((i) => i.tag) && items.some((i) => !i.tag);
  const groups = new Map<string, string[]>();
  const singleTag = new Map<string, string>();
  const clauses: string[] = [];
  const order: string[] = [];
  for (const item of items) {
    const tag = item.tag.toLowerCase();
    let key: string;
    if (!tag) key = '';
    else if (['overdue', 'habit', 'reminder', 'class'].includes(tag)) key = tag;
    else {
      key = `single:${order.length}`;
      singleTag.set(key, item.tag);
    }
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(item.title);
  }
  for (const key of order) {
    const titles = groups.get(key)!;
    const names = joinNames(titles);
    const many = titles.length > 1;
    if (key === '') {
      clauses.push(mixed ? `${names} ${many ? 'are' : 'is'} coming up` : names);
    } else if (key === 'overdue') {
      clauses.push(`${names} ${many ? 'are' : 'is'} overdue`);
    } else if (key === 'habit') {
      clauses.push(`${names} ${many ? 'are habits' : 'is a habit'}`);
    } else if (key === 'reminder') {
      clauses.push(`${names} ${many ? 'are reminders' : 'is a reminder'}`);
    } else if (key === 'class') {
      clauses.push(`${names} ${many ? 'are classes' : 'is a class'}`);
    } else {
      const when = singleTag.get(key) ?? '';
      // "today", "today 5pm" / "at 5:30 PM" / "on Friday 5pm", "on Oct 6"
      const phrase = TODAY_TOMORROW.test(when)
        ? lowerFirst(when)
        : TIME_LIKE.test(when)
          ? `at ${when}`
          : `on ${when}`;
      clauses.push(`${names} is ${phrase}`);
    }
  }

  const parts = [intro, `${capitalize(joinClauses(clauses))}.`];
  if (moreCount > 0) {
    parts.push(`There ${moreCount === 1 ? 'is' : 'are'} ${moreCount} more on screen.`);
  }
  return parts.join(' ');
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

/**
 * A short "what I'm doing" line for the orb while a turn runs, so the wait
 * reads as work being done ("Checking what's due…") rather than a spinner.
 * Keyword-based and deliberately vague: it must never sound wrong.
 */
export function thinkingLabel(text: string): string {
  const t = (typeof text === 'string' ? text : '').toLowerCase().trim();
  if (!t) return 'One moment…';
  const question =
    /\?$/.test(t) ||
    /^(what|when|whats|what's|how|do|does|did|is|are|am|which|who|where|have|has|any|show me|tell me|list)\b/.test(t);
  if (/\b(delete|remove|cancel|get rid of)\b/.test(t)) return 'Removing that…';
  if (/^(open|show|go to|take me)\b/.test(t) && !/\bwhat\b/.test(t)) return 'Opening that…';
  if (question) {
    if (/\b(due|overdue|bills?|pay|renew\w*|expir\w*|today|tomorrow|this week|coming up|agenda)\b/.test(t)) {
      return "Checking what's due…";
    }
    if (/\b(spent|spend|spending|expenses?|cost)\b/.test(t)) return 'Adding up your spending…';
    if (/\b(class|classes|lessons?|sessions?)\b/.test(t)) return 'Checking your classes…';
    if (/\b(habits?|streaks?)\b/.test(t)) return 'Checking your habits…';
    if (/\b(subscriptions?)\b/.test(t)) return 'Checking your subscriptions…';
    return 'Looking that up…';
  }
  if (/\bremind\b/.test(t)) return 'Setting your reminder…';
  if (/\b(spent|paid|bought|expense)\b/.test(t)) return 'Adding your expense…';
  if (/\b(subscri\w*)\b/.test(t)) return 'Adding your subscription…';
  if (/\b(did|done|finished|completed|went to|attended)\b/.test(t)) return 'Logging that…';
  return 'On it…';
}
