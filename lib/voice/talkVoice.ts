/**
 * Talk voice I/O against chat-api:
 * - transcribeTalkAudio: re-transcribe the recorded turn with the user's vocabulary
 *   (Apple's en-US recognizer can't spell Etisalat, DEWA, Salik, people's names…).
 * - speakTalkReply: natural neural voice; falls back to the best installed iOS voice.
 */
import { Platform, NativeModules } from 'react-native';
import Constants from 'expo-constants';
import * as Speech from 'expo-speech';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { getSupabaseAccessToken } from '@/lib/aiUsage';
import { pickBestVoice, siblingApiUrl, type DeviceVoice } from '@/lib/voice/talkVoiceCore';

const DEFAULT_CHAT_URL = 'http://localhost:8787/chat';
/** Generous enough for a long reply to synthesize; the user is already waiting on the reply. */
const SPEAK_TIMEOUT_MS = 9000;

/** The configured chat-api URL (…/chat). Sibling endpoints hang off it via siblingApiUrl. */
export function talkChatUrl(): string {
  return process.env.EXPO_PUBLIC_CHAT_API_URL?.trim() || DEFAULT_CHAT_URL;
}

/** Auth headers for every chat-api voice call (Supabase JWT, optional proxy token). */
export async function voiceHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const proxyToken =
    process.env.EXPO_PUBLIC_CHAT_API_TOKEN?.trim() ||
    (Constants.expoConfig?.extra as { chatApiToken?: string } | undefined)?.chatApiToken ||
    '';
  const accessToken = await getSupabaseAccessToken();
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
    if (proxyToken) headers['X-Saavi-Proxy-Token'] = proxyToken;
  } else if (proxyToken) {
    headers.Authorization = `Bearer ${proxyToken}`;
  }
  return headers;
}

async function postJson<T>(endpoint: string, body: unknown, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    const work = (async () => {
      const headers = await voiceHeaders();
      const res = await fetch(siblingApiUrl(talkChatUrl(), endpoint), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as T | null;
    })().catch(() => null);
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Recording options passed to ExpoSpeechRecognitionModule.start(). */
export const TALK_RECORDING_OPTIONS = {
  persist: true,
  outputSampleRate: 16000,
  outputEncoding: 'pcmFormatInt16' as const,
};

async function deleteQuietly(uris: string[]) {
  if (!uris.length) return;
  try {
    const FileSystem = await import('expo-file-system/legacy');
    await Promise.all(
      uris.map((u) => FileSystem.deleteAsync(u, { idempotent: true }).catch(() => undefined))
    );
  } catch {
    /* ignore */
  }
}

export function discardTalkAudio(uris: string[]) {
  void deleteQuietly(uris);
}

/**
 * Accurate transcript for the recorded turn, or null (caller keeps Apple's text).
 * Always deletes the recordings.
 */
export async function transcribeTalkAudio(
  uris: string[],
  vocabulary: string[],
  timeoutMs = 6000
): Promise<string | null> {
  if (!uris.length || Platform.OS === 'web') {
    void deleteQuietly(uris);
    return null;
  }
  try {
    const FileSystem = await import('expo-file-system/legacy');
    const audio: Array<{ base64: string; mime: string }> = [];
    for (const uri of uris) {
      try {
        const base64 = await FileSystem.readAsStringAsync(uri, { encoding: 'base64' });
        // ~2 min of 16kHz mono Int16; longer than any Talk turn.
        if (base64 && base64.length < 5_500_000) audio.push({ base64, mime: 'audio/wav' });
      } catch {
        /* file missing, skip */
      }
    }
    if (!audio.length) return null;
    const data = await postJson<{ text?: string }>(
      'transcribe',
      { audio, vocabulary },
      timeoutMs
    );
    const text = typeof data?.text === 'string' ? data.text.trim() : '';
    return text || null;
  } catch {
    return null;
  } finally {
    void deleteQuietly(uris);
  }
}

// ── Speaking ──────────────────────────────────────────────────────────────

type Player = {
  play(): void;
  pause(): void;
  remove(): void;
  addListener(
    event: 'playbackStatusUpdate',
    cb: (s: { didJustFinish?: boolean; playing?: boolean }) => void
  ): { remove(): void };
};

let activeStop: (() => void) | null = null;
let audioModeSet = false;
let cachedVoice: string | null | undefined;
/**
 * Once the natural voice has played in a Talk session, a later failure shows
 * text only: switching to the robotic device voice mid-conversation is worse
 * than a silent reply.
 */
let neuralPlayedThisSession = false;

/** Call when Talk opens. */
export function resetTalkVoiceSession() {
  neuralPlayedThisSession = false;
}

/** expo-audio is only in builds after this change; older binaries fall back. */
function neuralPlaybackAvailable(): boolean {
  if (Platform.OS === 'web') return false;
  try {
    return Boolean(requireOptionalNativeModule('ExpoAudio'));
  } catch {
    return false;
  }
}

function deviceLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'en-US';
  } catch {
    return (NativeModules?.SettingsManager?.settings?.AppleLocale as string) || 'en-US';
  }
}

async function bestDeviceVoice(): Promise<string | null> {
  if (cachedVoice !== undefined) return cachedVoice;
  try {
    const voices = (await Speech.getAvailableVoicesAsync()) as unknown as DeviceVoice[];
    cachedVoice = pickBestVoice(voices, deviceLocale())?.identifier ?? null;
  } catch {
    cachedVoice = null;
  }
  return cachedVoice;
}

/** Warm the device-voice lookup so the first reply isn't delayed. */
export function prepareTalkVoice() {
  void bestDeviceVoice();
}

export function stopTalkSpeech() {
  const stop = activeStop;
  activeStop = null;
  if (stop) stop();
  try {
    Speech.stop();
  } catch {
    /* ignore */
  }
}

/** `mode` says whether the reply is heard ('voice') or only shown ('text'). */
type SpeakMode = 'voice' | 'text';
type SpeakCallbacks = { onDone: () => void; onStart: (mode: SpeakMode) => void };

async function speakWithDevice(text: string, cb: SpeakCallbacks) {
  const voice = await bestDeviceVoice();
  try {
    cb.onStart('voice');
    Speech.speak(text, {
      language: voice ? undefined : 'en-US',
      voice: voice ?? undefined,
      rate: Platform.OS === 'ios' ? 1.02 : 1.0,
      pitch: 1.0,
      onDone: cb.onDone,
      onStopped: cb.onDone,
      onError: cb.onDone,
    });
  } catch {
    cb.onDone();
  }
}

async function speakNeural(text: string, cb: SpeakCallbacks, isCurrent: () => boolean): Promise<boolean> {
  const data = await postJson<{ base64?: string }>('speak', { text }, SPEAK_TIMEOUT_MS);
  if (!data?.base64 || !isCurrent()) return Boolean(data?.base64);
  const FileSystem = await import('expo-file-system/legacy');
  const uri = `${FileSystem.cacheDirectory}talk-reply-${Date.now()}.mp3`;
  await FileSystem.writeAsStringAsync(uri, data.base64, { encoding: 'base64' });
  if (!isCurrent()) {
    void deleteQuietly([uri]);
    return true;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExpoAudio = require('expo-audio') as typeof import('expo-audio');
  if (!audioModeSet) {
    audioModeSet = true;
    await ExpoAudio.setAudioModeAsync({
      playsInSilentMode: true,
      interruptionMode: 'duckOthers',
    }).catch(() => undefined);
  }
  const player = ExpoAudio.createAudioPlayer(uri) as unknown as Player;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (activeStop === stop) activeStop = null;
    sub.remove();
    try {
      player.remove();
    } catch {
      /* ignore */
    }
    void deleteQuietly([uri]);
    cb.onDone();
  };
  const stop = () => {
    try {
      player.pause();
    } catch {
      /* ignore */
    }
    finish();
  };
  const sub = player.addListener('playbackStatusUpdate', (s) => {
    if (s.didJustFinish) finish();
  });
  activeStop = stop;
  neuralPlayedThisSession = true;
  cb.onStart('voice');
  player.play();
  return true;
}

let speakSeq = 0;

/**
 * Speak a Talk reply. onDone fires exactly once (finished, stopped or failed),
 * so the caller can resume listening.
 */
export function speakTalkReply(
  text: string,
  onDone: () => void,
  onStart?: (mode: SpeakMode) => void
) {
  stopTalkSpeech();
  const seq = ++speakSeq;
  const isCurrent = () => seq === speakSeq;
  let called = false;
  const cb: SpeakCallbacks = {
    onDone: () => {
      if (called) return;
      called = true;
      onDone();
    },
    onStart: (mode) => {
      if (isCurrent()) onStart?.(mode);
    },
  };
  void (async () => {
    if (neuralPlaybackAvailable()) {
      try {
        const handled = await speakNeural(text, cb, isCurrent);
        if (handled) return;
      } catch {
        /* fall through to device voice */
      }
    }
    if (!isCurrent()) return;
    if (neuralPlayedThisSession) {
      // Text only: show the reply rather than switch voices. Leave it up long
      // enough to read before listening resumes (the reply is hidden then).
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      const readMs = Math.min(8000, Math.max(1800, words * 320));
      let timer: ReturnType<typeof setTimeout> | null = null;
      const stop = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (activeStop === stop) activeStop = null;
        cb.onDone();
      };
      activeStop = stop;
      cb.onStart('text');
      timer = setTimeout(stop, readMs);
      return;
    }
    await speakWithDevice(text, cb);
  })();
}

/** Bump the sequence so an in-flight neural fetch won't start playing. */
export function cancelPendingTalkSpeech() {
  speakSeq += 1;
  stopTalkSpeech();
}
