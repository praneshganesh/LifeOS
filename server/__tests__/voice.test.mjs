import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildTranscribePrompt,
  cleanTranscript,
  parseAudioSegments,
  sanitizeVocab,
  speakableText,
  synthesizeSpeech,
  transcribeSegments,
} from '../voice.mjs';

const fakeAudio = 'A'.repeat(4000);

describe('Talk transcription prompt', () => {
  it('puts the user names first and always includes UAE names like Etisalat', () => {
    const prompt = buildTranscribePrompt(['Ishaan swimming', 'Netflix']);
    assert.ok(prompt.indexOf('Ishaan swimming') < prompt.indexOf('Etisalat'));
    assert.match(prompt, /Etisalat/);
    assert.match(prompt, /DEWA/);
  });

  it('dedupes case-insensitively and drops junk', () => {
    assert.deepEqual(sanitizeVocab(['Etisalat', 'etisalat', '', 'x', 42, 'a'.repeat(60), 'DEWA']), [
      'Etisalat',
      'DEWA',
    ]);
  });

  it('stays bounded with huge vocab', () => {
    const many = Array.from({ length: 500 }, (_, i) => `Item number ${i}`);
    assert.ok(buildTranscribePrompt(many).length <= 1500);
  });
});

describe('Talk audio segments', () => {
  it('keeps real audio, drops tiny/invalid, caps count', () => {
    const segs = parseAudioSegments({
      audio: [{ base64: fakeAudio }, { base64: 'tiny' }, { base64: fakeAudio, mime: 'text/html' }],
    });
    assert.equal(segs.length, 2);
    assert.equal(segs[1].mime, 'audio/wav');
    assert.equal(parseAudioSegments({ audio: Array(20).fill({ base64: fakeAudio }) }).length, 6);
    assert.deepEqual(parseAudioSegments({}), []);
  });

  it('drops silence hallucinations', () => {
    assert.equal(cleanTranscript('Thank you.'), '');
    assert.equal(cleanTranscript(' When do I have to pay  Etisalat? '), 'When do I have to pay Etisalat?');
  });
});

describe('transcribeSegments', () => {
  it('sends model, language and vocab prompt; joins segments', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, form: init.body });
      return new Response(JSON.stringify({ text: calls.length === 1 ? 'When do I have to pay' : 'Etisalat?' }), {
        status: 200,
      });
    };
    const text = await transcribeSegments({
      apiKey: 'k',
      segments: [{ base64: fakeAudio, mime: 'audio/wav' }, { base64: fakeAudio, mime: 'audio/wav' }],
      vocab: ['Etisalat'],
      fetchImpl,
    });
    assert.equal(text, 'When do I have to pay Etisalat?');
    assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(calls[0].form.get('language'), 'en');
    assert.match(calls[0].form.get('prompt'), /Etisalat/);
  });

  it('throws on API error so the client falls back to Apple text', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'bad' } }), { status: 400 });
    await assert.rejects(
      transcribeSegments({ apiKey: 'k', segments: [{ base64: fakeAudio, mime: 'audio/wav' }], vocab: [], fetchImpl })
    );
  });
});

describe('Talk speech', () => {
  it('strips markdown and caps length at a sentence boundary', () => {
    assert.equal(speakableText('**Your** bill is due'), 'Your bill is due');
    const long = 'This is a sentence that keeps going. '.repeat(40);
    const out = speakableText(long);
    assert.ok(out.length <= 600);
    assert.ok(out.endsWith('.'));
  });

  it('returns mp3 base64 from the TTS API', async () => {
    let sent;
    const fetchImpl = async (_url, init) => {
      sent = JSON.parse(init.body);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    };
    const out = await synthesizeSpeech({ apiKey: 'k', text: 'Hi there', fetchImpl });
    assert.equal(out.mime, 'audio/mpeg');
    assert.equal(out.base64, Buffer.from([1, 2, 3]).toString('base64'));
    assert.equal(sent.input, 'Hi there');
    assert.ok(sent.instructions);
  });
});
