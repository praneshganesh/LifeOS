/**
 * Can this build run Realtime Talk?
 *
 * react-native-webrtc is native code that only exists in builds made after it
 * was added (1.0.2+). Older binaries receiving this JS over the air must not
 * even try to load it, so every use of the library is behind this check and a
 * lazy `require` (never a top-level import).
 */
import { NativeModules, Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

export function realtimeTalkAvailable(): boolean {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return false;
  // Per-build kill switch (the server has its own: REALTIME_ENABLED).
  if (process.env.EXPO_PUBLIC_TALK_REALTIME === '0') return false;
  try {
    if (requireOptionalNativeModule('WebRTCModule')) return true;
  } catch {
    /* fall through to the bridge lookup */
  }
  try {
    // react-native-webrtc is a classic bridge module; this is where it lives
    // if the Expo lookup above doesn't see it.
    return Boolean((NativeModules as Record<string, unknown>)?.WebRTCModule);
  } catch {
    return false;
  }
}
