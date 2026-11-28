import assert from 'node:assert/strict';
import test from 'node:test';
import { askedToStop } from '../src/mail/guards.mjs';

const asks = (text) => askedToStop({ text });

test('explicit requests to stop count as an opt-out', () => {
  for (const text of ['Stop', 'STOP.', 'Stop, please.', 'stop\n\nSent from my iPhone', 'Unsubscribe', 'Please unsubscribe me',
    'Please stop emailing me.', 'Stop sending these.', 'Remove me from your list', 'Take me off your list',
    'Do not contact us again.', 'Don’t email me', 'Leave me alone']) {
    assert.equal(asks(text), true, text);
  }
});

test('ordinary uses of "stop" and polite refusals do not mute a sender', () => {
  for (const text of ['Can you stop by on Friday?', 'We fly non-stop to Delhi.', 'Meet at the bus stop.',
    'Please stop the old site before launch.', 'Stop by tomorrow', 'No thanks, the blue one is better.',
    'I’m not interested in the dark theme.', 'Don’t email me the file, use WhatsApp.', 'Stop sending the invoice to Ravi.']) {
    assert.equal(asks(text), false, text);
  }
});

test('a quoted footer below a reply is ignored, even when the "wrote:" line wraps', () => {
  const footer = 'If you’d rather not hear from us, reply “stop” and we won’t write again.';
  assert.equal(asks(`Sounds good, call me.\n\nOn Mon, 30 Nov 2026 at 10:30, Studio\n<studio@example.com> wrote:\n${footer}`), false);
  assert.equal(asks(`Sounds good.\n> Stop`), false);
});
