import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildTalkVocabulary, pickBestVoice, siblingApiUrl, thinkingLabel, toSpokenText } from '../voice/talkVoiceCore';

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

  it('accepts a nested endpoint', () => {
    assert.equal(
      siblingApiUrl('https://api.example.com/chat', 'realtime/call'),
      'https://api.example.com/realtime/call'
    );
    assert.equal(
      siblingApiUrl('https://api.example.com/v1/chat/?x=1', 'realtime/call'),
      'https://api.example.com/v1/realtime/call'
    );
    assert.equal(
      siblingApiUrl('https://api.example.com/', '/realtime/call'),
      'https://api.example.com/realtime/call'
    );
  });
});

describe('toSpokenText', () => {
  it('turns the Today agenda into natural sentences', () => {
    assert.equal(
      toSpokenText('Today\nA · Overdue\nB · Overdue\nC · Habit\n+2 more'),
      "You've got 2 things today. A and B are overdue. You also still need to complete your c for the day. There are 2 more on screen."
    );
  });

  it('reads the spec example: overdue, reminder, class and habit lines together', () => {
    assert.equal(
      toSpokenText(
        'Today\nPay Etisalat · Overdue\nPay DEWA · Overdue\nPay Salik · Overdue\nSwimming · 5:30 PM\nCall landlord · Reminder\nWalk · Habit'
      ),
      "You've got 5 things today. Pay Etisalat, Pay DEWA and Pay Salik are overdue, Swimming is at 5:30 PM, and Call landlord is a reminder. You also still need to complete your walk for the day."
    );
  });

  it('groups plural reminders, habits and classes', () => {
    assert.equal(
      toSpokenText('Today\nA · Reminder\nB · Reminder\nC · Habit\nD · Habit\nE · Class\nF · Class'),
      "You've got 4 things today. A and B are reminders, and E and F are classes. You also still need to complete your c and your d for the day."
    );
    assert.equal(
      toSpokenText('Today\nGym · Class\nRead · Reminder'),
      "You've got 2 things today. Gym is a class, and Read is a reminder."
    );
  });

  it('says habits as a nudge, not a label (the user\'s "what is overdue" example)', () => {
    assert.equal(
      toSpokenText('Overdue\nPay DEWA and Salik · Overdue\nPay Etisalat · Overdue\nWalk · Habit'),
      "You've got 2 things overdue. Pay DEWA and Salik and Pay Etisalat are overdue. You also still need to complete your walk for the day."
    );
    assert.equal(
      toSpokenText('Today\nRead 10 pages · Habit\nWalk · Habit'),
      'You still need to complete read 10 pages and your walk for the day.'
    );
    // Done habits stay in the done list (no "still need to complete").
    const done = toSpokenText('Done today\nWalk · Habit\nPay DEWA');
    assert.match(done, /^You've done 2 things today\./);
    assert.doesNotMatch(done, /still need/);
  });

  it('uses "1 thing" and "There is 1 more"', () => {
    assert.equal(
      toSpokenText('Today\nPay DEWA · Overdue\n+1 more'),
      "You've got 1 thing today. Pay DEWA is overdue. There is 1 more on screen."
    );
  });

  it('sums several "+N more" lines and ignores them in the count', () => {
    assert.equal(
      toSpokenText('Today\nA · Habit\n+1 more\n+2 more'),
      "You still need to complete your a for the day. There are 3 more on screen."
    );
  });

  it('handles the plain-title scopes (Overdue, Tomorrow, Done today)', () => {
    assert.equal(
      toSpokenText('Overdue\nPay Etisalat\nPay DEWA\nRenew Emirates ID\n+4 more'),
      "You've got 3 things overdue. Pay Etisalat, Pay DEWA and Renew Emirates ID. There are 4 more on screen."
    );
    assert.equal(
      toSpokenText('Tomorrow\nDentist\nSchool trip form'),
      "You've got 2 things tomorrow. Dentist and School trip form."
    );
    assert.equal(
      toSpokenText('Done today\nWalk\nRead'),
      "You've done 2 things today. Walk and Read."
    );
  });

  it('reads dated lists one item at a time', () => {
    assert.equal(
      toSpokenText('This week\nPay DEWA · Fri\nCar service · Oct 6\nRent · Tomorrow'),
      "For this week, you've got 3 things. Pay DEWA is on Fri, Car service is on Oct 6, and Rent is tomorrow."
    );
    assert.equal(
      toSpokenText('Coming up\nSwimming · tomorrow 5pm\nPay DEWA'),
      "For coming up, you've got 2 things. Swimming is tomorrow 5pm, and Pay DEWA is coming up."
    );
  });

  it('keeps a named heading readable', () => {
    assert.equal(
      toSpokenText('Next week for Saara\nSchool trip · Mon'),
      "For next week for Saara, you've got 1 thing. School trip is on Mon."
    );
  });

  it('leaves single-line replies unchanged', () => {
    for (const line of [
      'Opening that item.',
      'Nothing overdue right now.',
      'Done. I added “Pay DEWA” for Friday.',
      "You've got 3 things today.",
    ]) {
      assert.equal(toSpokenText(line), line);
    }
  });

  it('copes with empty and odd input', () => {
    assert.equal(toSpokenText(''), '');
    assert.equal(toSpokenText('\n'), '');
    assert.equal(toSpokenText('Hello\n'), 'Hello');
    assert.equal(toSpokenText(undefined as unknown as string), '');
  });

  it('turns other multi-line text into sentences instead of reading line breaks', () => {
    assert.equal(
      toSpokenText('Added the reminder.\nI also moved your bill to Friday.'),
      'Added the reminder. I also moved your bill to Friday.'
    );
    assert.equal(toSpokenText('Added it\nMoved the bill'), 'Added it. Moved the bill.');
  });

  it('never leaves list symbols or line breaks in the spoken form', () => {
    const spoken = toSpokenText('Today\nA · Overdue\nB · Class\nC · Habit\n+2 more');
    assert.ok(!spoken.includes('·'));
    assert.ok(!spoken.includes('\n'));
    assert.ok(!spoken.includes('+2'));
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

describe('thinkingLabel', () => {
  it('names the work for common questions', () => {
    assert.equal(thinkingLabel('When do I have to pay Etisalat?'), "Checking what's due…");
    assert.equal(thinkingLabel("what's overdue"), "Checking what's due…");
    assert.equal(thinkingLabel('How much did I spend on groceries this month?'), 'Adding up your spending…');
    assert.equal(thinkingLabel('How many classes are left for Saara?'), 'Checking your classes…');
    assert.equal(thinkingLabel('What is the wifi password'), 'Looking that up…');
  });
  it('names the work for changes', () => {
    assert.equal(thinkingLabel('Remind me to pay DEWA on Friday'), 'Setting your reminder…');
    assert.equal(thinkingLabel('I spent 45 dirhams at Carrefour'), 'Adding your expense…');
    assert.equal(thinkingLabel('Delete the Salik reminder'), 'Removing that…');
    assert.equal(thinkingLabel('Open my Netflix subscription'), 'Opening that…');
    assert.equal(thinkingLabel('I finished my walk'), 'Logging that…');
  });
  it('falls back gently', () => {
    assert.equal(thinkingLabel(''), 'One moment…');
    assert.equal(thinkingLabel('Saara likes swimming'), 'On it…');
  });
});
