import { sql } from 'drizzle-orm';

export const FRESH_DAYS = 30;

// Keep activity server-side. Only finalized reviews that contribute to the
// trusted rating qualify; a private rating never exposes a date or review row.
export const feedActivitySql = sql`
  SELECT r.specialist_id AS id, count(*)::int AS recent,
         extract(epoch FROM (now() - max(r.created_at))) / 86400.0 AS age
  FROM reviews r
  JOIN bookings b ON b.id = r.booking_id
  WHERE r.created_at BETWEEN now() - ${FRESH_DAYS} * interval '24 hours' AND now()
    AND r.is_finalized AND (r.publish_review OR r.is_private) AND NOT r.is_rating_limited
    AND coalesce(b.visit_trust_weight,
      CASE WHEN b.payment_status = 'refunded' OR b.not_completed_at IS NOT NULL THEN 0 ELSE 1 END) > 0
    AND NOT EXISTS (SELECT 1 FROM review_geodata g WHERE g.review_id = r.id AND g.final_weight = 0)
  GROUP BY r.specialist_id`;

type Activity = { id: number; recent: number; age: number | string };
type Profile = { id: number; trustedRating: number; validReviewCount: number };

export function rankFeed<T extends Profile>(profiles: T[], activity: Activity[]): T[] {
  const byId = new Map(activity.map(row => [row.id, row]));
  return profiles.map(profile => {
    const row = byId.get(profile.id);
    const age = Number(row?.age ?? Infinity);
    const recent = row && age >= 0 && age <= FRESH_DAYS ? row.recent : 0;
    // Up to 0.5 for freshness and 0.2 for consistent activity. These points
    // only affect order, never the displayed rating. Volume saturates at five.
    const bonus = recent ? 0.5 * (1 - age / FRESH_DAYS) + 0.04 * Math.min(recent, 5) : 0;
    return { profile, active: Number(recent > 0), score: profile.trustedRating + bonus };
  }).sort((a, b) => b.active - a.active || b.score - a.score ||
    b.profile.validReviewCount - a.profile.validReviewCount || a.profile.id - b.profile.id)
    .map(row => row.profile);
}
