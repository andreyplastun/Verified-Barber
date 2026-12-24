import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { RATING_WINDOW } from '../shared/rating-window';
import { restoreRepeatWeights } from './repeat-review-backfill';
import { trustedReviews } from './feed-ranking';

// Only disable the lifetime counter if the startup DDL failed. Review events
// can still update the rating and window count on the older schema.
let hasLifetimeColumn = true;

export async function runRatingWindowMigration(db: NodePgDatabase<any>, ddl: string, log: Pick<Console, 'log' | 'error'> = console) {
  hasLifetimeColumn = false;
  try {
    // Commit DDL separately: release its exclusive lock before the backfill,
    // and keep the column even if the slower recompute times out.
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '1500ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      await tx.execute(sql.raw(ddl));
    });
    hasLifetimeColumn = true;
    const { deltas, restored } = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      // Claim once across instances; rollback the marker along with any failed repair.
      const restored = await tx.transaction(async repair => {
        await repair.execute(sql`SET LOCAL lock_timeout = '1500ms'`);
        const claim = await repair.execute(sql`INSERT INTO app_config (key,value)
          VALUES ('altegio_repeat_90_backfill_v1','done') ON CONFLICT (key) DO NOTHING RETURNING key`);
        return claim.rows.length ? (await repair.execute(restoreRepeatWeights)).rowCount : 0;
      }).catch(error => {
        log.error('[rating-window] repeat backfill deferred', error instanceof Error ? error.message : 'unknown error');
        return 0;
      });
      const { rows: deltas } = await tx.execute(recomputeRatings());
      return { deltas, restored };
    });
    log.log('[rating-window]', { restored, changed: deltas[0]?.changed_count ?? 0, largest: deltas });
  } catch (error) {
    log.error('[rating-window] startup recompute failed', error instanceof Error ? error.stack ?? error.message : error);
  }
}

// The old seven-day damping factor was identical for every weight of a
// specialist, so it cancels between the numerator and denominator.
export function recomputeRatings(id?: number) {
  const forReviews = id === undefined ? sql`` : sql`AND r.specialist_id = ${id}`;
  const forSpecialist = id === undefined ? sql`` : sql`WHERE s.id = ${id}`;
  return sql`WITH eligible AS (
    SELECT r.specialist_id, r.id, r.rating,
      row_number() OVER (PARTITION BY r.specialist_id ORDER BY r.created_at DESC, r.id DESC) AS pos,
      coalesce(b.visit_trust_weight::float8, CASE WHEN b.payment_status = 'paid' THEN 1.05 ELSE 1 END) AS visit_weight
    ${trustedReviews} ${forReviews}
  ), weighted AS (
    SELECT e.specialist_id, e.rating,
      CASE WHEN e.pos <= ${RATING_WINDOW} THEN e.visit_weight * coalesce(g.final_weight::float8, 1) END AS w
    FROM eligible e LEFT JOIN (
      SELECT DISTINCT ON (review_id) review_id, final_weight FROM review_geodata ORDER BY review_id, id DESC
    ) g ON g.review_id = e.id
  ), scores AS (
    SELECT specialist_id, count(*)::int AS total, count(w)::int AS n,
      greatest(1, least(5, sum(rating*w)/nullif(sum(w),0)))::real AS score
    FROM weighted GROUP BY specialist_id
  ), next AS (
    SELECT s.id, s.trusted_rating AS old, coalesce(score,0) AS score,
      coalesce(n,0) AS n, coalesce(total,0) AS total
    FROM specialists s LEFT JOIN scores ON scores.specialist_id = s.id ${forSpecialist}
  ), changed AS (
    UPDATE specialists s SET trusted_rating = v.score, trusted_reviews_count = v.n
      ${hasLifetimeColumn ? sql`, trusted_reviews_total = v.total` : sql``}
    FROM next v WHERE s.id = v.id AND (s.trusted_rating, s.trusted_reviews_count, ${hasLifetimeColumn ? sql`s.trusted_reviews_total` : sql`v.total`})
      IS DISTINCT FROM (v.score, v.n, v.total)
    RETURNING s.id, v.old, s.trusted_rating AS new
  )
  SELECT id, old, new, count(*) OVER ()::int AS changed_count FROM changed
  WHERE old IS DISTINCT FROM new ORDER BY abs(new-old) DESC, id LIMIT 5`;
}

// Lifetime display counts and the unweighted average are independent of the window.
export function recomputeReviewCounts(id?: number) {
  return sql`WITH counts AS (
    SELECT s.id, count(r.id)::int AS total,
      count(r.id) FILTER (WHERE r.is_rating_limited IS NOT TRUE)::int AS valid,
      coalesce(avg(r.rating) FILTER (WHERE r.is_rating_limited IS NOT TRUE), 0)::real AS mean
    FROM specialists s LEFT JOIN reviews r ON r.specialist_id = s.id AND r.is_finalized
      AND (r.publish_review OR r.is_private)
    ${id === undefined ? sql`` : sql`WHERE s.id = ${id}`} GROUP BY s.id
  ) UPDATE specialists s SET review_count = c.total, valid_review_count = c.valid, average_rating = c.mean
    FROM counts c WHERE s.id = c.id`;
}
