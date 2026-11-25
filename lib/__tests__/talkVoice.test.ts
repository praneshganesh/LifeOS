import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildTalkVocabulary, pickBestVoice, siblingApiUrl } from '../voice/talkVoiceCore';

describe('Talk vocabulary', () => {
  it('collects user names in priority order without junk or dupes', () => {
    const v = buildTalkVocabulary([
      ['Etisalat', 'etisalat', undefined],
      ['Pay DEWA', 'Unknown', '—'],
      ['Saara', 'x'],
    ]);
    assert.deepEqual(v, ['Etisalat', 'Pay DEWA', 'Saara']);
  });

  it('caps the list', () => {
    const many = Array.from({ length: 300 }, (_, i) => `Name ${i}`);
    assert.equal(buildTalkVocabulary([many], 100).length, 100);
  });
});

describe('siblingApiUrl', () => {
  it('swaps /chat for the endpoint', () => {
    assert.equal(siblingApiUrl('https://api.example.com/chat', 'transcribe'), 'https://api.example.com/transcribe');
    assert.equal(siblingApiUrl('https://api.example.com/v1/chat/', 'speak'), 'https://api.example.com/v1/speak');
    assert.equal(siblingApiUrl('https://api.example.com/', 'speak'), 'https://api.example.com/speak');
  });
});

describe('pickBestVoice', () => {
  const voices = [
    { identifier: 'com.apple.voice.compact.en-US.Samantha', name: 'Samantha', language: 'en-US', quality: 'Default' },
    { identifier: 'com.apple.speech.synthesis.voice.Zarvox', name: 'Zarvox', language: 'en-US', quality: 'Default' },
    { identifier: 'com.apple.voice.enhanced.en-GB.Serena', name: 'Serena', language: 'en-GB', quality: 'Enhanced' },
    { identifier: 'com.apple.voice.premium.en-US.Zoe', name: 'Zoe', language: 'en-US', quality: 'Enhanced' },
    { identifier: 'com.apple.voice.premium.ar-001.Majed', name: 'Majed', language: 'ar-001', quality: 'Enhanced' },
  ];

  it('prefers premium English over enhanced and compact', () => {
    assert.equal(pickBestVoice(voices, 'en-AE')?.name, 'Zoe');
  });

  it('returns null when only stock/novelty voices exist (OS default)', () => {
    assert.equal(pickBestVoice(voices.slice(0, 2)), null);
  });
});
