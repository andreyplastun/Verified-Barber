import { sql } from 'drizzle-orm';

export const PRIOR_MEAN = 4.8;
export const PRIOR_WEIGHT = 10;
export const HALF_LIFE_TAU_DAYS = 45;
export const LOOKBACK_DAYS = 90;
// Activity is a gentle bonus, not the main driver: with nearly every barber at 5.0
// stars, a steeper bonus let a single review move a profile several places.
export const ACTIVITY_SATURATION_K = 5;
export const ACTIVITY_WEIGHT = 0.4;
// Scores closer than this are treated as equal, so tiny differences do not reorder
// the feed from one day to the next. Ties fall back to review count, then id.
export const SCORE_STEP = 0.1;

// Share the trust criteria, not the ranking window. Only the latest aggregate
// timestamp leaves the server; individual activity rows stay server-side.
export const trustedReviews = sql`
  FROM reviews r
  JOIN bookings b ON b.id = r.booking_id
  WHERE r.created_at <= now()
    AND r.is_finalized AND (r.publish_review OR r.is_private) AND NOT r.is_rating_limited
    AND coalesce(b.visit_trust_weight,
      CASE WHEN b.payment_status = 'refunded' OR b.not_completed_at IS NOT NULL THEN 0 ELSE 1 END) > 0
    AND NOT EXISTS (SELECT 1 FROM review_geodata g WHERE g.review_id = r.id AND g.final_weight = 0)`;

export const feedActivitySql = sql`
  SELECT r.specialist_id,
         extract(epoch FROM (now() - r.created_at)) / 86400.0 AS age_days
  ${trustedReviews}
    AND r.created_at >= now() - ${LOOKBACK_DAYS} * interval '24 hours'`;

export function latestTrustedSql(id?: number) {
  return sql`SELECT r.specialist_id, max(r.created_at) AS "lastReviewAt"
    ${trustedReviews}
    ${id === undefined ? sql`` : sql`AND r.specialist_id = ${id}`}
    GROUP BY r.specialist_id`;
}

type Activity = { specialist_id: number; age_days: number | string };
type Profile = { id: number; trustedRating: number; trustedReviewsCount: number; validReviewCount: number };

export function feedScore(profile: Profile, ages: number[]): number {
  let a = 0;
  for (const age of ages) {
    if (age >= 0 && age <= LOOKBACK_DAYS) a += Math.exp(-age / HALF_LIFE_TAU_DAYS);
  }
  return scoreFromActivity(profile, a);
}

export function scoreFromActivity(profile: Profile, a: number) {
  const n = profile.trustedReviewsCount;
  const q = n > 0 && profile.trustedRating > 0
    ? (n * profile.trustedRating + PRIOR_WEIGHT * PRIOR_MEAN) / (n + PRIOR_WEIGHT)
    : PRIOR_MEAN;
  const activity = 1 - Math.exp(-a / ACTIVITY_SATURATION_K);
  return q + ACTIVITY_WEIGHT * activity;
}

export function rankFeed<T extends Profile>(profiles: T[], activity: Activity[]): T[] {
  const byId = new Map<number, number[]>();
  for (const row of activity) {
    const ages = byId.get(row.specialist_id) ?? [];
    ages.push(Number(row.age_days));
    byId.set(row.specialist_id, ages);
  }
  return sortFeed(profiles, profile => feedScore(profile, byId.get(profile.id) ?? []));
}

export function rankCityFeed<T extends Profile & { activitySum: number }>(profiles: T[]): T[] {
  return sortFeed(profiles, profile => scoreFromActivity(profile, profile.activitySum));
}

function sortFeed<T extends Profile>(profiles: T[], score: (profile: T) => number): T[] {
  return profiles.map(profile => ({ profile, score: score(profile) }))
    .map(row => ({ ...row, bucket: Math.round(row.score / SCORE_STEP) }))
    .sort((a, b) => b.bucket - a.bucket ||
      b.profile.validReviewCount - a.profile.validReviewCount || a.profile.id - b.profile.id)
    .map(row => row.profile);
}
