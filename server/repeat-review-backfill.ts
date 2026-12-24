import { sql } from 'drizzle-orm';
import { ALTEGIO_REPEAT_DAYS, MANUAL_REPEAT_DAYS, bookingPhoneSql } from './review-invitation-policy';

// Look at the immediately preceding finalized review, including a review
// that did not itself count. Never promote an unverified or ambiguous match.
export const restoreRepeatWeights = sql`WITH history AS (
  SELECT r.id, r.created_at, ${sql.raw(bookingPhoneSql)} AS phone,
    lag(r.created_at) OVER (PARTITION BY r.specialist_id, ${sql.raw(bookingPhoneSql)}
      ORDER BY r.created_at, r.id) AS previous_at
  FROM reviews r JOIN bookings b ON b.id=r.booking_id
  WHERE r.is_finalized AND r.created_at <= now()
)
UPDATE review_geodata g SET repeat_weight=1, final_weight=1
FROM history h JOIN reviews r ON r.id=h.id JOIN bookings b ON b.id=r.booking_id
WHERE g.review_id=r.id AND g.booking_id=b.id AND b.specialist_id=r.specialist_id
  AND g.review_source='altegio' AND b.booking_source='altegio' AND b.status='completed'
  AND g.repeat_weight=0 AND g.final_weight=0 AND NOT r.is_rating_limited
  AND (r.publish_review OR r.is_private) AND b.payment_status IS DISTINCT FROM 'refunded'
  AND b.not_completed_at IS NULL AND coalesce(b.visit_trust_weight,1)>0
  AND length(h.phone) BETWEEN 10 AND 15
  AND h.created_at - h.previous_at >= ${ALTEGIO_REPEAT_DAYS} * interval '24 hours'
  AND h.created_at - h.previous_at < ${MANUAL_REPEAT_DAYS} * interval '24 hours'
  AND NOT EXISTS (SELECT 1 FROM review_geodata other WHERE other.review_id=r.id AND other.id<>g.id)`;
