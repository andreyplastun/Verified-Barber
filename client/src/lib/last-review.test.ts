import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastReviewLabel } from './last-review';

test('feed shows only dates older than 90 days; profile always shows the Almaty month', () => {
  const date = '2026-08-31T19:00:00.000Z';
  const limit = Date.parse(date) + 90 * 86400000;
  assert.equal(lastReviewLabel(null, 'feed'), null);
  assert.equal(lastReviewLabel(null, 'profile'), null);
  assert.equal(lastReviewLabel(date, 'feed', limit - 1), null);
  assert.equal(lastReviewLabel(date, 'feed', limit), null);
  assert.equal(lastReviewLabel(date, 'feed', limit + 1), 'Последний отзыв: сент. 2026');
  assert.equal(lastReviewLabel(date, 'profile', limit - 1), '· последний — сент. 2026');
  assert.equal(lastReviewLabel('2026-03-02', 'profile'), '· последний — март 2026');
});
