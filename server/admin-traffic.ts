import { postReviewEvents } from "../shared/post-review";
import { sql, type SQL } from 'drizzle-orm';

// `x11; linux` = desktop Linux Chrome: real clients come from phones, while these
// hits arrive with a fresh anon_id each time (headless/automated browsers).
export const botPattern = 'bot|crawl|spider|slurp|facebookexternalhit|meta-externalagent|meta-webindexer|headless|lighthouse|^whatsapp/|vkshare|x11; linux';

// `source` on booking_click is the destination channel, not how the visit began.
// Older clicks/views have no entry marker. Never infer it from a shared user agent.
export function trafficStats(eventsPeriod: SQL, submittedPeriod: SQL) {
  return sql`WITH human AS (
    SELECT event_type, source, anon_id, specialist_id, user_agent, metadata->>'trafficEntry' AS entry
    FROM analytics_events WHERE ${eventsPeriod} AND coalesce(user_agent,'') !~* ${botPattern}
  ), opens AS (
    SELECT * FROM human WHERE event_type='app_open' AND entry IS DISTINCT FROM 'review_link'
  ), top AS (
    SELECT specialist_id AS id, count(*)::int AS count FROM human
    WHERE event_type='profile_view'
    GROUP BY specialist_id
  ) SELECT
    (SELECT count(*) FROM opens) AS app_opens,
    (SELECT count(DISTINCT nullif(trim(anon_id),'')) FROM opens) AS unique_visitors,
    (SELECT count(DISTINCT user_agent) FROM opens) AS ua_uniques,
    count(*) AS total,
    ${sql.join(postReviewEvents.map(key => sql`count(*) FILTER (WHERE event_type=${key}) AS ${sql.identifier(key)}`),sql`, `)},
    count(*) FILTER (WHERE event_type='profile_view' AND entry='website') AS views,
    count(*) FILTER (WHERE event_type='booking_click' AND entry='website') AS clicks,
    count(*) FILTER (WHERE event_type='magic_link_opened') AS wa_opens,
    count(*) FILTER (WHERE event_type='profile_view' AND entry='review_link') AS wa_views,
    count(*) FILTER (WHERE event_type='booking_click' AND entry='review_link') AS wa_clicks,
    count(*) FILTER (WHERE event_type='profile_view' AND entry IS NULL) AS unknown_views,
    count(*) FILTER (WHERE event_type='booking_click' AND entry IS NULL) AS unknown_clicks,
    count(*) FILTER (WHERE event_type='booking_click' AND source='whatsapp' AND entry='website') AS site_whatsapp,
    count(*) FILTER (WHERE event_type='booking_click' AND source='booking_url' AND entry='website') AS site_online,
    count(*) FILTER (WHERE event_type='booking_click' AND source='whatsapp' AND entry='review_link') AS link_whatsapp,
    count(*) FILTER (WHERE event_type='booking_click' AND source='booking_url' AND entry='review_link') AS link_online,
    count(*) FILTER (WHERE event_type='booking_click' AND source='whatsapp') AS all_whatsapp,
    count(*) FILTER (WHERE event_type='booking_click' AND source='booking_url') AS all_online,
    count(DISTINCT specialist_id) FILTER (WHERE event_type='profile_updated') AS edits,
    (SELECT count(DISTINCT ml.booking_id) FROM magic_links ml
      WHERE ml.review_submitted_at IS NOT NULL AND ${submittedPeriod}
      AND EXISTS (SELECT 1 FROM analytics_events e WHERE e.magic_link_id=ml.id
        AND e.event_type='magic_link_opened' AND coalesce(e.user_agent,'') !~* ${botPattern})) AS wa_reviews,
    (SELECT json_agg(json_build_object('id',t.id,'name',coalesce(s.name,'#'||t.id,'Профиль не указан'),'count',t.count)
      ORDER BY t.count DESC,t.id) FROM top t LEFT JOIN specialists s ON s.id=t.id) AS top_profiles
  FROM human`;
}
