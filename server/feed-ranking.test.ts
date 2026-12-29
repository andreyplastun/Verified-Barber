import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVITY_SATURATION_K, ACTIVITY_WEIGHT, SCORE_STEP, feedScore, PRIOR_MEAN, rankFeed } from './feed-ranking';

const profile = (id: number, trustedRating: number, trustedReviewsCount: number, validReviewCount = trustedReviewsCount) =>
  ({ id, trustedRating, trustedReviewsCount, validReviewCount });
const reviews = (specialist_id: number, ages: number[]) => ages.map(age => ({ specialist_id, age_days: String(age) }));
const established = profile(1, 5, 89);
const newcomer = profile(2, 5, 1);
const regular = profile(3, 5, 10);
const older = [31, 38, 45, 52, 59, 66];
const frequent = [1, 5, 10, 14, 19, 25, 30, 40, 55, 75];

test('regular activity leads, six older reviews and strong history beat a single recent five', () => {
  const ranked = rankFeed([newcomer, established, regular], [
    ...reviews(2, [1]), ...reviews(1, older), ...reviews(3, frequent),
  ]);
  assert.deepEqual(ranked, [regular, established, newcomer]);
  assert.deepEqual(regular, profile(3, 5, 10));
});

test('a day of aging including day 30 to 31 changes scores by at most 2%', () => {
  for (const [person, ages] of [[established, older.map(age => age - 1)], [regular, frequent], [newcomer, [1]]] as const) {
    const before = feedScore(person, [...ages]);
    const after = feedScore(person, ages.map(age => age + 1));
    assert.ok(after < before && (before - after) / before <= 0.02);
  }
});

test('without recent reviews only trusted history determines quality; no profile disappears', () => {
  const low = profile(4, 4, 2, 80);
  const empty = profile(5, 0, 0);
  assert.equal(feedScore(low, []), (2 * 4 + 10 * 4.8) / 12);
  assert.equal(feedScore(established, [91]), (89 * 5 + 10 * 4.8) / 99);
  assert.equal(feedScore(profile(6, 0, 20), []), PRIOR_MEAN);
  assert.equal(feedScore(profile(7, 5, 0), []), PRIOR_MEAN);
  assert.deepEqual(rankFeed([low, empty, established], []), [established, empty, low]);
});

test('each review contributes separately up to and including day 90', () => {
  const a = Math.exp(-0.5 / 45) + Math.exp(-90 / 45);
  const expected = (5 + 48) / 11 + ACTIVITY_WEIGHT * (1 - Math.exp(-a / ACTIVITY_SATURATION_K));
  assert.ok(Math.abs(feedScore(newcomer, [0.5, 90, 91]) - expected) < 1e-12);
});

test('equal scores use valid count descending then id ascending', () => {
  const more = profile(8, 5, 1, 3);
  const same = profile(9, 5, 1);
  assert.deepEqual(rankFeed([same, newcomer, more], []), [more, newcomer, same]);
});

test('scores within one step keep their order: review count decides, not tiny score gaps', () => {
  const more = profile(10, 5, 50);
  const fewer = profile(11, 5, 40);
  const activity = [...reviews(10, [3]), ...reviews(11, [3, 80])];
  const gap = feedScore(fewer, [3, 80]) - feedScore(more, [3]);
  assert.ok(gap > 0 && gap < SCORE_STEP / 2, String(gap));
  assert.deepEqual(rankFeed([fewer, more], activity).map(p => p.id), [10, 11]);
  assert.deepEqual(rankFeed([more, fewer], activity).map(p => p.id), [10, 11]);
});

test('one extra recent review moves a profile at most a couple of places among close rivals', () => {
  const rivals = Array.from({ length: 12 }, (_, i) => profile(20 + i, 5, 30 + i));
  const base = rivals.flatMap((p, i) => reviews(p.id, [4 + i, 20 + i * 2, 40 + i * 3]));
  const before = rankFeed(rivals, base).map(p => p.id);
  const target = before[8];
  const after = rankFeed(rivals, [...base, ...reviews(target, [0.5])]).map(p => p.id);
  assert.ok(Math.abs(after.indexOf(target) - 8) <= 2);
});

test('aggregated city activity preserves the per-review scores, order and ties', async () => {
  const { rankCityFeed, scoreFromActivity } = await import('./feed-ranking');
  const fixture = [established, newcomer, regular, profile(4, 0, 0), profile(5, 0, 0)];
  const ages = [older, [1], [...frequent, 90, 91], [], []];
  const sums = fixture.map((p, i) => ({ ...p, activitySum: ages[i].reduce((sum, age) =>
    age <= 90 ? sum + Math.exp(-age / 45) : sum, 0) }));
  sums.forEach((p, i) => assert.equal(scoreFromActivity(p, p.activitySum), feedScore(p, ages[i])));
  const old = rankFeed(fixture, fixture.flatMap((p, i) => reviews(p.id, ages[i])));
  assert.deepEqual(rankCityFeed(sums).map(p => p.id), old.map(p => p.id));
});
