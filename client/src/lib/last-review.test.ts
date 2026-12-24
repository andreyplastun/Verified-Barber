import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasStaleReviews } from './last-review';

test('only show the stale status after 180 full days without a trusted review', () => {
  const date = '2026-06-01T00:00:00Z';
  const limit = Date.parse(date) + 180 * 86400000;
  assert.equal(hasStaleReviews(null, limit), false);
  assert.equal(hasStaleReviews('invalid', limit), false);
  assert.equal(hasStaleReviews(date, limit - 1), false);
  assert.equal(hasStaleReviews(date, limit), false);
  assert.equal(hasStaleReviews(date, limit + 1), true);
  assert.equal(hasStaleReviews(new Date(limit).toISOString(), limit + 1), false);
});
