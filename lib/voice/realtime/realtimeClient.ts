/**
 * WebRTC connection to the OpenAI Realtime API, brokered by our server.
 *
 * The phone builds an SDP offer and posts it to `POST /realtime/call`. The
 * server attaches the session config and its own OpenAI key and returns the
 * answer, so the phone never holds an OpenAI credential. Audio flows over the
 * peer connection; events and tool calls flow over the `oai-events` data
 * channel.
 *
 * `react-native-webrtc` and `react-native-incall-manager` are native modules
 * missing from older binaries, so they are `require`d lazily, only after
 * `realtimeTalkAvailable()` has said yes.
 */
import { siblingApiUrl } from '@/lib/voice/talkVoiceCore';
import { talkChatUrl, voiceHeaders } from '@/lib/voice/talkVoice';
import type { RealtimeServerEvent } from '@/lib/voice/realtime/realtimeReducer';

export type RealtimeHandlers = {
  /** Every parsed data-channel message. */
  onEvent: (evt: RealtimeServerEvent) => void;
  onRemoteAudioStarted?: () => void;
  onClosed: (reason: 'local' | 'remote' | 'failed') => void;
};

export type RealtimeCall = {
  callId: string;
  /** JSON over the data channel. Silently dropped if the channel isn't open. */
  send: (evt: object) => void;
  /** Mute / unmute the local mic track. */
  setMicEnabled: (on: boolean) => void;
  /**
   * Current loudness, 0..1, of the user's mic and of the assistant's voice,
   * from WebRTC stats. Zeros if the stats don't carry levels.
   */
  getAudioLevels: () => Promise<{ mic: number; remote: number }>;
  /** Idempotent. */
  close: () => void;
};

/**
 * Realtime can't start. `fallback` says whether the app should switch to the
 * relay pipeline (almost always yes). `status` is the server's HTTP status when
 * it answered, so the UI can tell "budget used up" (429) from a glitch.
 */
export class RealtimeUnavailableError extends Error {
  fallback: boolean;
  status?: number;
  /** The server's reason code, e.g. 'voice_budget_used' or 'voice_not_in_plan' on a 429. */
  code?: string;

  constructor({
    fallback = true,
    status,
    code,
    message,
  }: { fallback?: boolean; status?: number; code?: string; message: string }) {
    super(message);
    Object.setPrototypeOf(this, RealtimeUnavailableError.prototype);
    this.name = 'RealtimeUnavailableError';
    this.fallback = fallback;
    this.status = status;
    this.code = code;
  }
}

// ── Minimal structural types for the parts of react-native-webrtc we use ────

type Listener = (ev?: any) => void;

type TrackLike = { enabled: boolean; stop: () => void };
type StreamLike = { getTracks: () => TrackLike[]; getAudioTracks: () => TrackLike[] };
type ChannelLike = {
  readyState: string;
  send: (data: string) => void;
  close: () => void;
  addEventListener: (type: string, cb: Listener) => void;
  removeEventListener: (type: string, cb: Listener) => void;
};
type PeerLike = {
  connectionState: string;
  iceGatheringState: string;
  localDescription: { sdp: string } | null;
  addTrack: (track: TrackLike, stream: StreamLike) => unknown;
  createDataChannel: (label: string) => ChannelLike;
  createOffer: () => Promise<{ type: string; sdp?: string }>;
  setLocalDescription: (desc: { type: string; sdp?: string }) => Promise<void>;
  setRemoteDescription: (desc: { type: 'answer'; sdp: string }) => Promise<void>;
  getStats: () => Promise<{ forEach: (cb: (report: any) => void) => void }>;
  addEventListener: (type: string, cb: Listener) => void;
  removeEventListener: (type: string, cb: Listener) => void;
  close: () => void;
};
type WebRTCLib = {
  RTCPeerConnection: new (config: { iceServers: unknown[] }) => PeerLike;
  mediaDevices: { getUserMedia: (constraints: object) => Promise<StreamLike> };
};
type InCallManagerLike = {
  start: (opts: { media: 'audio' | 'video' }) => void;
  stop: () => void;
  setForceSpeakerphoneOn: (on: boolean) => void;
};

function loadWebRTC(): WebRTCLib {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('react-native-webrtc') as WebRTCLib;
}

function loadInCallManager(): InCallManagerLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('react-native-incall-manager');
  return (mod?.default ?? mod) as InCallManagerLike;
}

// OpenAI's endpoint has public candidates in its answer and the phone starts
// the connectivity checks, so the offer doesn't need to wait for gathering
// (OpenAI's own examples post it at once). A short wait picks up host
// candidates for free; 1.5 s here was most of the "Connecting" delay.
const ICE_WAIT_MS = 300;
const POST_TIMEOUT_MS = 8000;
const CONNECT_TIMEOUT_MS = 8000;
const DISCONNECT_GRACE_MS = 3000;

function unavailable(
  message: string,
  opts: { fallback?: boolean; status?: number; code?: string } = {}
) {
  return new RealtimeUnavailableError({ message, ...opts });
}

/** Resolve when ICE gathering finishes, or after `ms`, whichever is first. */
function waitForIce(pc: PeerLike, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

async function postOffer(body: object): Promise<{ sdp: string; callId: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const headers = await voiceHeaders();
    let res: Response;
    try {
      res = await fetch(siblingApiUrl(talkChatUrl(), 'realtime/call'), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      throw unavailable('Could not reach the voice server');
    }
    const data = (await res.json().catch(() => null)) as {
      sdp?: string;
      callId?: string;
      error?: string;
      code?: string;
      fallback?: boolean;
    } | null;
    if (!res.ok) {
      throw unavailable(data?.error || `Voice server said ${res.status}`, {
        // The server marks every failure fallback: true. Default to it anyway.
        fallback: data?.fallback !== false,
        status: res.status,
        code: typeof data?.code === 'string' ? data.code : undefined,
      });
    }
    if (!data?.sdp || !data.callId) throw unavailable('Voice server sent no answer', { status: res.status });
    return { sdp: data.sdp, callId: data.callId };
  } finally {
    clearTimeout(timer);
  }
}

export async function startRealtimeCall(opts: {
  vocabulary: string[];
  localDate: string;
  timezone?: string;
  handlers: RealtimeHandlers;
  /** Abort to cancel a call that is still connecting (e.g. the overlay closed). */
  signal?: AbortSignal;
}): Promise<RealtimeCall> {
  const { handlers, signal } = opts;

  let webrtc: WebRTCLib;
  let incall: InCallManagerLike;
  try {
    webrtc = loadWebRTC();
    incall = loadInCallManager();
  } catch {
    throw unavailable('WebRTC is not available in this build');
  }

  let pc: PeerLike | null = null;
  let dc: ChannelLike | null = null;
  let stream: StreamLike | null = null;
  let audioTrack: TrackLike | null = null;
  let incallStarted = false;
  let finished = false;
  let established = false;
  let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let remoteAudioSignalled = false;

  /** Release everything. Safe to call more than once. */
  const teardown = () => {
    if (disconnectTimer) clearTimeout(disconnectTimer);
    disconnectTimer = null;
    try {
      stream?.getTracks().forEach((t) => t.stop());
      audioTrack?.stop();
    } catch {
      /* already stopped */
    }
    try {
      dc?.close();
    } catch {
      /* already closed */
    }
    try {
      pc?.close();
    } catch {
      /* already closed */
    }
    if (incallStarted) {
      incallStarted = false;
      try {
        incall.stop();
      } catch {
        /* ignore */
      }
    }
  };

  const finish = (reason: 'local' | 'remote' | 'failed') => {
    if (finished) return;
    finished = true;
    teardown();
    if (established) handlers.onClosed(reason);
  };

  const guard = () => {
    if (signal?.aborted) throw unavailable('Voice start was cancelled', { fallback: false });
  };

  try {
    // 1. Audio session: loudspeaker, not the earpiece.
    incall.start({ media: 'audio' });
    incallStarted = true;
    incall.setForceSpeakerphoneOn(true);

    // 2. Microphone.
    try {
      stream = await webrtc.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch {
      throw unavailable('Microphone is not available');
    }
    guard();
    audioTrack = stream.getAudioTracks()[0] ?? null;
    if (!audioTrack) throw unavailable('No microphone track');

    // 3. Peer connection. OpenAI's candidates arrive inside the answer SDP.
    pc = new webrtc.RTCPeerConnection({ iceServers: [] });
    const peer = pc;
    peer.addTrack(audioTrack, stream);

    // 4. Data channel BEFORE the offer, so it is part of the SDP.
    dc = peer.createDataChannel('oai-events');
    const channel = dc;
    let channelOpen = channel.readyState === 'open';
    channel.addEventListener('open', () => {
      channelOpen = true;
    });
    channel.addEventListener('message', (ev: { data?: unknown }) => {
      if (finished || typeof ev?.data !== 'string') return;
      let evt: RealtimeServerEvent;
      try {
        evt = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (evt && typeof evt.type === 'string') handlers.onEvent(evt);
    });
    channel.addEventListener('close', () => finish('remote'));
    peer.addEventListener('track', () => {
      if (remoteAudioSignalled) return;
      remoteAudioSignalled = true;
      handlers.onRemoteAudioStarted?.();
    });

    // 5. Offer, then wait for candidates (or 1.5 s).
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    guard();
    await waitForIce(peer, ICE_WAIT_MS);
    guard();
    const sdp = peer.localDescription?.sdp ?? offer.sdp;
    if (!sdp) throw unavailable('Could not build a voice offer');

    // 6. Ask our server to start the call.
    const answer = await postOffer({
      sdp,
      vocabulary: opts.vocabulary,
      localDate: opts.localDate,
      timezone: opts.timezone,
    });
    guard();

    // 7-8. Connect, and wait until audio and events can actually flow.
    await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const check = () => {
        if (finished || peer.connectionState === 'failed' || peer.connectionState === 'closed') {
          cleanup();
          reject(unavailable('Voice connection failed'));
        } else if (peer.connectionState === 'connected' && channelOpen) {
          cleanup();
          resolve();
        }
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        peer.removeEventListener('connectionstatechange', check);
        channel.removeEventListener('open', check);
        channel.removeEventListener('close', check);
      };
      timer = setTimeout(() => {
        cleanup();
        reject(unavailable('Voice connection timed out'));
      }, CONNECT_TIMEOUT_MS);
      peer.addEventListener('connectionstatechange', check);
      channel.addEventListener('open', check);
      channel.addEventListener('close', check);
      check();
    });
    guard();

    // 9. Connected: from here a drop is a mid-call failure, not a start failure.
    established = true;
    peer.addEventListener('connectionstatechange', () => {
      const state = peer.connectionState;
      if (state === 'connected') {
        if (disconnectTimer) clearTimeout(disconnectTimer);
        disconnectTimer = null;
      } else if (state === 'failed') {
        finish('failed');
      } else if (state === 'closed') {
        finish('remote');
      } else if (state === 'disconnected' && !disconnectTimer) {
        disconnectTimer = setTimeout(() => finish('failed'), DISCONNECT_GRACE_MS);
      }
    });

    return {
      callId: answer.callId,
      send: (evt) => {
        if (finished || channel.readyState !== 'open') return;
        try {
          channel.send(JSON.stringify(evt));
        } catch {
          /* channel closing */
        }
      },
      setMicEnabled: (on) => {
        if (audioTrack) audioTrack.enabled = on;
      },
      getAudioLevels: async () => {
        const levels = { mic: 0, remote: 0 };
        if (finished) return levels;
        try {
          const stats = await peer.getStats();
          stats.forEach((r) => {
            if (!r || r.kind !== 'audio' || typeof r.audioLevel !== 'number') return;
            if (r.type === 'media-source') levels.mic = Math.max(levels.mic, r.audioLevel);
            else if (r.type === 'inbound-rtp') levels.remote = Math.max(levels.remote, r.audioLevel);
          });
        } catch {
          /* closing, or stats not available */
        }
        return levels;
      },
      close: () => finish('local'),
    };
  } catch (err) {
    finished = true;
    teardown();
    if (err instanceof RealtimeUnavailableError) throw err;
    throw unavailable(err instanceof Error ? err.message : 'Voice could not start');
  }
}
