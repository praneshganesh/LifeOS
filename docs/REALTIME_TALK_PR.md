# Realtime Talk (`feature/realtime-talk` → `staging`)

Implements `docs/REALTIME_TALK_SPEC.md`. Nothing here has been pushed, deployed, migrated on a remote database, built with EAS, or published as an update.

## Summary

Talk's voice layer moves to the OpenAI Realtime API over WebRTC (`gpt-realtime-2.1-mini`, voice `marin`). The phone talks to OpenAI directly for audio. Our server brokers the call, meters it, and enforces the budget.

- **Phone ↔ OpenAI:** WebRTC audio. The phone only sends its SDP offer to our server (`POST /realtime/call`, Supabase access token). The server calls `/v1/realtime/calls`. No OpenAI key, ephemeral key or SDP endpoint is on the phone.
- **Server sideband:** after the call exists, the server opens a WebSocket to the same call. It meters `response.done` usage into a daily micro-USD voice budget, enforces a 10-minute maximum, and ends the conversation politely when the budget runs out.
- **Tools run on the phone** over the `oai-events` data channel. The model has two tools: `saavi` (runs the existing Talk turn: local intents, then `/chat`, then `applyChatActions`, then `composeAppliedReply`) and `end_talk`. The model never writes data any other way.
- **The relay pipeline stays** as the fallback: old binaries, `REALTIME_ENABLED=0`, budget used up, or a failed connection. It also gets the section 9 fixes.
- **Supabase:** `voice_daily_usage` plus `voice_allowance()` (user JWT) and `add_voice_usage()` (service role only; family plans share the household pool). Per day (UTC): Pro and Family 150,000 micros ($0.15, about 25 turns), trial 50,000, free 0. RLS gives clients no access.
- **App version** is `1.0.2`. WebRTC is native, so this needs a new binary. Old 1.0.1 binaries that receive this JS over the air never load the WebRTC library (guarded by `realtimeTalkAvailable()`) and use the relay pipeline.

### Commits

| Commit | What |
| --- | --- |
| `912ec6f` | Chat server can hold long-lived sockets: `ws` dependency, Dockerfile installs it, Fly machine stays running |
| `e9c413b` | Migration: daily voice budget |
| `6eeb49f` | `server/realtime.mjs`, the `/realtime/call` route and 55 server tests |
| `66c0452` | `react-native-webrtc` + config plugin + `react-native-incall-manager`, version 1.0.2, Android overlay permission blocked |
| `110d37a` | Relay fixes: `toSpokenText`, `siblingApiUrl`, steadier neural voice, 9 s speak timeout |
| `c19152f` | Client: availability check, WebRTC connection, event reducer, `useRealtimeTalk` |
| `9e32a7b` | `TalkOverlay`: shared `runTalkTurn`, engine choice, realtime UI, relay fallback, section 9 fixes |
| `fe1eced` | Review fixes, server: section 15 retry for refused session fields, sideband shutdown leak, `wss://` URL |
| `a9dd6ed` | Review fixes, client: orb stuck on "thinking", phases during barge-in and tool calls, text-only relay reply |
| `bff57a5` | The server ends calls itself (OpenAI hang-up endpoint); the phone switches to the relay pipeline if a call is cut just after starting |

## Environment and secrets

Server (Fly):

| Name | Notes |
| --- | --- |
| `OPENAI_API_KEY` | exists |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | exist (the service role key is what writes usage) |
| `OPENAI_REALTIME_MODEL` | default `gpt-realtime-2.1-mini` (also set in `fly.toml`) |
| `OPENAI_REALTIME_VOICE` | default `marin` (also set in `fly.toml`) |
| `OPENAI_REALTIME_TRANSCRIBE_MODEL` | optional, default `gpt-4o-mini-transcribe` |
| `REALTIME_ENABLED` | `1` = on for everyone. `fly.toml` ships `0`. |
| `REALTIME_ALLOWLIST` | comma-separated Supabase user ids that get Realtime while `REALTIME_ENABLED` is not `1` |
| `REALTIME_MAX_SESSION_MS` | optional, default 600000 (10 min) |
| `RT_PRICE_*` | optional price overrides (USD per 1M tokens); defaults are in `server/realtime.mjs` |

App: `EXPO_PUBLIC_TALK_REALTIME=0` turns Realtime off for that build (optional).

## Migration

`supabase/migrations/20261126070319_voice_daily_usage.sql`. Apply to staging first, then production (rollout step 3). It was run against a scratch Postgres with the real `resolve_ai_usage_scope` / `trial_ended_for`; it does not modify `resolve_ai_usage_scope`.

## Rollout (steps 3–6 are for the owner)

3. **Apply the migration** to staging, then production.
4. **Deploy the server** with `REALTIME_ENABLED=0` and `REALTIME_ALLOWLIST=<owner's user id>` (`fly secrets set REALTIME_ALLOWLIST=...`, then `npm run deploy:chat-api`). `fly.toml` now keeps one machine running; the sideband socket lives for the whole call.
5. **Build 1.0.2:** `eas build --platform ios --profile production --auto-submit`. Test on TestFlight as the allowlisted user against the acceptance criteria below.
6. **Turn it on:** `fly secrets set REALTIME_ENABLED=1`, then submit 1.0.2 for review.
   **Kill switch:** set `REALTIME_ENABLED=0` (and clear the allowlist if you want it off for yourself). Talk falls back to the relay pipeline with no app update.

## Acceptance criteria (physical iPhone, TestFlight)

1. "When do I have to pay Etisalat?" → spoken answer starts within 2.5 s of stopping; the name is heard and said correctly; the on-screen user line shows the question once and never changes.
2. "What's due today?" with 3+ items → natural spoken summary with a count and "and", no symbols read out; captions track the voice.
3. "Remind me to pay DEWA on Friday" → reminder created exactly as today, confirmed in one sentence.
4. Interrupting mid-reply stops the voice immediately and it listens.
5. Loudspeaker at normal volume; no echo loop with the phone on a table.
6. "Show me my Etisalat reminder" → short confirmation, then navigates after speaking, and Talk ends as it does today.
7. "Bye" → short goodbye, Talk closes.
8. 45 s of silence → session ends, orb shows "Tap to talk".
9. With `REALTIME_ENABLED=0` → Talk silently uses the relay pipeline with the section 9 fixes visible (no interim text, reply appears with the voice, lists spoken naturally).
10. Budget: set the Pro limit to 5000 micros in a staging DB → after a couple of turns the assistant says voice time is used up and the call ends; the next Talk open falls back with "Natural voice resets tomorrow".
11. A 1.0.1 build running the 1.0.2 JS (OTA) doesn't crash and uses the relay pipeline.
12. Server logs show one `[Realtime]` summary line per call with turns, seconds and micros.

## Verification done

- `npm test`: 524 tests, 520 pass, 4 fail. The 4 are the known failures (two in `dashboard`: scheduled class in due-soon items, "class" word doubling; two in `chat-api reminder repair`: calendar day parsing, "for" in titles). No product logic was changed to hide them.
- `npx tsc --noEmit -p .`: zero errors.
- New tests: 68 server tests (`server/__tests__/realtime.test.mjs`: session/instructions, call creation, cost math, sideband budget/max-duration/fallback meter/replacement/hang-up, route handler) and the client reducer tests (`lib/__tests__/realtimeReducer.test.ts`), plus `toSpokenText` cases in `lib/__tests__/talkVoice.test.ts`.
- Native: the Expo config plugin loads under SDK 57; `expo prebuild` and `pod install` succeed; both `react-native-webrtc` and `react-native-incall-manager` pods compile for the iOS Simulator.
- Bundling: a local `expo export --platform ios` builds the JS bundle with the new modules (output discarded, nothing published).
- Resolved native config: the iOS permission strings are the app's own, no background modes are added, and `SYSTEM_ALERT_WINDOW` is removed on Android.

## Not verified (needs a device)

- Actual audio: loudspeaker routing/volume, echo, barge-in, and whether this iOS/WebRTC build emits `output_audio_buffer.started/stopped`. If it doesn't, the reducer's fallback applies (captions at the first transcript delta, end of speech estimated from word count) and `[Realtime]` dev logs show the first event of each type to check shapes.
- `react-native-webrtc` is installed at 155.0.1 (a classic bridge module running through RN 0.86's New Architecture interop). Expo's SDK 56 compatibility table lists 124.0.7. If TestFlight shows a native crash or no audio, pin `react-native-webrtc@124.0.7` and rebuild; nothing else changes.
- `response.done` usage shape, and whether `/v1/realtime/calls` accepts `tools`/`tool_choice`/`max_output_tokens` in the session object (spec section 15). The server falls back to a time-based meter if usage is missing and logs `[Realtime] usage missing, using fallback meter`. If a session field is refused, it drops `max_output_tokens` first and retries; if the tools are still refused, it starts the call without them and sets them over the sideband.
- Whether the sideband socket closes when the phone hangs up. Check that the `[Realtime]` summary line appears within a second or two of ending a call. If it only appears 10 minutes later, see open risk 1 below.
- The hang-up endpoint itself (`POST /v1/realtime/calls/{call_id}/hangup`) has only been checked against OpenAI's API reference. On TestFlight: if calls are cut a couple of seconds after starting and Talk switches to the standard voice, look for `sideband never connected, ending the call` in the server logs. That means the sideband is failing, and `REALTIME_ENABLED=0` is the switch until it is fixed.
- `InCallManager.start({ media: 'audio' })` (as the spec says) may turn on the proximity sensor, which blanks the screen when the phone is near your face. If that happens on TestFlight, `media: 'video'` keeps the screen on and still uses the loudspeaker.

## Open risks (not changed, for the owner to decide)

1. **No "call ended" signal from the phone.** If OpenAI keeps the sideband open after the phone leaves, it stays open until the 10-minute limit and then asks for a goodbye nobody hears (a small cost, charged to the user's budget). Also applies when Talk is closed while a call is still connecting. A small `POST /realtime/end` from the phone would fix it.
2. ~~**Deploys cut the sidebands.**~~ Fixed: on SIGINT/SIGTERM the server stops taking requests, flushes every live call's usage and hangs it up (bounded at 8 s; `kill_timeout = "12s"` in `fly.toml`). A deploy still ends live calls, so prefer quiet times.
3. ~~**"Natural voice resets tomorrow" on every 429.**~~ Fixed: the 429 carries `code: 'voice_budget_used'` or `'voice_not_in_plan'`. Only the first shows "resets tomorrow"; no plan is silent; the rate limiter's 429 (no code) shows "Using standard voice for now".
4. **Budget stop during a tool call.** If the budget runs out on the response that calls `saavi`, the change is still applied on the phone, but the user hears "voice time is used up" instead of the confirmation.

## Notes and small deviations from the spec

- **Server hang-up (owner's decision, differs from spec section 15).** The spec says there is no hang-up endpoint; there is one. The server calls it whenever a call's sideband closes: at once if the sideband never connected or dropped (an unmetered call must not continue), and 10 s after a budget or max-duration goodbye (the phone normally hangs up first, and then this is a no-op). So the cap no longer depends on the phone. A sideband connection attempt that hangs is abandoned after 5 s. On the phone, a call cut from outside within 30 s of connecting switches that Talk session to the relay pipeline with "Using standard voice for now".
- **Fallback meter** starts only after a `response.done` without usage, so silence before the first reply isn't charged.
- **Sideband** retries its connection a few times (the call can exist a beat before the socket may attach).
- **Goodbye in flight:** when the budget or max duration ends the conversation, the server waits for the in-flight `response.done` for the goodbye before closing.
- **Cancelled responses:** tool calls from a response the user talked over are not run.
- **Leaving "connecting":** the phone moves to "listening" when the call is live, as well as on `session.created`.
- **Replies with no audio** (spoken replies off, or a failed response) return the orb to "listening" at `response.done`.
- **Idle clock** (45 s) restarts when the assistant finishes talking, so a long reply doesn't use the user's time.
- **Notices:** a 503 (kill switch / not allowlisted) falls back silently, as acceptance criterion 9 says. A 429 shows "Natural voice resets tomorrow". Other failures show "Using standard voice for now". Each is shown for 3 s.
- **"For the session":** the Realtime-failed flag lasts for one Talk open, so the next open tries Realtime again (this is what criterion 10 describes) and a kill-switch change takes effect immediately.
- **Deleted-asset redirect** (`router.replace('/(tabs)/spaces')`) is a separate `replaceRoute` on the turn result, not part of `navigate`. In the relay pipeline it must not end Talk (it doesn't today), so the two are kept apart.
- **Android:** `SYSTEM_ALERT_WINDOW` (added by the WebRTC config plugin) is blocked in `app.json`.
- **Lockfile:** `ws` is a devDependency in the root `package.json` (the server tests import it); the server's own `package.json` lists it as a dependency for the Docker image.
- `package.json` also contains an unrelated, uncommitted `update:ios` script in the working tree. It is not part of these commits.
- `docs/REALTIME_TALK_SPEC.md`, `docs/appstoreassets/` and `build/` are untracked and not included.
