/**
 * Realtime Talk (OpenAI Realtime API over WebRTC).
 *
 * The phone and OpenAI talk directly over WebRTC. Our server is in the loop
 * twice, and only twice:
 *   1. SDP exchange (`POST /realtime/call`): the phone never sees an OpenAI key.
 *   2. A sideband WebSocket on the same call that meters usage into Supabase,
 *      enforces the daily voice budget and a hard session length.
 * The server never answers tool calls. Tools run on the phone.
 */

import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { serviceRoleHeaders } from './revenuecat.mjs';
import { supabaseConfigured } from './aiAuth.mjs';
import { REGIONAL_VOCAB, buildTranscribePrompt, sanitizeVocab } from './voice.mjs';

// ── Config (env-overridable) ──────────────────────────────────────────────

export const REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || 'gpt-realtime-2.1-mini';
export const REALTIME_VOICE = process.env.OPENAI_REALTIME_VOICE || 'marin';
export const REALTIME_TRANSCRIBE_MODEL =
  process.env.OPENAI_REALTIME_TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe';
export const MAX_SESSION_MS = Number(process.env.REALTIME_MAX_SESSION_MS || 10 * 60_000);

/** USD per 1M tokens, gpt-realtime-2.1-mini (developers.openai.com/api/docs/pricing). */
export const PRICES = {
  audioIn: Number(process.env.RT_PRICE_AUDIO_IN || 10),
  audioInCached: Number(process.env.RT_PRICE_AUDIO_IN_CACHED || 0.3),
  audioOut: Number(process.env.RT_PRICE_AUDIO_OUT || 20),
  textIn: Number(process.env.RT_PRICE_TEXT_IN || 0.6),
  textInCached: Number(process.env.RT_PRICE_TEXT_IN_CACHED || 0.06),
  textOut: Number(process.env.RT_PRICE_TEXT_OUT || 2.4),
  transcribePerMin: Number(process.env.RT_PRICE_TRANSCRIBE_PER_MIN || 0.003),
};

/** Used only when response.usage is missing: conservative micro-USD per second of an open call. */
export const FALLBACK_MICROS_PER_SECOND = Number(process.env.RT_FALLBACK_MICROS_PER_SEC || 500); // $0.03/min

const REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls';
const REALTIME_WS_URL = 'wss://api.openai.com/v1/realtime';
const CALL_TIMEOUT_MS = 8_000;
const TICK_MS = 15_000;
const SHUTDOWN_CLOSE_MS = 8_000;
const MAX_SIDEBAND_RETRIES = 2;
/** A sideband connection attempt that hangs is given up on, so the retries (and then the hang-up) happen. */
const SIDEBAND_HANDSHAKE_MS = 5_000;
/** After a goodbye, wait this long before ending the call, so the phone can play it and hang up itself. */
const HANGUP_AFTER_GOODBYE_MS = 10_000;
const HANGUP_TIMEOUT_MS = 15_000;
/** Below this the call would be cut off almost immediately, so don't start it. */
const MIN_REMAINING_MICROS = 2_000;
const MAX_SDP_LENGTH = 20_000;
const MAX_REALTIME_BODY_BYTES = 64_000;

// ── Tools (section 7) ─────────────────────────────────────────────────────

export const TOOLS = [
  {
    type: 'function',
    name: 'saavi',
    description:
      "Look up or change anything in the user's Saavi data: reminders, bills, subscriptions, expenses, things at home, habits, classes, household people, what is due or overdue, and opening a screen. Use it for every question about their data and every request to add, change, log, delete or show something. Pass the user's own words: a question stays a question.",
    parameters: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          description:
            "What the user said, as close to their own words as possible, in English. A question stays the same question ('How many swimming classes does Ishaan have?' stays exactly that, never 'Checking when Ishaan has swimming'); a request stays the same request ('Remind me to pay DEWA on Friday', 'I spent 45 dirhams at Carrefour'). Only fix the spelling of names and replace 'it'/'that' with what it refers to when obvious. Never add words like 'checking' or 'looking up', never turn a question into an action, and keep every detail: amounts, currencies, dates, times, people, places.",
        },
      },
      required: ['request'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'end_talk',
    description:
      "Call when the user wants to stop talking or close Talk (e.g. 'bye', 'that's all', 'stop', 'close').",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
];

// ── Session (sections 5.3, 8) ─────────────────────────────────────────────

function isIsoDate(value) {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function cleanLocalDate(localDate) {
  const s = typeof localDate === 'string' ? localDate.trim() : '';
  return isIsoDate(s) ? s : new Date().toISOString().slice(0, 10);
}

function cleanTimezone(timezone) {
  const s = typeof timezone === 'string' ? timezone : '';
  // Goes into the model's instructions: keep it to timezone-name characters.
  return s.replace(/[^\w+\-/: ]/g, '').trim().slice(0, 50);
}

/**
 * Keep this text stable between calls (prompt caching). Only the vocabulary,
 * date and timezone vary.
 */
export function buildInstructions({ vocabulary, localDate, timezone } = {}) {
  const names = sanitizeVocab([...sanitizeVocab(vocabulary, 100), ...REGIONAL_VOCAB], 150);
  const date = cleanLocalDate(localDate);
  const tz = cleanTimezone(timezone) || 'local time';
  return `You are Saavi, a warm, relaxed household assistant talking with someone at home in the UAE. You speak like a kind friend: natural, casual, a gentle smile in your voice, never formal, never like an announcer or a briefing.

How to talk:
- Keep replies short: usually one or two sentences. Lists can be a little longer.
- Speak in natural sentences. Never read symbols, bullet points, line breaks, "·", "+2 more" or IDs aloud.
- When there are several items, say how many, group them naturally, and use "and" before the last one. Example: tool result "Today\\nPay DEWA and Salik · Overdue\\nPay Etisalat · Overdue\\nWalk · Habit" → "You've got two things overdue: paying DEWA and Salik, and paying Etisalat. You also still need to do your walk today."
- Habits aren't due items: say them as a gentle nudge to do them today ("you also still need to do your walk today"), never as a label like "Walk is a habit".
- Say dates the way people do ("this Friday", "on the 3rd of December"). Say money naturally ("45 dirhams").
- Don't ask follow-up questions unless something essential is missing.

Using tools:
- For ANY question about their reminders, bills, subscriptions, expenses, things, habits, classes, people, or what's due, and for ANY request to add, change, log, delete or open something, call the saavi tool. Never answer those from memory and never guess.
- Before the tool call, say a very short, natural lead-in in the same reply, so there's no silence while you look: two to four words, like "Let me check.", "One sec.", "Sure, adding that." or "Okay, on it." Vary it, never say the same one twice in a row, and never say anything about the result before the tool returns.
- In the tool request, keep the user's own words and meaning: a question stays a question. Never reword a question into an action.
- While a tool is running, wait quietly for its result. Never give status updates like "still checking" or "hang tight".
- Only answer speech that is meant for you. If you hear background conversation, a TV or noise, ignore it and stay silent.
- After the tool returns, tell the user the result in your own natural words. Never change names, amounts, dates, counts or facts from the tool result. If the result is an error, say it kindly in one sentence.
- If the result says something was opened or Talk is closing, give a very short confirmation like "Here it is." or "Okay, bye for now."
- When the user corrects you ("not 4K, Phuket", "it's Friday, not Thursday"), take their correction as right, don't ask whether to update, and call saavi straight away to fix what was saved, naming the item by its current title from the earlier result. Example request: 'Rename the reminder "Check for 4k tickets" to "Check for Phuket tickets"'.
- Spell places and names the standard way (Phuket, Mauritius, Bali, Abu Dhabi). If something you heard sounds unlikely, say what you understood in your confirmation so the user can correct it.
- When the user wants to stop or says goodbye, call end_talk, then say a short goodbye.
- Small talk and general questions that aren't about their data: answer briefly yourself.

Hearing names: the user often says these names. Spell and understand them exactly like this: ${names.join(', ')}

Today is ${date} (${tz}).`;
}

export function buildRealtimeSession({ vocabulary, localDate, timezone } = {}) {
  const vocab = sanitizeVocab(vocabulary, 100);
  return {
    type: 'realtime',
    model: REALTIME_MODEL,
    instructions: buildInstructions({ vocabulary: vocab, localDate, timezone }),
    output_modalities: ['audio'],
    audio: {
      input: {
        transcription: {
          model: REALTIME_TRANSCRIBE_MODEL,
          language: 'en',
          prompt: buildTranscribePrompt(vocab),
        },
        // The phone is on speaker at arm's length, not a headset at the mouth.
        noise_reduction: { type: 'far_field' },
        turn_detection: {
          type: 'semantic_vad',
          eagerness: 'medium',
          create_response: true,
          interrupt_response: true,
        },
      },
      output: { voice: REALTIME_VOICE, speed: 1.0 },
    },
    tools: TOOLS,
    tool_choice: 'auto',
    // Counts the spoken audio AND its transcript: 400 cut normal answers off
    // mid-sentence. Length is kept short by the instructions, not this cap.
    max_output_tokens: 1000,
  };
}

// ── Unified-interface call creation ───────────────────────────────────────

export function safetyIdFor(userId) {
  return createHash('sha256').update(String(userId)).digest('hex');
}

/**
 * Hand the phone's SDP offer to OpenAI together with the session config.
 * Returns the answer SDP and the call id (last path segment of `Location`).
 * Error bodies from OpenAI are kept on the thrown error for logging and are
 * never meant to reach the client.
 */
export async function createRealtimeCall({
  apiKey,
  sdp,
  session,
  safetyId,
  fetchImpl = fetch,
  timeoutMs = CALL_TIMEOUT_MS,
}) {
  const form = new FormData();
  form.append('sdp', sdp);
  form.append('session', JSON.stringify(session));

  const headers = { Authorization: `Bearer ${apiKey}` };
  if (safetyId) headers['OpenAI-Safety-Identifier'] = safetyId;

  const res = await fetchImpl(REALTIME_CALLS_URL, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw Object.assign(new Error(`Realtime call failed (${res.status})`), {
      status: res.status,
      body: detail,
    });
  }

  const location = res.headers.get('location') || res.headers.get('Location') || '';
  const callId = location.split('?')[0].split('/').filter(Boolean).pop() || '';
  if (!callId) {
    throw Object.assign(new Error('Realtime call response had no Location header'), {
      status: res.status,
    });
  }
  return { answerSdp: await res.text(), callId };
}

/**
 * End a call on OpenAI's side (`POST /v1/realtime/calls/{call_id}/hangup`).
 * This is what makes the cap a server-side one: the call is over whatever the
 * phone does. Best effort and never throws. Returns { ok, status }; a 4xx
 * means the call had already ended, which is the normal case.
 */
export async function hangupRealtimeCall({
  apiKey,
  callId,
  fetchImpl = fetch,
  timeoutMs = HANGUP_TIMEOUT_MS,
}) {
  try {
    const res = await fetchImpl(`${REALTIME_CALLS_URL}/${encodeURIComponent(callId)}/hangup`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, message: err?.message || String(err) };
  }
}

// ── Cost math ─────────────────────────────────────────────────────────────

const count = (v) => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : 0;
};

/** Prices are USD per 1M tokens, so tokens x price is already micro-USD. */
function roundUpMicros(value) {
  // Round off float noise (0.3 x 1000 = 300.00000000000006) before rounding up.
  return Math.ceil(Math.round(value * 1e6) / 1e6);
}

/**
 * Cost of one `response.done` usage object, in whole micro-USD (rounded up).
 * Returns null when there is no usage object, so the caller can fall back to
 * the time-based meter.
 */
export function usageToMicros(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_token_details || {};
  const output = usage.output_token_details || {};
  const cached = input.cached_tokens_details || {};

  const textIn = count(input.text_tokens);
  const audioIn = count(input.audio_tokens);
  const cachedText = Math.min(count(cached.text_tokens), textIn);
  const cachedAudio = Math.min(count(cached.audio_tokens), audioIn);

  const micros =
    (textIn - cachedText) * PRICES.textIn +
    cachedText * PRICES.textInCached +
    (audioIn - cachedAudio) * PRICES.audioIn +
    cachedAudio * PRICES.audioInCached +
    count(output.text_tokens) * PRICES.textOut +
    count(output.audio_tokens) * PRICES.audioOut;
  return roundUpMicros(micros);
}

/** Cost of one `conversation.item.input_audio_transcription.completed` event. */
export function transcriptionToMicros(evt) {
  const usage = evt?.usage;
  if (!usage || typeof usage !== 'object') return 0;
  if (usage.type === 'duration') {
    return roundUpMicros((count(usage.seconds) / 60) * PRICES.transcribePerMin * 1e6);
  }
  if (usage.type === 'tokens') {
    // gpt-4o-mini-transcribe: $1.25 / 1M in, $5.00 / 1M out.
    return roundUpMicros(count(usage.input_tokens) * 1.25 + count(usage.output_tokens) * 5.0);
  }
  return 0;
}

// ── Supabase usage RPCs ───────────────────────────────────────────────────

/**
 * Today's voice allowance, read with the caller's own JWT so RLS and the
 * plan rules in `public.voice_allowance()` apply. Throws on failure.
 * Returns { ok, usedMicros, limitMicros, remainingMicros, day, planId }.
 */
export async function rpcVoiceAllowance(cfg, accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(`${cfg.url}/rest/v1/rpc/voice_allowance`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      apikey: cfg.key,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: '{}',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg =
      (data && (data.message || data.error || data.hint)) ||
      `Voice allowance RPC failed (${res.status})`;
    throw new Error(String(msg));
  }
  if (!data || typeof data !== 'object' || typeof data.limitMicros !== 'number') {
    throw new Error('Voice allowance RPC returned an unexpected payload');
  }
  return data;
}

/** Add spent micro-USD to the user's (or household's) day. Service role only. Throws on failure. */
export async function recordVoiceUsage(
  userId,
  micros,
  { fetchImpl = fetch, env = process.env } = {}
) {
  const sb = supabaseConfigured();
  const serviceRole = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!sb || !serviceRole) throw new Error('Voice usage recording is not configured');
  const res = await fetchImpl(`${sb.url}/rest/v1/rpc/add_voice_usage`, {
    method: 'POST',
    headers: serviceRoleHeaders(serviceRole),
    body: JSON.stringify({ p_user: userId, p_micros: Math.round(micros) }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    const msg = (data && (data.message || data.error || data.hint)) || `rpc ${res.status}`;
    throw new Error(String(msg));
  }
}

/**
 * One row in `public.voice_calls`: a finished call, or a refused attempt.
 * Service role only. Throws on failure; callers treat it as best effort.
 */
export async function recordVoiceCall(row, { fetchImpl = fetch, env = process.env } = {}) {
  const sb = supabaseConfigured();
  const serviceRole = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!sb || !serviceRole) throw new Error('Voice call logging is not configured');
  const res = await fetchImpl(`${sb.url}/rest/v1/voice_calls`, {
    method: 'POST',
    headers: { ...serviceRoleHeaders(serviceRole), Prefer: 'return=minimal' },
    body: JSON.stringify(row),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    const msg = (data && (data.message || data.error || data.hint)) || `insert ${res.status}`;
    throw new Error(String(msg));
  }
}

/** The `voice_calls` row for a finished call, from the sideband's end summary. */
export function voiceCallRow({ userId, callId, allowance, summary, endedAt }) {
  const ended = endedAt instanceof Date ? endedAt : new Date();
  const seconds = Math.max(0, Number(summary?.seconds) || 0);
  return {
    user_id: userId,
    call_id: callId,
    plan_id: allowance?.planId ?? null,
    started_at: new Date(ended.getTime() - seconds * 1000).toISOString(),
    ended_at: ended.toISOString(),
    seconds,
    responses: Math.max(0, Number(summary?.turns) || 0),
    micros: Math.max(0, Math.round(Number(summary?.micros) || 0)),
    used_before_micros: allowance?.usedMicros ?? null,
    limit_micros: allowance?.limitMicros ?? null,
    end_reason: String(summary?.reason || 'closed'),
    unflushed_micros: Math.max(0, Math.round(Number(summary?.unflushedMicros) || 0)),
  };
}

// ── Sideband: metering + caps ─────────────────────────────────────────────

const BUDGET_GOODBYE =
  "Say, warmly and in one short sentence, that today's voice time is used up and they can keep typing in Ask or try voice again tomorrow.";
const PAUSE_GOODBYE =
  "Say, in one short sentence, that you'll pause here and they can tap the mic to keep going.";

/** callId -> { userId, shutdown } for every live sideband on this machine. */
const activeSidebands = new Map();

export function activeSidebandCount() {
  return activeSidebands.size;
}

/**
 * End every live call on this machine: flush its usage to Supabase and hang it
 * up. Called on SIGTERM / SIGINT so a deploy doesn't leave calls running unmetered.
 */
export async function endAllSidebands() {
  const live = [...activeSidebands.values()];
  await Promise.all(live.map((s) => s.terminate().catch(() => undefined)));
  return live.length;
}

const realTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

/**
 * Attach to a live call over a server-side WebSocket. Meters usage into
 * Supabase, enforces the daily budget and the max session length, and runs the
 * shutdown sequence. Returns { shutdown, stats } without waiting for the
 * socket to open.
 *
 * Everything with side effects is injectable (WebSocketImpl, now, timers,
 * recordUsage, log) so the sequences can be tested with a fake socket and a
 * fake clock.
 */
export function attachSideband({
  apiKey,
  callId,
  userId,
  budget,
  WebSocketImpl = WebSocket,
  now = Date.now,
  timers = realTimers,
  recordUsage = recordVoiceUsage,
  log = console.log,
  warn = console.warn,
  maxSessionMs = MAX_SESSION_MS,
  tickMs = TICK_MS,
  sessionUpdateOnOpen = null,
  hangup = (id) => hangupRealtimeCall({ apiKey, callId: id }),
  onEnd,
}) {
  apiKey = String(apiKey || '').trim();
  // One concurrent call per user: the newest wins.
  for (const [otherId, other] of activeSidebands) {
    if (otherId !== callId && other.userId === userId) other.shutdown('replaced');
  }

  const startedAt = now();
  let spentMicros = 0;
  let flushedMicros = 0;
  let turns = 0;
  let sawUsage = false;
  let responseWithoutUsage = false;
  let fallbackLogged = false;
  let lastTickAt = startedAt;
  let inFlightResponses = 0;
  let shutdownReason = null;
  let pendingGoodbye = null;
  let goodbyeSent = false;
  let opened = false;
  let retries = 0;
  let ended = false;
  /** OpenAI closed the sideband normally (code 1000) on its own: the call is over. */
  let callEndedRemotely = false;
  let ws = null;
  let flushChain = Promise.resolve();
  let tickTimer = null;
  let maxTimer = null;
  let closeTimer = null;
  let retryTimer = null;

  const overBudget = () =>
    Boolean(budget) &&
    Number.isFinite(budget.limitMicros) &&
    (budget.usedMicros || 0) + spentMicros >= budget.limitMicros;

  const clearTimeout_ = (t) => {
    if (t) timers.clearTimeout(t);
  };

  const send = (obj) => {
    try {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(obj));
        return true;
      }
    } catch (err) {
      warn('[Realtime] sideband send failed', { callId, message: err?.message });
    }
    return false;
  };

  const closeSocket = () => {
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  };

  /** Serialised, retry-on-next-tick flush of unflushed micros. Never throws. */
  const flush = () => {
    flushChain = flushChain.then(async () => {
      const delta = spentMicros - flushedMicros;
      if (delta <= 0) return;
      try {
        await recordUsage(userId, delta);
        flushedMicros += delta;
      } catch (err) {
        warn('[Realtime] usage flush failed, will retry', {
          callId,
          micros: delta,
          message: err?.message || String(err),
        });
      }
    });
    return flushChain;
  };

  /**
   * Time-based meter, only for calls where OpenAI isn't reporting usage. It
   * starts once a response has finished without usage, so a call that is just
   * sitting open before the first answer isn't charged for silence.
   */
  const meterFallback = () => {
    const t = now();
    const seconds = Math.max(0, (t - lastTickAt) / 1000);
    lastTickAt = t;
    if (sawUsage || !responseWithoutUsage) return;
    if (!fallbackLogged) {
      fallbackLogged = true;
      log('[Realtime] usage missing, using fallback meter');
    }
    spentMicros += Math.ceil(FALLBACK_MICROS_PER_SECOND * seconds);
  };

  const sendGoodbye = () => {
    goodbyeSent = true;
    const instructions = shutdownReason === 'budget' ? BUDGET_GOODBYE : PAUSE_GOODBYE;
    send({ type: 'response.create', response: { instructions } });
  };

  const shutdown = (reason) => {
    if (shutdownReason || ended) return;
    shutdownReason = reason;
    clearTimeout_(retryTimer);
    // Stop new responses (and so new cost), then have it say one last line.
    send({
      type: 'session.update',
      session: { type: 'realtime', audio: { input: { turn_detection: null } }, tools: [] },
    });
    if (!ws || ws.readyState !== 1) {
      // Still connecting: closing it fires `close`, which finishes up. Already
      // closed (waiting for a retry that was just cancelled): nothing will
      // fire, so finish up here, or the timers and the registry entry leak.
      const alreadyClosed = !ws || ws.readyState === 3;
      closeSocket();
      if (alreadyClosed) void finalize();
      return;
    }
    // A response.create while another response is mid-flight is rejected, so
    // wait for the in-flight one to finish first.
    if (inFlightResponses > 0) pendingGoodbye = true;
    else sendGoodbye();
    closeTimer = timers.setTimeout(closeSocket, SHUTDOWN_CLOSE_MS);
  };

  /** End the call itself. Usually a no-op: the phone has already hung up. */
  const endCall = () =>
    Promise.resolve()
      .then(() => hangup(callId))
      .then((out) => {
        // A 4xx is the call being over already. Anything else means it may still be running.
        if (out && !out.ok && !(out.status >= 400 && out.status < 500)) {
          warn('[Realtime] hang-up failed', { callId, status: out.status, message: out.message });
        }
      })
      .catch((err) => {
        warn('[Realtime] hang-up failed', { callId, message: err?.message || String(err) });
      });

  /** `immediate`: the server is going down, so hang up now and wait for it (no goodbye grace). */
  const finalize = async ({ immediate = false } = {}) => {
    if (ended) return;
    ended = true;
    timers.clearInterval(tickTimer);
    clearTimeout_(maxTimer);
    clearTimeout_(closeTimer);
    clearTimeout_(retryTimer);
    // Without this socket the call can't be metered or capped, so it must not
    // go on: end it on OpenAI's side. After a goodbye, give the phone time to
    // play it and hang up on its own first.
    // When OpenAI itself closed the socket normally, the call is already over:
    // a hang-up then just hangs until it times out, so skip it.
    let hangingUp = null;
    if (callEndedRemotely && !immediate) {
      /* nothing to end */
    } else if (goodbyeSent && !immediate) timers.setTimeout(endCall, HANGUP_AFTER_GOODBYE_MS);
    else hangingUp = endCall();
    meterFallback();
    await flush();
    if (immediate) await hangingUp;
    activeSidebands.delete(callId);
    const summary = {
      callId,
      user: String(userId).slice(0, 8),
      turns,
      seconds: Math.round((now() - startedAt) / 1000),
      micros: spentMicros,
      reason: shutdownReason || 'closed',
    };
    if (flushedMicros < spentMicros) summary.unflushedMicros = spentMicros - flushedMicros;
    log(`[Realtime] ${JSON.stringify(summary)}`);
    try {
      onEnd?.(summary);
    } catch (err) {
      warn('[Realtime] onEnd failed', { callId, message: err?.message });
    }
  };

  const shortId = String(callId).slice(-8);
  const clip = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

  /** One line per response: what was said, which tool was called, and where the cost went. */
  const logResponse = (response, micros) => {
    const out = Array.isArray(response?.output) ? response.output : [];
    const said = out
      .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
      .map((c) => c?.transcript || c?.text || '')
      .filter(Boolean)
      .join(' ');
    const tools = out
      .filter((item) => item?.type === 'function_call')
      .map((item) => `${item.name}(${clip(item.arguments)})`);
    const u = response?.usage || {};
    const inp = u.input_token_details || {};
    const outp = u.output_token_details || {};
    const cached = inp.cached_tokens_details || {};
    log(
      `[Realtime] response ${JSON.stringify({
        callId: shortId,
        status: response?.status,
        said: clip(said) || undefined,
        tools: tools.length ? tools : undefined,
        tokens: {
          inText: inp.text_tokens,
          inAudio: inp.audio_tokens,
          cachedText: cached.text_tokens,
          cachedAudio: cached.audio_tokens,
          outText: outp.text_tokens,
          outAudio: outp.audio_tokens,
        },
        micros,
      })}`
    );
  };

  const onMessage = (data) => {
    let evt;
    try {
      evt = JSON.parse(typeof data === 'string' ? data : data.toString());
    } catch {
      return;
    }
    switch (evt?.type) {
      case 'response.created':
        inFlightResponses += 1;
        break;
      case 'response.done': {
        inFlightResponses = Math.max(0, inFlightResponses - 1);
        turns += 1;
        const micros = usageToMicros(evt.response?.usage);
        logResponse(evt.response, micros);
        if (micros === null) {
          responseWithoutUsage = true;
        } else {
          sawUsage = true;
          spentMicros += micros;
        }
        if (shutdownReason) {
          if (pendingGoodbye && inFlightResponses === 0) {
            pendingGoodbye = null;
            sendGoodbye();
          } else if (goodbyeSent) {
            closeSocket();
          }
        } else if (overBudget()) {
          shutdown('budget');
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.completed':
        log(`[Realtime] heard ${JSON.stringify({ callId: shortId, text: clip(evt.transcript) })}`);
        spentMicros += transcriptionToMicros(evt);
        if (!shutdownReason && overBudget()) shutdown('budget');
        break;
      case 'error':
        warn('[Realtime] sideband error event', {
          callId,
          code: evt.error?.code,
          message: evt.error?.message,
        });
        break;
      default:
        break;
    }
  };

  const connect = () => {
    ws = new WebSocketImpl(`${REALTIME_WS_URL}?call_id=${encodeURIComponent(callId)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      handshakeTimeout: SIDEBAND_HANDSHAKE_MS,
    });
    ws.on('open', () => {
      opened = true;
      // Session fields OpenAI refused at call creation (spec section 15): set them now.
      if (sessionUpdateOnOpen && !shutdownReason) {
        send({ type: 'session.update', session: { type: 'realtime', ...sessionUpdateOnOpen } });
      }
    });
    ws.on('message', onMessage);
    ws.on('error', (err) => {
      warn('[Realtime] sideband socket error', { callId, message: err?.message || String(err) });
    });
    ws.on('close', (code) => {
      if (opened && !shutdownReason && code === 1000) callEndedRemotely = true;
      // Never got a connection: try again a couple of times, since without a
      // sideband this call is not metered or capped.
      if (!opened && !shutdownReason && !ended && retries < MAX_SIDEBAND_RETRIES) {
        retries += 1;
        retryTimer = timers.setTimeout(connect, 500 * retries);
        return;
      }
      if (!opened && !ended && !shutdownReason) {
        warn('[Realtime] sideband never connected, ending the call', { callId });
      }
      void finalize();
    });
  };

  tickTimer = timers.setInterval(() => {
    if (ended) return;
    meterFallback();
    void flush();
    if (!shutdownReason && overBudget()) shutdown('budget');
  }, tickMs);
  maxTimer = timers.setTimeout(() => shutdown('max_duration'), maxSessionMs);

  /**
   * The machine is shutting down (deploy / restart): save what this call has
   * spent and end it on OpenAI's side now, since nothing will meter it after
   * this process exits. Resolves when both are done. Never rejects.
   */
  const terminate = () => {
    if (ended) return Promise.resolve();
    if (!shutdownReason) shutdownReason = 'server_shutdown';
    clearTimeout_(retryTimer);
    const done = finalize({ immediate: true });
    closeSocket();
    return done;
  };

  activeSidebands.set(callId, { userId, shutdown, terminate });
  try {
    connect();
  } catch (err) {
    // The socket couldn't even be created (e.g. a bad header). Nothing will
    // fire `close`, so undo the registration and timers here; the caller
    // hangs up the call.
    ended = true;
    timers.clearInterval(tickTimer);
    clearTimeout_(maxTimer);
    activeSidebands.delete(callId);
    throw err;
  }

  return {
    shutdown,
    terminate,
    stats: () => ({ spentMicros, flushedMicros, turns, shutdownReason, ended }),
  };
}

// ── POST /realtime/call ───────────────────────────────────────────────────

export function realtimeEnabledFor(userId, env = process.env) {
  if (env.REALTIME_ENABLED === '1') return true;
  const allow = String(env.REALTIME_ALLOWLIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allow.includes(String(userId));
}

export { MAX_REALTIME_BODY_BYTES };

/** Which optional session fields `/v1/realtime/calls` has refused on this machine (spec section 15). */
const sessionShape = { dropMaxOutputTokens: false, toolsOverSideband: false };

/**
 * The whole route after authentication, as a function that returns
 * { status, body }. chat.mjs only authenticates, supplies `readJson`, and
 * writes the result out.
 *
 * Every non-200 carries `fallback: true`, so the phone switches to the relay
 * pipeline instead of showing an error.
 */
export async function handleRealtimeCall({
  userId,
  accessToken,
  sb,
  apiKey,
  readJson,
  env = process.env,
  deps = {},
}) {
  const allowanceFor = deps.rpcVoiceAllowance || rpcVoiceAllowance;
  const createCall = deps.createRealtimeCall || createRealtimeCall;
  const attach = deps.attachSideband || attachSideband;
  const hangupCall = deps.hangupRealtimeCall || hangupRealtimeCall;
  const error = deps.error || console.warn;
  const recordCall = deps.recordVoiceCall || recordVoiceCall;
  /** Best effort: a logging failure never affects the call. */
  const logCall = (row) => {
    Promise.resolve()
      .then(() => recordCall(row))
      .catch((err) => error('[Realtime] voice call log failed', err?.message || err));
  };

  if (!sb || !userId || !accessToken) {
    return { status: 503, body: { error: 'Realtime unavailable', fallback: true } };
  }
  if (!realtimeEnabledFor(userId, env)) {
    return { status: 503, body: { error: 'Realtime disabled', fallback: true } };
  }

  let body;
  try {
    body = await readJson();
  } catch {
    return { status: 400, body: { error: 'Invalid JSON body' } };
  }
  const sdp = body?.sdp;
  if (typeof sdp !== 'string' || !sdp.startsWith('v=') || sdp.length > MAX_SDP_LENGTH) {
    return { status: 400, body: { error: 'Invalid SDP offer' } };
  }

  let voiceAllowance;
  try {
    voiceAllowance = await allowanceFor(sb, accessToken);
  } catch (err) {
    error('[Realtime] allowance check failed', err?.message || err);
    return { status: 502, body: { error: 'Could not check voice allowance', fallback: true } };
  }
  if (!(voiceAllowance.remainingMicros >= MIN_REMAINING_MICROS)) {
    // `code` lets the phone tell a used-up day (worth a "resets tomorrow"
    // notice) from a plan with no voice time at all (trial ended), and both
    // from the request rate limiter's own 429, which has no code.
    const noPlan = !(voiceAllowance.limitMicros > 0);
    logCall({
      user_id: userId,
      call_id: null,
      plan_id: voiceAllowance.planId ?? null,
      used_before_micros: voiceAllowance.usedMicros ?? null,
      limit_micros: voiceAllowance.limitMicros ?? null,
      end_reason: noPlan ? 'refused_no_plan' : 'refused_budget',
    });
    return {
      status: 429,
      body: {
        error: noPlan ? 'Natural voice is not on this plan' : 'Voice time used up for today',
        code: noPlan ? 'voice_not_in_plan' : 'voice_budget_used',
        fallback: true,
        voiceAllowance,
      },
    };
  }

  const session = buildRealtimeSession({
    vocabulary: body.vocabulary,
    localDate: body.localDate,
    timezone: body.timezone,
  });

  // Spec section 15: if OpenAI refuses the session because of `max_output_tokens`,
  // `tools` or `tool_choice`, drop `max_output_tokens` first; if the tools are
  // still refused, start without them and set them over the sideband instead.
  // What worked is remembered, so later calls don't repeat the failed attempts.
  const shape = deps.sessionShape || sessionShape;
  let call;
  let toolsOverSideband = null;
  for (;;) {
    const attempt = { ...session };
    if (shape.dropMaxOutputTokens) delete attempt.max_output_tokens;
    if (shape.toolsOverSideband) {
      toolsOverSideband = { tools: session.tools, tool_choice: session.tool_choice };
      delete attempt.tools;
      delete attempt.tool_choice;
    }
    try {
      call = await createCall({ apiKey, sdp, session: attempt, safetyId: safetyIdFor(userId) });
      break;
    } catch (err) {
      const detail = typeof err?.body === 'string' ? err.body : '';
      const clientError = err?.status >= 400 && err?.status < 500;
      const namesField = /max_output_tokens|tool_choice|tools/.test(detail);
      error('[Realtime] call creation failed', {
        status: err?.status,
        message: err?.message,
        body: detail.slice(0, 500) || undefined,
      });
      if (clientError && namesField && !shape.dropMaxOutputTokens) {
        shape.dropMaxOutputTokens = true;
        continue;
      }
      if (clientError && /tool_choice|tools/.test(detail) && !shape.toolsOverSideband) {
        shape.toolsOverSideband = true;
        continue;
      }
      return { status: 502, body: { error: 'Could not start voice', fallback: true } };
    }
  }

  try {
    attach({
      apiKey,
      callId: call.callId,
      userId,
      budget: {
        usedMicros: voiceAllowance.usedMicros || 0,
        limitMicros: voiceAllowance.limitMicros,
      },
      ...(toolsOverSideband ? { sessionUpdateOnOpen: toolsOverSideband } : {}),
      onEnd: (summary) =>
        logCall(
          voiceCallRow({ userId, callId: call.callId, allowance: voiceAllowance, summary })
        ),
    });
  } catch (err) {
    // The call exists but can't be metered or capped: end it, and let the
    // phone use the relay pipeline.
    error('[Realtime] sideband attach failed, ending the call', {
      callId: call.callId,
      message: err?.message,
    });
    await hangupCall({ apiKey, callId: call.callId });
    return { status: 502, body: { error: 'Could not start voice', fallback: true } };
  }

  return {
    status: 200,
    body: { sdp: call.answerSdp, callId: call.callId, voiceAllowance },
  };
}
