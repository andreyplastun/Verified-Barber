import { sql, type SQLWrapper } from 'drizzle-orm';
import type { Pool } from 'pg';

// Private admin settings, deliberately not fields in the public specialist API.
// Store an explicit zero when removed, so a restart cannot restore a cleared cap.
export const limitPrefix = 'review-weekly:';
export const limitKey = (id: number) => `${limitPrefix}${id}`;
export const validWeeklyLimit = (value: unknown) =>
  value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 999);

// Guard production IDs against unrelated records in a different database.
export const seedLimits = `INSERT INTO app_config(key,value)
  SELECT 'review-weekly:' || s.id, defaults.cap FROM specialists s
  JOIN (VALUES (16,'Ильяс','Астана','4'), (38,'Ксения','Караганда','4'), (31,'Икрам','Астана','5'))
    AS defaults(id,name,city,cap) ON s.id=defaults.id AND trim(s.name)=defaults.name AND s.city=defaults.city
  WHERE s.category='barber' ON CONFLICT (key) DO NOTHING`;

let ready: Promise<void> | undefined;
export function ensureSpecialistLimits(pool: Pick<Pool, 'query'>) {
  return (ready ??= pool
    .query(seedLimits)
    .then(() => {})
    .catch((error) => {
      ready = undefined;
      throw error;
    }));
}

// Compute blocked IDs once per statement, not once per queued visit. The same
// predicate runs again under the channel lock at the final queued -> sending claim.
export function withinSpecialistLimit(type: SQLWrapper, specialistId: SQLWrapper) {
  return sql`(${type} NOT IN ('primary','reminder') OR ${specialistId} NOT IN (
    WITH limits AS (
      SELECT split_part(key,':',2)::integer AS id, value::int AS cap FROM app_config
      WHERE key ~ '^review-weekly:[0-9]+$' AND value ~ '^[1-9][0-9]{0,2}$'
    ), recent AS (
      SELECT l.id,l.cap,CASE WHEN w.status='sent' THEN w.sent_at ELSE coalesce(w.sending_started_at,w.created_at) END AS at_utc
      FROM limits l JOIN wa_messages w ON w.specialist_id=l.id
      WHERE w.message_type IN ('primary','reminder') AND w.status IN ('sent','sending')
    ) SELECT id FROM recent WHERE at_utc > (now() AT TIME ZONE 'UTC') - interval '168 hours'
      GROUP BY id,cap HAVING count(*) >= cap OR count(*) FILTER (
        WHERE at_utc >= (date_trunc('day', now() AT TIME ZONE 'Asia/Almaty') AT TIME ZONE 'Asia/Almaty') AT TIME ZONE 'UTC'
      ) >= (cap+6)/7
  ))`;
}

// Within one dispatch tier the queue is oldest-deadline-first. Barbers who already
// have many trusted reviews are treated as if their request had a later deadline
// (+1 hour per review, capped at 100), so barbers with fewer reviews go slightly
// ahead but nobody starves: any request still wins after waiting long enough.
export const REVIEW_DELAY_CAP = 100;
export function fairDeadline(type: SQLWrapper, reviews: SQLWrapper, deadline: SQLWrapper) {
  return sql`COALESCE(${deadline}, '2099-01-01'::timestamp)
    + CASE WHEN ${type}='primary' THEN LEAST(COALESCE(${reviews},0), ${REVIEW_DELAY_CAP}) * interval '1 hour' ELSE interval '0' END`;
}

export function growthOrder(type: SQLWrapper, reviews: SQLWrapper) {
  return sql`CASE WHEN ${type}='primary' AND ${reviews}<20 THEN 0 ELSE 1 END`;
}
