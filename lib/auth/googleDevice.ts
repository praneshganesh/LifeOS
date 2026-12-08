import { Platform } from 'react-native';

/**
 * Make the Google sign-in library on this phone forget the account it last
 * used, so the next Sign in with Google shows the account picker instead of
 * silently reusing that account.
 *
 * Android only: the iOS binary does not link the native module.
 * Best effort: never throws, and does nothing when no account is remembered.
 */
export async function forgetGoogleAccountOnDevice(): Promise<void> {
  if (Platform.OS !== 'android') return;
  try {
    const { GoogleSignin } = await import('@react-native-google-signin/google-signin');
    await GoogleSignin.signOut();
  } catch {
    /* Nothing remembered, or the module is unavailable. */
  }
}
