import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MS_PER_SPOKEN_WORD,
  initialRtState,
  looksLikePromptEcho,
  reduce,
  type RtEvent,
  type RtState,
} from '../voice/realtime/realtimeReducer';

/** Feed events in order, each one second apart starting at t=1000. */
function run(events: RtEvent[], start: RtState = initialRtState(0)): RtState {
  let state = start;
  events.forEach((evt, i) => {
    state = reduce(state, evt, 1000 + i * 1000);
  });
  return state;
}

const created: RtEvent = { type: 'session.created' };
const speechStarted: RtEvent = { type: 'input_audio_buffer.speech_started' };
const speechStopped: RtEvent = { type: 'input_audio_buffer.speech_stopped' };
const audioStarted: RtEvent = { type: 'output_audio_buffer.started' };
const audioStopped: RtEvent = { type: 'output_audio_buffer.stopped' };
const delta = (text: string): RtEvent => ({ type: 'response.output_audio_transcript.delta', delta: text });
const toolDone = (callId = 'call_1', args = '{"request":"When is my Etisalat bill due?"}'): RtEvent => ({
  type: 'response.done',
  response: {
    status: 'completed',
    output: [{ type: 'function_call', call_id: callId, name: 'saavi', arguments: args }],
  },
});

describe('connection', () => {
  it('starts connecting and becomes listening on session.created', () => {
    const s0 = initialRtState(0);
    assert.equal(s0.phase, 'connecting');
    assert.equal(run([created], s0).phase, 'listening');
  });

  it('does not pull a busy phase back to listening on a late session.created', () => {
    assert.equal(run([speechStarted, created]).phase, 'userSpeaking');
  });

  it('local.connected also leaves connecting, in case session.created never reaches the phone', () => {
    const s = reduce(initialRtState(0), { type: 'local.connected' }, 4000);
    assert.equal(s.phase, 'listening');
    assert.equal(s.lastSpeechAt, 4000, 'the idle clock starts when the call is live');
    assert.equal(run([speechStarted, { type: 'local.connected' }]).phase, 'userSpeaking');
  });
});

describe('a reply with nothing to play', () => {
  const doneNoAudio: RtEvent = { type: 'response.done', response: { status: 'completed', output: [{ type: 'message' }] } };

  it('text mode: goes back to listening at response.done and restarts the idle clock', () => {
    // Playback events were seen earlier in the call, then spoken replies were turned off.
    let s = run([created, audioStarted, audioStopped, speechStarted, speechStopped]);
    assert.equal(s.phase, 'thinking');
    s = reduce(s, { type: 'response.created' }, 7000);
    s = reduce(s, { type: 'response.output_text.delta', delta: 'Due Friday.' }, 7100);
    s = reduce(s, doneNoAudio, 7200);
    assert.equal(s.phase, 'listening');
    assert.equal(s.lastSpeechAt, 7200);
    assert.equal(s.assistantText, 'Due Friday.');
  });

  it('a failed or empty response does not leave the orb thinking', () => {
    const s = run([
      created,
      audioStarted,
      audioStopped,
      speechStarted,
      speechStopped,
      { type: 'response.done', response: { status: 'failed', output: [] } },
    ]);
    assert.equal(s.phase, 'listening');
  });

  it('stays thinking while a tool call is waiting, and after a cancelled response', () => {
    const waiting = run([created, speechStarted, speechStopped, toolDone(), doneNoAudio]);
    assert.equal(waiting.phase, 'thinking');
    const cancelled = run([
      created,
      speechStarted,
      speechStopped,
      { type: 'response.done', response: { status: 'cancelled', output: [] } },
    ]);
    assert.equal(cancelled.phase, 'thinking');
  });
});

describe('audio stopping outside a spoken reply', () => {
  it('a barge-in keeps userSpeaking when the cleared event follows speech_started', () => {
    const s = run([created, audioStarted, delta('Your bill is'), speechStarted, { type: 'output_audio_buffer.cleared' }]);
    assert.equal(s.phase, 'userSpeaking');
    assert.equal(s.audioPlaying, false);
  });

  it('a lead-in finishing while its tool call is running stays thinking', () => {
    let s = run([created, audioStarted, delta('Let me check.'), toolDone('c1')]);
    s = reduce(s, { type: 'local.tool_started', callId: 'c1' }, 6000);
    s = reduce(s, audioStopped, 6500);
    assert.equal(s.phase, 'thinking');
    assert.deepEqual(s.pendingToolCalls, []);
  });
});

describe('user speech', () => {
  it('speech_started: userSpeaking, clears the reply, stamps lastSpeechAt', () => {
    const before = run([created, audioStarted, delta('Hello there')]);
    assert.equal(before.assistantText, 'Hello there');
    const s = reduce({ ...before, pendingCaption: 'more' }, speechStarted, 5000);
    assert.equal(s.phase, 'userSpeaking');
    assert.equal(s.assistantText, '');
    assert.equal(s.pendingCaption, '');
    assert.equal(s.lastSpeechAt, 5000);
  });

  it('speech_started drops the previous turn’s user text', () => {
    const s = run([
      { type: 'conversation.item.input_audio_transcription.completed', transcript: 'First' },
      speechStarted,
    ]);
    assert.equal(s.userText, '');
  });

  it('speech_started stops the assistant audio (barge-in)', () => {
    const s = run([created, audioStarted, delta('Your bill is'), speechStarted]);
    assert.equal(s.audioPlaying, false);
    assert.equal(s.phase, 'userSpeaking');
  });

  it('speech_stopped: thinking', () => {
    assert.equal(run([created, speechStarted, speechStopped]).phase, 'thinking');
  });

  it('shows only the FINAL user transcript, trimmed, and ignores interim deltas', () => {
    let s = run([created, speechStarted]);
    s = reduce(s, { type: 'conversation.item.input_audio_transcription.delta', delta: 'When do I ha' }, 2000);
    assert.equal(s.userText, '', 'interim text never reaches state');
    s = reduce(s, { type: 'conversation.item.input_audio_transcription.delta', delta: 've to pay Etis' }, 2100);
    assert.equal(s.userText, '');
    s = reduce(
      s,
      {
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: '  When do I have to pay Etisalat?  ',
      },
      2200
    );
    assert.equal(s.userText, 'When do I have to pay Etisalat?');
  });

  it('a new final transcript replaces the old one for the next turn', () => {
    const s = run([
      { type: 'conversation.item.input_audio_transcription.completed', transcript: 'First' },
      { type: 'conversation.item.input_audio_transcription.completed', transcript: 'Second' },
    ]);
    assert.equal(s.userText, 'Second');
  });
});

describe('captions follow the voice', () => {
  it('holds transcript deltas until output_audio_buffer.started', () => {
    let s = run([created, delta('Your '), delta('Etisalat bill ')]);
    assert.equal(s.assistantText, '', 'nothing shown before the voice starts');
    assert.equal(s.pendingCaption, 'Your Etisalat bill ');

    s = reduce(s, audioStarted, 3000);
    assert.equal(s.assistantText, 'Your Etisalat bill ');
    assert.equal(s.pendingCaption, '');
    assert.equal(s.audioPlaying, true);
    assert.equal(s.phase, 'speaking');

    s = reduce(s, delta('is due Friday.'), 3100);
    assert.equal(s.assistantText, 'Your Etisalat bill is due Friday.', 'then captions grow with the audio');
    assert.equal(s.pendingCaption, '');
  });

  it('output_audio_buffer.stopped: listening again, idle clock restarts', () => {
    const s = run([created, audioStarted, delta('Hi.')]);
    const stopped = reduce(s, audioStopped, 9000);
    assert.equal(stopped.audioPlaying, false);
    assert.equal(stopped.phase, 'listening');
    assert.equal(stopped.lastSpeechAt, 9000);
    assert.equal(stopped.assistantText, 'Hi.', 'caption stays up after the voice ends');
  });

  it('treats output_audio_buffer.cleared like stopped', () => {
    const s = run([created, audioStarted, { type: 'output_audio_buffer.cleared' }]);
    assert.equal(s.audioPlaying, false);
    assert.equal(s.phase, 'listening');
  });

  it('a stop while a tool call is still queued stays in thinking', () => {
    const s = run([created, audioStarted, toolDone(), audioStopped]);
    assert.equal(s.phase, 'thinking');
  });

  it('adds a space between two responses of one reply', () => {
    const s = run([
      created,
      audioStarted,
      delta('Let me check.'),
      { type: 'response.created' },
      delta('Your bill is due Friday.'),
    ]);
    assert.equal(s.assistantText, 'Let me check. Your bill is due Friday.');
  });

  it('text mode: output_text.delta shows immediately with no audio gating', () => {
    const s = run([
      created,
      { type: 'response.output_text.delta', delta: 'Due ' },
      { type: 'response.output_text.delta', delta: 'Friday.' },
    ]);
    assert.equal(s.assistantText, 'Due Friday.');
    assert.equal(s.pendingCaption, '');
  });
});

describe('function calls', () => {
  it('extracts function_call items from response.done and goes to thinking', () => {
    const s = run([created, speechStarted, speechStopped, toolDone('call_9', '{"request":"hi"}')]);
    assert.deepEqual(s.pendingToolCalls, [{ callId: 'call_9', name: 'saavi', args: '{"request":"hi"}' }]);
    assert.equal(s.phase, 'thinking');
  });

  it('extracts every call, in order, and skips other output items', () => {
    const s = run([
      created,
      {
        type: 'response.done',
        response: {
          status: 'completed',
          output: [
            { type: 'message', role: 'assistant', content: [] },
            { type: 'function_call', call_id: 'a', name: 'saavi', arguments: '{"request":"x"}' },
            { type: 'function_call', call_id: 'b', name: 'end_talk', arguments: '{}' },
          ],
        },
      },
    ]);
    assert.deepEqual(
      s.pendingToolCalls.map((c) => [c.callId, c.name]),
      [
        ['a', 'saavi'],
        ['b', 'end_talk'],
      ]
    );
  });

  it('a plain spoken response.done leaves pendingToolCalls empty', () => {
    const s = run([
      created,
      audioStarted,
      { type: 'response.done', response: { status: 'completed', output: [{ type: 'message' }] } },
    ]);
    assert.deepEqual(s.pendingToolCalls, []);
    assert.equal(s.phase, 'speaking', 'still speaking until the audio stops');
  });

  it('ignores the tool call of a response the user talked over', () => {
    const s = run([
      created,
      {
        type: 'response.done',
        response: {
          status: 'cancelled',
          output: [{ type: 'function_call', call_id: 'late', name: 'saavi', arguments: '{}' }],
        },
      },
    ]);
    assert.deepEqual(s.pendingToolCalls, []);
  });

  it('local.tool_started removes only that call and keeps thinking', () => {
    let s = run([created, toolDone('a'), toolDone('b')]);
    assert.equal(s.pendingToolCalls.length, 2);
    s = reduce(s, { type: 'local.tool_started', callId: 'a' }, 5000);
    assert.deepEqual(
      s.pendingToolCalls.map((c) => c.callId),
      ['b']
    );
    assert.equal(s.phase, 'thinking');
  });

  it('tolerates missing arguments and malformed output', () => {
    const s = run([
      created,
      { type: 'response.done', response: { output: [{ type: 'function_call', call_id: 'z', name: 'end_talk' }] } },
      { type: 'response.done', response: {} },
      { type: 'response.done' },
    ]);
    assert.deepEqual(s.pendingToolCalls, [{ callId: 'z', name: 'end_talk', args: '' }]);
  });
});

describe('server stop', () => {
  it('session.updated with turn_detection null sets serverStopped', () => {
    const s = run([
      created,
      { type: 'session.updated', session: { audio: { input: { turn_detection: null } } } },
    ]);
    assert.equal(s.serverStopped, true);
  });

  it('other session.updated events do not', () => {
    const s = run([
      created,
      { type: 'session.updated', session: { audio: { input: { turn_detection: { type: 'semantic_vad' } } } } },
      { type: 'session.updated', session: { output_modalities: ['text'] } },
      { type: 'session.updated' },
    ]);
    assert.equal(s.serverStopped, false);
  });
});

describe('closing', () => {
  it('local.closed ends the call and later events are ignored', () => {
    let s = run([created, audioStarted, { type: 'local.closed' }]);
    assert.equal(s.phase, 'ended');
    assert.equal(s.audioPlaying, false);
    s = run([speechStarted, delta('x'), toolDone(), audioStarted], s);
    assert.equal(s.phase, 'ended');
    assert.deepEqual(s.pendingToolCalls, []);
    assert.equal(s.assistantText, '');
  });

  it('local.reset starts a fresh call', () => {
    const dirty = run([created, speechStarted, { type: 'local.closed' }]);
    const s = reduce(dirty, { type: 'local.reset' }, 7000);
    assert.deepEqual(s, initialRtState(7000));
  });
});

describe('no playback events (spec section 15 fallback)', () => {
  const doneSpoken: RtEvent = { type: 'response.done', response: { status: 'completed', output: [{ type: 'message' }] } };

  it('shows captions at response.done and estimates when speech ends (330 ms per word)', () => {
    let s = run([created, delta('Your Etisalat bill '), delta('is due on Friday.')]);
    assert.equal(s.assistantText, '', 'held until we know playback events are missing');

    s = reduce(s, doneSpoken, 4000);
    assert.equal(s.assistantText, 'Your Etisalat bill is due on Friday.');
    assert.equal(s.pendingCaption, '');
    assert.equal(s.audioEventsMissing, true);
    assert.equal(s.phase, 'speaking');
    assert.equal(s.audioPlaying, true);
    assert.equal(s.fallbackStopInMs, 7 * MS_PER_SPOKEN_WORD);
    assert.equal(s.fallbackSeq, 1);

    s = reduce(s, { type: 'local.audio_stopped' }, 6500);
    assert.equal(s.phase, 'listening');
    assert.equal(s.audioPlaying, false);
    assert.equal(s.fallbackStopInMs, null);
  });

  it('once known missing, later captions start at the first delta', () => {
    let s = run([created, delta('Hi there.'), doneSpoken, { type: 'local.audio_stopped' }, speechStarted]);
    s = reduce(s, delta('Sure'), 9000);
    assert.equal(s.assistantText, 'Sure');
  });

  it('a later reply only estimates its own words', () => {
    let s = run([created, delta('One two three.'), doneSpoken]);
    assert.equal(s.fallbackStopInMs, 3 * MS_PER_SPOKEN_WORD);
    s = reduce(s, { type: 'local.audio_stopped' }, 6000);
    s = reduce(s, { type: 'response.created' }, 6100);
    s = reduce(s, delta('Four five.'), 6200);
    s = reduce(s, doneSpoken, 6300);
    assert.equal(s.fallbackStopInMs, 2 * MS_PER_SPOKEN_WORD);
    assert.equal(s.fallbackSeq, 2);
  });

  it('a tool-call-only response arms no timer and stays thinking', () => {
    const s = run([created, speechStarted, speechStopped, toolDone()]);
    assert.equal(s.fallbackStopInMs, null);
    assert.equal(s.fallbackSeq, 0);
    assert.equal(s.phase, 'thinking');
    assert.equal(s.audioEventsMissing, false, 'a response with no speech says nothing about playback events');
  });

  it('a text-only reply does not look like missing playback events', () => {
    const s = run([
      created,
      speechStarted,
      speechStopped,
      { type: 'response.created' },
      { type: 'response.output_text.delta', delta: 'Due Friday.' },
      doneSpoken,
    ]);
    assert.equal(s.audioEventsMissing, false);
    assert.equal(s.audioPlaying, false);
    assert.equal(s.fallbackSeq, 0);
  });

  it('does not engage once real playback events have arrived', () => {
    const s = run([created, audioStarted, delta('Hi.'), doneSpoken]);
    assert.equal(s.audioEventsMissing, false);
    assert.equal(s.fallbackStopInMs, null);
    assert.equal(s.fallbackSeq, 0);
  });

  it('real playback events switch captions back to being gated', () => {
    let s = run([created, delta('Hi.'), doneSpoken, { type: 'local.audio_stopped' }]);
    assert.equal(s.audioEventsMissing, true);
    s = reduce(s, audioStarted, 9000);
    assert.equal(s.audioEventsMissing, false);
    assert.equal(s.audioEventsSeen, true);
  });

  it('a barge-in cancels the pending estimate', () => {
    let s = run([created, delta('Long answer here.'), doneSpoken]);
    assert.ok(s.fallbackStopInMs);
    s = reduce(s, speechStarted, 8000);
    assert.equal(s.fallbackStopInMs, null);
    assert.equal(s.audioPlaying, false);
  });

  it('a cancelled response does not trigger the fallback', () => {
    const s = run([
      created,
      delta('Cut off'),
      { type: 'response.done', response: { status: 'cancelled', output: [] } },
    ]);
    assert.equal(s.fallbackSeq, 0);
    assert.equal(s.audioEventsMissing, false);
  });
});

describe('purity', () => {
  it('never mutates the previous state', () => {
    const before = run([created, audioStarted, delta('Hello'), toolDone()]);
    const frozen = JSON.stringify(before);
    reduce(before, speechStarted, 9000);
    reduce(before, { type: 'local.tool_started', callId: 'call_1' }, 9000);
    reduce(before, audioStopped, 9000);
    assert.equal(JSON.stringify(before), frozen);
  });

  it('returns the same state for events it does not care about', () => {
    const s = run([created]);
    assert.equal(reduce(s, { type: 'rate_limits.updated' }, 5000), s);
    assert.equal(reduce(s, { type: 'conversation.item.input_audio_transcription.delta', delta: 'x' }, 5000), s);
  });
});

describe('phantom turns and replies in flight', () => {
  const ECHO =
    'Check for 4k tickets, Tesla, Pay Etisalat, Pay diva and Salik, Ian, Ishaan, Bhuvana, Chess, Gymnastics, Swimming, Piano, Walk, Samsung';

  it('drops the transcriber echoing its list of names', () => {
    assert.equal(looksLikePromptEcho(ECHO), true);
    assert.equal(looksLikePromptEcho('How many swimming classes does Ishaan have?'), false);
    assert.equal(looksLikePromptEcho('Buy milk, eggs, bread and butter'), false);
    const s = run([
      { type: 'local.connected' },
      { type: 'conversation.item.input_audio_transcription.completed', transcript: 'What is overdue?' },
      { type: 'conversation.item.input_audio_transcription.completed', transcript: ECHO },
    ]);
    assert.equal(s.userText, 'What is overdue?');
  });

  it('does not flash "listening" when a spoken reply is done but its audio has not started', () => {
    const s = run([
      { type: 'local.connected' },
      { type: 'output_audio_buffer.started' },
      { type: 'output_audio_buffer.stopped' },
      { type: 'input_audio_buffer.speech_started' },
      { type: 'input_audio_buffer.speech_stopped' },
      { type: 'response.created' },
      { type: 'response.output_audio_transcript.delta', delta: 'You have two things overdue.' },
      {
        type: 'response.done',
        response: {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_audio', transcript: 'You have two things overdue.' }] }],
        },
      },
    ]);
    assert.equal(s.phase, 'thinking');
    const playing = reduce(s, { type: 'output_audio_buffer.started' }, 1);
    assert.equal(playing.phase, 'speaking');
  });
});
