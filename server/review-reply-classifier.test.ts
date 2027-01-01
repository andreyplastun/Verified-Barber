import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyReviewReply as classify } from './review-reply-classifier';

test('explicit scales, reverse scales and enthusiasm', () => {
  for (const [text, kind, score] of [
    ['100/10', 'high', 10],
    ['10/100', 'low', 1],
    ['80/100', 'mid', 8],
    ['3/10', 'low', 3],
    ['5/5', 'high', 10],
    ['4/5', 'mid', 8],
    ['1000/10', 'high', 10],
    [' 8,5 из 10 баллов 🔥', 'mid', 8.5],
    ['9\\10', 'high', 9],
    ['6/10', 'low', 6],
    ['6,5 / 10', 'neutral', 6.5],
    ['0/10', 'low', 0],
    ['👍 3/10', 'neutral', 3],
    ['10/10👎', 'neutral', 10],
  ] as const)
    assert.deepEqual(classify(text), { class: kind, parsed_score10: score }, text);
});
test('single scores, words, mixed sentiment and untrusted input', () => {
  for (const [kind, inputs] of Object.entries({
    high: ['95', '85', '101', '9', '10', 'отлично', 'класс', '👍', '🔥', '❤️', 'спасибо', 'Керемет!'],
    mid: ['7', '8', '70', '84'],
    low: ['1', '3', '20', '29', 'ужасно', 'плохо', 'кошмар', 'не понравилось', '👎', 'ұнамады'],
    neutral: [
      '11',
      '15',
      '5',
      '50',
      '4',
      '6',
      '30',
      '69',
      'ок',
      '',
      '5/0',
      'плохо, но спасибо',
      'не плохо',
      '👎👍',
      '100/10/10',
      '3?',
      'в 3 часа',
      '8'.repeat(5000),
      null,
      {},
      undefined,
    ],
  }))
    for (const input of inputs) assert.equal(classify(input).class, kind, String(input));
});
