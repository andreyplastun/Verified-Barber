import test from 'node:test';
import assert from 'node:assert/strict';
import { rankFeed } from './feed-ranking';
const profile = (id: number, trustedRating: number, validReviewCount = 1) => ({ id, trustedRating, validReviewCount });
const review = (id: number, age: number, recent = 1) => ({ id, age, recent });
const ids = (rows: ReturnType<typeof profile>[]) => rows.map(r => r.id);

test('fresh low rating outranks old formed five until the rolling cutoff', () => {
  const rows = [profile(1, 5, 120), profile(2, 1), profile(3, 0, 0)];
  assert.deepEqual(ids(rankFeed(rows, [review(2, 30)])), [2,1,3]);
  assert.deepEqual(ids(rankFeed(rows, [review(2, 30.001)])), [1,2,3]);
  assert.deepEqual(ids(rankFeed(rows, [review(2, 0)])), [2,1,3]);
});
test('freshness and frequency matter without overwhelming rating or changing profiles', () => {
  const rows = [profile(1,5),profile(2,4.9),profile(3,4.9),profile(4,4)];
  const ranked = rankFeed(rows, [review(1,28),review(2,1),review(3,1,4),review(4,0,200)]);
  assert.deepEqual(ids(ranked), [3,2,1,4]);
  assert.deepEqual(ranked[0], profile(3,4.9));
  assert.deepEqual(ids(rankFeed(rows, rows.map(r => review(r.id,1)))), [1,2,3,4]);
});
