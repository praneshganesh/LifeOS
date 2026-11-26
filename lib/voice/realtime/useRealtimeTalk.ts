/**
 * Owns a Realtime Talk call: connects, feeds server events through the pure
 * reducer, runs the model's tool calls on the phone (strictly one at a time),
 * and handles idle timeout, server-initiated stop and hang-up.
 *
 * The component supplies `runTool` (the existing Talk turn) and decides what to
 * do when realtime can't be used (`onFallback`) or the call ends (`onEnded`).
 */
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { localDayKey } from '@/lib/dates';
import {
  RealtimeUnavailableError,
  startRealtimeCall,
  type RealtimeCall,
  type RealtimeHandlers,
} from '@/lib/voice/realtime/realtimeClient';
import { initialRtState, reduce, type RtEvent, type RtState } from '@/lib/voice/realtime/realtimeReducer';

export type ToolResult = Record<string, unknown>;

export type UseRealtimeTalkOptions = {
  /** Talk overlay open and realtime chosen as the engine. */
  enabled: boolean;
  vocabulary: string[];
  /** Run a tool the model called. Never throws into the loop: errors become tool output. */
  runTool: (name: string, args: any) => Promise<ToolResult>;
  /**
   * Realtime can't be used: switch to the relay pipeline. `status` is the
   * server's HTTP status when it answered, `code` its reason code if it gave one.
   */
  onFallback: (reason: string, status?: number, code?: string) => void;
  /** The call ended (hang up, idle, server stop, connection lost). Called once per call. */
  onEnded: () => void;
  /** Spoken replies on or off (off = text only). */
  speakReplies: boolean;
  /** Called ~8 times a second during a live call with mic and assistant loudness (0..1). */
  onAudioLevels?: (mic: number, remote: number) => void;
};

/** 45 s with nobody talking ends the call. */
export const IDLE_TIMEOUT_MS = 45_000;
/** After the server turns turn-detection off, hang up once the goodbye ends, or after this. */
export const SERVER_STOP_GRACE_MS = 6_000;
/**
 * A call cut from outside this soon after connecting never really got going
 * (the server ends calls it cannot meter): use the relay pipeline instead of
 * leaving the user at "Tap to talk".
 */
export const EARLY_DROP_MS = 30_000;

type Action = { evt: RtEvent; now: number };

function rtReducer(state: RtState, action: Action): RtState {
  return reduce(state, action.evt, action.now);
}

function deviceTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export function useRealtimeTalk(options: UseRealtimeTalkOptions) {
  const { enabled, speakReplies } = options;
  const [state, dispatch] = useReducer(rtReducer, undefined, () => initialRtState(Date.now()));
  const [micMuted, setMicMuted] = useState(false);
  const [ready, setReady] = useState(false);
  const [toolTick, setToolTick] = useState(0);
  /** A tool call is running on the phone. The mic is off meanwhile. */
  const [toolRunning, setToolRunning] = useState(false);

  const callRef = useRef<RealtimeCall | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** True whenever no call is live (also before the first one). */
  const endedRef = useRef(true);
  const toolBusyRef = useRef(false);
  const lastModalitiesRef = useRef<'audio' | 'text'>('audio');
  const stopArmedRef = useRef(false);
  const connectedAtRef = useRef(0);

  // Latest values for callbacks that outlive a render.
  const pendingRef = useRef(state.pendingToolCalls);
  pendingRef.current = state.pendingToolCalls;
  const vocabRef = useRef(options.vocabulary);
  vocabRef.current = options.vocabulary;
  const runToolRef = useRef(options.runTool);
  runToolRef.current = options.runTool;
  const onFallbackRef = useRef(options.onFallback);
  onFallbackRef.current = options.onFallback;
  const onEndedRef = useRef(options.onEnded);
  onEndedRef.current = options.onEnded;
  const onAudioLevelsRef = useRef(options.onAudioLevels);
  onAudioLevelsRef.current = options.onAudioLevels;

  const emit = useCallback((evt: RtEvent) => dispatch({ evt, now: Date.now() }), []);

  /**
   * End the call. Idempotent. `silent` skips onEnded: used when the owner
   * itself is closing the overlay or switching engines. `dropped` means the
   * call was ended from outside (the server, or a lost connection).
   */
  const finishCall = useCallback(
    ({ silent = false, dropped = false }: { silent?: boolean; dropped?: boolean } = {}) => {
      const wasLive = !endedRef.current;
      endedRef.current = true;
      abortRef.current?.abort();
      const call = callRef.current;
      callRef.current = null;
      setReady(false);
      call?.close();
      if (wasLive) {
        emit({ type: 'local.closed' });
        if (silent) return;
        const early = dropped && Date.now() - connectedAtRef.current < EARLY_DROP_MS;
        if (early) onFallbackRef.current('Voice call dropped');
        else onEndedRef.current();
      }
    },
    [emit]
  );

  const hangUp = useCallback(() => finishCall(), [finishCall]);

  // ── Connect / disconnect ──────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    abortRef.current = controller;
    endedRef.current = false;
    toolBusyRef.current = false;
    lastModalitiesRef.current = 'audio';
    stopArmedRef.current = false;
    setMicMuted(false);
    emit({ type: 'local.reset' });

    const seen = new Set<string>();
    const handlers: RealtimeHandlers = {
      onEvent: (evt) => {
        if (__DEV__ && !seen.has(evt.type)) {
          // Log each event type once so the real payload shapes can be checked on device (spec section 15).
          seen.add(evt.type);
          console.log('[Realtime] first', evt.type, JSON.stringify(evt).slice(0, 600));
        }
        emit(evt);
      },
      onRemoteAudioStarted: () => {
        if (__DEV__) console.log('[Realtime] remote audio track started');
      },
      // 'remote' / 'failed' mid-call. Our own close() lands here too and is a no-op.
      onClosed: (reason) => finishCall({ dropped: reason !== 'local' }),
    };

    void (async () => {
      try {
        const call = await startRealtimeCall({
          vocabulary: vocabRef.current,
          localDate: localDayKey(),
          timezone: deviceTimezone(),
          handlers,
          signal: controller.signal,
        });
        if (controller.signal.aborted || endedRef.current) {
          call.close();
          return;
        }
        callRef.current = call;
        connectedAtRef.current = Date.now();
        emit({ type: 'local.connected' });
        setReady(true);
      } catch (err) {
        if (controller.signal.aborted || endedRef.current) return;
        endedRef.current = true;
        emit({ type: 'local.closed' });
        const unavailable = err instanceof RealtimeUnavailableError ? err : null;
        onFallbackRef.current(
          unavailable?.message || 'Voice could not start',
          unavailable?.status,
          unavailable?.code
        );
      }
    })();

    return () => {
      controller.abort();
      finishCall({ silent: true });
    };
  }, [enabled, emit, finishCall]);

  // ── Tool loop: one call at a time, in order ───────────────────────────
  useEffect(() => {
    if (!ready || toolBusyRef.current) return;
    const next = state.pendingToolCalls[0];
    const call = callRef.current;
    if (!next || !call) return;

    toolBusyRef.current = true;
    setToolRunning(true);
    emit({ type: 'local.tool_started', callId: next.callId });

    void (async () => {
      let result: ToolResult;
      let args: unknown;
      try {
        args = next.args ? JSON.parse(next.args) : {};
      } catch {
        args = undefined;
      }
      if (!args || typeof args !== 'object') {
        result = { error: 'bad arguments' };
      } else {
        try {
          result = await runToolRef.current(next.name, args);
        } catch {
          result = { error: 'tool failed' };
        }
      }

      // The call this tool belonged to is gone (Talk was closed, maybe reopened):
      // its result must not be sent into a different call, and that call's
      // loop owns the busy flag now.
      if (callRef.current !== call) return;
      const live = call;
      if (!endedRef.current) {
        live.send({
          type: 'conversation.item.create',
          item: {
            type: 'function_call_output',
            call_id: next.callId,
            output: JSON.stringify(result ?? {}),
          },
        });
        // If the model made several calls at once, let it answer once, with every result in.
        // Compare by id: the reducer may not have dropped this call from the queue yet.
        const stillWaiting = pendingRef.current.some((c) => c.callId !== next.callId);
        if (!stillWaiting) live.send({ type: 'response.create' });
      }
      toolBusyRef.current = false;
      setToolRunning(false);
      setToolTick((t) => t + 1);
    })();
  }, [ready, state.pendingToolCalls, toolTick, emit]);

  // ── Spoken replies on / off ───────────────────────────────────────────
  useEffect(() => {
    if (!ready) return;
    const want = speakReplies ? 'audio' : 'text';
    if (lastModalitiesRef.current === want) return;
    lastModalitiesRef.current = want;
    callRef.current?.send({
      type: 'session.update',
      session: { type: 'realtime', output_modalities: [want] },
    });
  }, [ready, speakReplies]);

  // ── Audio levels for the orb ──────────────────────────────────────────
  useEffect(() => {
    if (!ready) return;
    let inFlight = false;
    const timer = setInterval(() => {
      const call = callRef.current;
      if (!call || inFlight || !onAudioLevelsRef.current) return;
      inFlight = true;
      void call
        .getAudioLevels()
        .then(({ mic, remote }) => {
          if (callRef.current === call) onAudioLevelsRef.current?.(mic, remote);
        })
        .finally(() => {
          inFlight = false;
        });
    }, 120);
    return () => {
      clearInterval(timer);
      onAudioLevelsRef.current?.(0, 0);
    };
  }, [ready]);

  // ── Mic: off while Saavi talks or works ───────────────────────────────
  // On a speakerphone the mic hears Saavi's own voice and the room. That
  // started phantom turns ("Quick update: still checking…") and cut replies
  // off. So the mic is half-duplex: off while a tool runs and while the reply
  // plays (tap the orb to interrupt), back on a beat after the voice stops.
  const holdMic = toolRunning || state.audioPlaying;
  const [micHeld, setMicHeld] = useState(false);
  useEffect(() => {
    if (holdMic) {
      setMicHeld(true);
      return;
    }
    // Let the last syllable leave the speaker before listening again.
    const timer = setTimeout(() => setMicHeld(false), 350);
    return () => clearTimeout(timer);
  }, [holdMic]);
  useEffect(() => {
    if (ready) callRef.current?.setMicEnabled(!micMuted && !micHeld);
  }, [ready, micMuted, micHeld]);

  /** Stop Saavi mid-reply (the orb tap): cancel the response and drop queued audio. */
  const interrupt = useCallback(() => {
    const call = callRef.current;
    if (!call) return;
    call.send({ type: 'response.cancel' });
    call.send({ type: 'output_audio_buffer.clear' });
    emit({ type: 'local.audio_stopped' });
  }, [emit]);

  // ── Idle timeout ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!ready || state.phase !== 'listening') return;
    const remaining = IDLE_TIMEOUT_MS - (Date.now() - state.lastSpeechAt);
    const timer = setTimeout(() => finishCall(), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [ready, state.phase, state.lastSpeechAt, finishCall]);

  // ── Server stopped the conversation (budget / max duration) ───────────
  useEffect(() => {
    if (!ready || !state.serverStopped) return;
    const timer = setTimeout(() => finishCall(), SERVER_STOP_GRACE_MS);
    return () => clearTimeout(timer);
  }, [ready, state.serverStopped, finishCall]);

  useEffect(() => {
    if (!state.serverStopped) {
      stopArmedRef.current = false;
      return;
    }
    if (state.audioPlaying) {
      stopArmedRef.current = true;
      return;
    }
    if (!stopArmedRef.current) return;
    // The goodbye has played; let the last syllable land, then hang up.
    const timer = setTimeout(() => finishCall(), 400);
    return () => clearTimeout(timer);
  }, [state.serverStopped, state.audioPlaying, finishCall]);

  // ── No playback events: estimated end of speech ───────────────────────
  useEffect(() => {
    if (state.fallbackStopInMs == null) return;
    const timer = setTimeout(() => emit({ type: 'local.audio_stopped' }), state.fallbackStopInMs);
    return () => clearTimeout(timer);
  }, [state.fallbackSeq, state.fallbackStopInMs, emit]);

  return { state, micMuted, setMicMuted, hangUp, interrupt, ready };
}
