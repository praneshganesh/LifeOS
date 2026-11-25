/**
 * Talk voice: server-side transcription (accurate names) + neural TTS.
 *
 * Apple's on-device recognizer is en-US and has no idea what "Etisalat" is, so
 * it hears "80" or worse. The phone records the same audio while Apple shows
 * live text; on commit we re-transcribe it here with a vocabulary prompt built
 * from the user's own data + common UAE names. Apple text stays the fallback.
 */

export const TRANSCRIBE_MODEL = process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-4o-transcribe';
export const TTS_MODEL = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
export const TTS_VOICE = process.env.OPENAI_TTS_VOICE || 'marin';
// Generic "friendly" instructions read as crisp and announcer-like; spell out
// the delivery so replies sound like a relaxed friend, not a briefing.
const TTS_INSTRUCTIONS =
  process.env.OPENAI_TTS_INSTRUCTIONS ||
  `Voice: a warm, relaxed friend chatting at home, with a gentle smile in the voice.
Tone: casual and kind, never formal, crisp, commanding or announcer-like.
Pacing: unhurried and natural, with small pauses between thoughts. Let sentence endings soften instead of clipping them.
Intonation: lively and varied, rising naturally on questions.`;

export const MAX_TRANSCRIBE_BODY_BYTES = Number(
  process.env.CHAT_API_MAX_TRANSCRIBE_BODY || 6_000_000
);
const MAX_SEGMENTS = 6;
const MAX_TTS_CHARS = 600;
const VOICE_TIMEOUT_MS = Number(process.env.CHAT_API_VOICE_TIMEOUT_MS || 12_000);

/**
 * Names Talk users in the UAE say constantly that a US recognizer mangles.
 * Only used as a spelling hint for transcription, never to invent data.
 */
export const REGIONAL_VOCAB = [
  'Etisalat', 'e&', 'du', 'DEWA', 'SEWA', 'ADDC', 'AADC', 'FEWA', 'Etihad Water',
  'Salik', 'Nol', 'RTA', 'Darb', 'Empower', 'Emicool', 'Tabreed', 'Ejari', 'Emirates ID',
  'Careem', 'Talabat', 'Noon', 'Deliveroo', 'Instashop', 'Kibsons', 'Amazon',
  'Carrefour', 'Lulu', 'Spinneys', 'Waitrose', 'Choithrams', 'Union Coop', 'Viva', 'Nesto',
  'Emirates NBD', 'ADCB', 'FAB', 'Mashreq', 'DIB', 'RAKBANK', 'Tabby', 'Tamara',
  'OSN', 'Shahid', 'Anghami', 'Starzplay', 'Netflix', 'Spotify',
  'Emirates', 'Etihad', 'flydubai', 'Air Arabia',
  'dirham', 'dirhams', 'AED', 'Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Al Ain',
];

/** Clean client vocab: short strings, deduped case-insensitively, capped. */
export function sanitizeVocab(list, max = 120) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const s = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (s.length < 2 || s.length > 40) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Transcription prompt. User names first (most likely to be said), then
 * regional terms. Kept well under the model's prompt budget.
 */
export function buildTranscribePrompt(userVocab) {
  const names = sanitizeVocab([...sanitizeVocab(userVocab, 90), ...REGIONAL_VOCAB], 150);
  const base =
    'A person in the UAE talking to Saavi, their household assistant, about bills, reminders, subscriptions, expenses, classes and things at home.';
  if (!names.length) return base;
  let prompt = `${base} Names they may say: ${names.join(', ')}.`;
  if (prompt.length > 1500) prompt = `${prompt.slice(0, 1497)}...`;
  return prompt;
}

/** Validate { audio: [{ base64, mime? }] } segments from the client. */
export function parseAudioSegments(body) {
  const list = Array.isArray(body?.audio) ? body.audio.slice(0, MAX_SEGMENTS) : [];
  const segments = [];
  for (const seg of list) {
    const b64 = String(seg?.base64 || '')
      .replace(/^data:[^;]+;base64,/, '')
      .trim();
    // ~0.1s of 16kHz audio is a few KB; anything tinier is header-only noise.
    if (b64.length < 2000) continue;
    const mime = typeof seg?.mime === 'string' && seg.mime.startsWith('audio/') ? seg.mime : 'audio/wav';
    segments.push({ base64: b64, mime });
  }
  return segments;
}

function extFor(mime) {
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('webm')) return 'webm';
  return 'wav';
}

/** Strip the polite filler transcription models sometimes hallucinate on silence. */
export function cleanTranscript(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (/^(thank you|thanks for watching|you|bye)[.!]?$/i.test(t)) return '';
  return t;
}

async function transcribeOne(apiKey, seg, prompt, fetchImpl) {
  const form = new FormData();
  const bytes = Buffer.from(seg.base64, 'base64');
  form.append('file', new Blob([bytes], { type: seg.mime }), `talk.${extFor(seg.mime)}`);
  form.append('model', TRANSCRIBE_MODEL);
  form.append('language', 'en');
  form.append('response_format', 'json');
  form.append('prompt', prompt);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), VOICE_TIMEOUT_MS);
  try {
    const res = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `transcribe ${res.status}`);
    }
    return cleanTranscript(data?.text);
  } finally {
    clearTimeout(timer);
  }
}

/** Transcribe each recorded segment (a turn can span mic restarts) and join. */
export async function transcribeSegments({ apiKey, segments, vocab, fetchImpl = fetch }) {
  const prompt = buildTranscribePrompt(vocab);
  const parts = await Promise.all(segments.map((s) => transcribeOne(apiKey, s, prompt, fetchImpl)));
  return parts.filter(Boolean).join(' ').trim();
}

/** Text the TTS engine should read: no markdown, capped length. */
export function speakableText(text) {
  let t = String(text || '')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length > MAX_TTS_CHARS) {
    const cut = t.slice(0, MAX_TTS_CHARS);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    t = end > 80 ? cut.slice(0, end + 1) : cut;
  }
  return t;
}

/** Neural TTS → mp3 bytes as base64. */
export async function synthesizeSpeech({ apiKey, text, fetchImpl = fetch }) {
  const input = speakableText(text);
  if (!input) throw new Error('text required');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), VOICE_TIMEOUT_MS);
  try {
    const res = await fetchImpl('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: TTS_MODEL,
        voice: TTS_VOICE,
        input,
        instructions: TTS_INSTRUCTIONS,
        response_format: 'mp3',
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error?.message || `tts ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return { base64: buf.toString('base64'), mime: 'audio/mpeg' };
  } finally {
    clearTimeout(timer);
  }
}
