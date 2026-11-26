/**
 * Pure event reducer for Realtime Talk. No React Native imports, so it runs
 * (and is unit-tested) in Node.
 *
 * It turns the stream of OpenAI Realtime server events (plus a few local
 * events from the hook) into what the Talk UI shows:
 *  - the orb phase,
 *  - the user's FINAL transcript (never interim text, never rewritten),
 *  - the assistant's captions, held back until its voice actually starts,
 *  - function calls the phone has to run.
 */

export type RtPhase = 'connecting' | 'listening' | 'userSpeaking' | 'thinking' | 'speaking' | 'ended';

export type RealtimeServerEvent = { type: string; [key: string]: any };

export type LocalEvent =
  | { type: 'local.reset' }
  | { type: 'local.tool_started'; callId: string }
  | { type: 'local.audio_stopped' }
  | { type: 'local.closed' };

export type RtToolCall = { callId: string; name: string; args: string };

export type RtState = {
  phase: RtPhase;
  /** Last FINAL user transcript only. */
  userText: string;
  /** Captions for the current reply. */
  assistantText: string;
  /** Transcript deltas that arrived before the audio started. */
  pendingCaption: string;
  audioPlaying: boolean;
  pendingToolCalls: RtToolCall[];
  /** The server turned turn detection off (voice budget or max duration). */
  serverStopped: boolean;
  /** Last user or assistant speech activity. Drives the idle timeout. */
  lastSpeechAt: number;
  /** An `output_audio_buffer.*` event has arrived at least once on this call. */
  audioEventsSeen: boolean;
  /**
   * The first `response.done` came and went without any `output_audio_buffer.*`
   * events: this platform doesn't send them, so captions aren't gated on them
   * and the end of speech is estimated (spec section 15).
   */
  audioEventsMissing: boolean;
  /** Set on `response.done` in the fallback: the hook starts a timer for this long. */
  fallbackStopInMs: number | null;
  /** Bumps each time `fallbackStopInMs` is armed, so the hook can react to every one. */
  fallbackSeq: number;
  /** Caption words already accounted for by an earlier fallback estimate in this reply. */
  fallbackWordsCounted: number;
};

export type RtEvent = RealtimeServerEvent | LocalEvent;

/** ~330 ms per spoken word, the fallback estimate when playback events are missing. */
export const MS_PER_SPOKEN_WORD = 330;

export function initialRtState(now = 0): RtState {
  return {
    phase: 'connecting',
    userText: '',
    assistantText: '',
    pendingCaption: '',
    audioPlaying: false,
    pendingToolCalls: [],
    serverStopped: false,
    lastSpeechAt: now,
    audioEventsSeen: false,
    audioEventsMissing: false,
    fallbackStopInMs: null,
    fallbackSeq: 0,
    fallbackWordsCounted: 0,
  };
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function appendCaption(state: RtState, delta: string): RtState {
  if (!delta) return state;
  // Captions follow the voice: held until playback starts, unless this
  // platform never reports playback (then they start at the first delta).
  if (state.audioPlaying || state.audioEventsMissing) {
    return { ...state, assistantText: state.assistantText + delta };
  }
  return { ...state, pendingCaption: state.pendingCaption + delta };
}

function audioStopped(state: RtState, now: number): RtState {
  if (state.phase === 'ended') return state;
  return {
    ...state,
    audioPlaying: false,
    fallbackStopInMs: null,
    // A tool call may still be waiting even though the preamble finished.
    phase: state.pendingToolCalls.length ? 'thinking' : 'listening',
    // The idle clock restarts when the assistant finishes talking, so a long
    // reply doesn't eat into the user's 45 s.
    lastSpeechAt: now,
  };
}

export function reduce(state: RtState, evt: RtEvent, now: number): RtState {
  switch (evt.type) {
    case 'local.reset':
      return initialRtState(now);

    case 'local.closed':
      return { ...state, phase: 'ended', audioPlaying: false, fallbackStopInMs: null };

    case 'local.tool_started': {
      const callId = (evt as { callId: string }).callId;
      return {
        ...state,
        pendingToolCalls: state.pendingToolCalls.filter((c) => c.callId !== callId),
        phase: state.phase === 'ended' ? 'ended' : 'thinking',
      };
    }

    case 'local.audio_stopped':
      return audioStopped(state, now);
  }

  if (state.phase === 'ended') return state;

  switch (evt.type) {
    case 'session.created':
      return state.phase === 'connecting' ? { ...state, phase: 'listening', lastSpeechAt: now } : state;

    case 'session.updated': {
      const stopped = (evt as RealtimeServerEvent).session?.audio?.input?.turn_detection === null;
      return stopped && !state.serverStopped ? { ...state, serverStopped: true } : state;
    }

    case 'input_audio_buffer.speech_started':
      return {
        ...state,
        phase: 'userSpeaking',
        // The last turn's words must not flash while this turn's transcript is still on its way.
        userText: '',
        assistantText: '',
        pendingCaption: '',
        // The user talking over the reply cuts the voice off.
        audioPlaying: false,
        fallbackStopInMs: null,
        fallbackWordsCounted: 0,
        lastSpeechAt: now,
      };

    case 'input_audio_buffer.speech_stopped':
      return { ...state, phase: 'thinking' };

    case 'conversation.item.input_audio_transcription.completed': {
      // Final only. The interim `.delta` events are ignored on purpose.
      const transcript = typeof evt.transcript === 'string' ? evt.transcript.trim() : '';
      return { ...state, userText: transcript };
    }

    case 'response.created': {
      const text = state.assistantText;
      // A reply can span two responses (a spoken lead-in, then the answer after the tool).
      return text && !/\s$/.test(text) ? { ...state, assistantText: `${text} ` } : state;
    }

    case 'response.output_audio_transcript.delta':
      return appendCaption(state, typeof evt.delta === 'string' ? evt.delta : '');

    case 'response.output_text.delta':
      // Text mode (speak replies off): no audio to wait for.
      return typeof evt.delta === 'string' && evt.delta
        ? { ...state, assistantText: state.assistantText + evt.delta }
        : state;

    case 'output_audio_buffer.started':
      return {
        ...state,
        audioEventsSeen: true,
        // Real playback events do arrive (e.g. after a text-only stretch): gate captions on them again.
        audioEventsMissing: false,
        audioPlaying: true,
        phase: 'speaking',
        assistantText: state.assistantText + state.pendingCaption,
        pendingCaption: '',
      };

    case 'output_audio_buffer.stopped':
    case 'output_audio_buffer.cleared':
      return audioStopped({ ...state, audioEventsSeen: true }, now);

    case 'response.done': {
      const response = (evt as RealtimeServerEvent).response ?? {};
      const output: any[] = Array.isArray(response.output) ? response.output : [];
      // A reply the user talked over is dead: don't run its tool call.
      const cancelled = response.status === 'cancelled';
      const calls: RtToolCall[] = cancelled
        ? []
        : output
            .filter((item) => item && item.type === 'function_call' && item.call_id)
            .map((item) => ({
              callId: String(item.call_id),
              name: String(item.name ?? ''),
              args: typeof item.arguments === 'string' ? item.arguments : '',
            }));

      let next: RtState = calls.length
        ? { ...state, pendingToolCalls: [...state.pendingToolCalls, ...calls], phase: 'thinking' }
        : state;

      // No playback events ever arrived: show what was said, and guess when it ends.
      if (!next.audioEventsSeen && !cancelled) {
        const caption = next.assistantText + next.pendingCaption;
        const words = wordCount(caption);
        const remaining = Math.max(0, words - next.fallbackWordsCounted);
        const speaking = remaining > 0 && !calls.length;
        next = {
          ...next,
          audioEventsMissing: true,
          assistantText: caption,
          pendingCaption: '',
          ...(speaking
            ? {
                audioPlaying: true,
                phase: 'speaking' as const,
                fallbackStopInMs: remaining * MS_PER_SPOKEN_WORD,
                fallbackSeq: next.fallbackSeq + 1,
                fallbackWordsCounted: words,
              }
            : {}),
        };
      }
      return next;
    }

    default:
      return state;
  }
}
