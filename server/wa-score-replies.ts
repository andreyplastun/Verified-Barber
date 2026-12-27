import { isCloudPause } from './wa-cloud';
import type { Pool } from 'pg';
import { classifyReviewReply } from './review-reply-classifier';
import { firstName, scoreReplyText } from './review-reply-copy';
import { bookingPhoneSql } from './review-invitation-policy';

type DB = Pick<Pool, 'query'>;
export const scoreSchema = `SET LOCAL lock_timeout='1500ms';
SET LOCAL statement_timeout='10s';
CREATE TABLE IF NOT EXISTS wa_score_replies (
  visit_key integer PRIMARY KEY,
  request_id integer NOT NULL UNIQUE REFERENCES wa_messages(id) ON DELETE CASCADE,
  event_id text NOT NULL UNIQUE,
  claimed_at timestamp, low_text text, alert_at timestamp
);
ALTER TABLE wa_score_replies ENABLE ROW LEVEL SECURITY;`;

// Use the visit even when the short code has wrapped. Only use the phone
// fallback if the original message cannot be tied to a reliable visit.
const requestSql = `WITH last_request AS (
  SELECT id,booking_id,specialist_id,customer_phone,customer_name,specialist_name,sent_at,
    message_text LIKE '%lang=kz%' AS kz, message_text LIKE '%барберу %' AS dative
  FROM wa_messages WHERE customer_phone IN ($1, '+' || $1)
    AND message_type IN ('primary','reminder') AND status='sent' AND sent_at IS NOT NULL
    AND specialist_id>0 ORDER BY sent_at DESC,id DESC LIMIT 1
)
SELECT m.*, CASE WHEN m.booking_id>0 THEN m.booking_id ELSE -m.id END AS visit_key,
  m.sent_at > (now() AT TIME ZONE 'UTC') - interval '24 hours' AND m.sent_at <= now() AT TIME ZONE 'UTC' AS recent,
  EXISTS(SELECT 1 FROM wa_opt_outs WHERE phone IN ($1, '+' || $1)) AS stopped,
  CASE WHEN v.id IS NOT NULL THEN coalesce(v.has_review,false)
    OR EXISTS(SELECT 1 FROM reviews WHERE booking_id=v.id)
    OR EXISTS(SELECT 1 FROM magic_links WHERE booking_id=v.id AND review_submitted_at IS NOT NULL)
  ELSE EXISTS(SELECT 1 FROM reviews r JOIN bookings b ON b.id=r.booking_id
    WHERE r.specialist_id=m.specialist_id AND ${bookingPhoneSql}=$1
      AND r.created_at >= (now() AT TIME ZONE 'UTC') - interval '48 hours') END AS reviewed,
  v.status='cancelled' AS cancelled
FROM last_request m LEFT JOIN bookings v ON v.id=m.booking_id AND v.specialist_id=m.specialist_id`;

export const scoreKey = (id: number) => `score:${id}`;
export function scoreRequestId(key: string | null | undefined) {
  const match = /^score:([1-9]\d*)$/.exec(key ?? '');
  return match ? Number(match[1]) : null;
}

// True means the inbound belongs to the review flow: never fall through
// to the generic booking response, including after an earlier reply.
export async function handleScoreReply(
  db: DB,
  phone: string,
  text: string,
  enabled: boolean,
  lang: 'ru' | 'kz',
  dative: (name: string) => string,
  wake: () => void,
  receivedAt?: number,
) {
  const digits = phone.slice(1);
  const score = classifyReviewReply(text);
  const {
    rows: [request],
  } = await db.query(requestSql, [digits]);
  const sent = new Date(request?.sent_at).getTime();
  const inWindow =
    request?.recent &&
    (receivedAt == null || (receivedAt >= Math.floor(sent / 1000) * 1000 && receivedAt < sent + 86400000));
  const reason = !enabled
    ? 'flag_off'
    : !inWindow
      ? 'not_in_window'
      : request.reviewed
        ? 'review_exists'
        : null;
  const meta = JSON.stringify({ ...score, sent: false, skip_reason: reason });
  if (!inWindow) {
    await db.query(`INSERT INTO analytics_events(event_type,metadata) VALUES ('wa_score_reply',$1::jsonb)`, [
      meta,
    ]);
    // Unrelated booking enquiries keep the existing generic handler.
    return (
      (receivedAt != null && receivedAt < Math.floor(sent / 1000) * 1000) ||
      score.parsed_score10 !== null ||
      score.class !== 'neutral' ||
      /^[\d\s.,/\\]+$/u.test(text) ||
      /\d\s*(?:из|[/\\])\s*\d/iu.test(text)
    );
  }
  const canSend = !reason && !request.stopped && !request.cancelled;
  const language =
    lang === 'kz' || (request.kz && !/\p{L}/u.test(text)) || /(?:керемет|жаман)/iu.test(text) ? 'kz' : 'ru';
  const barber = request.specialist_name.trim();
  const body = scoreReplyText(
    score.class,
    language,
    request.customer_name,
    language === 'ru' && request.dative ? dative(barber) : barber,
  );
  const delay = 5000 + Math.floor(Math.random() * 15001);
  const {
    rows: [result],
  } = await db.query(
    `WITH logged AS (
    INSERT INTO analytics_events(event_type,booking_id,specialist_id,metadata,source)
    VALUES ('wa_score_reply',$5,$6,$3::jsonb,'whatsapp') RETURNING id
  ), reserved AS (
    INSERT INTO wa_score_replies(visit_key,request_id,event_id,low_text)
    SELECT $1,$2,id::text,$4 FROM logged ON CONFLICT DO NOTHING RETURNING request_id
  ), queued AS (
    INSERT INTO wa_messages(booking_id,specialist_id,customer_phone,customer_name,specialist_name,review_link,
      message_type,message_text,max_attempts,dedupe_key,scheduled_at,deadline)
    SELECT 0,0,$7,'','','','autoreply',$8,1,$9,(now() AT TIME ZONE 'UTC') + $10 * interval '1 millisecond',
      m.sent_at + interval '24 hours' FROM reserved JOIN wa_messages m ON m.id=reserved.request_id
      WHERE $11 RETURNING id
  ) SELECT id, EXISTS(SELECT 1 FROM reserved) AS first, EXISTS(SELECT 1 FROM queued) AS queued FROM logged`,
    [
      request.visit_key,
      request.id,
      meta,
      canSend && score.class === 'low' ? text : null,
      request.booking_id || null,
      request.specialist_id,
      digits,
      body,
      scoreKey(request.id),
      delay,
      canSend,
    ],
  );
  if (!result.first && !reason) {
    await db.query(
      `UPDATE analytics_events SET metadata=metadata || '{"skip_reason":"already_replied"}'::jsonb WHERE id=$1`,
      [result.id],
    );
  }
  if (result.queued) wake();
  return true;
}

export async function skipScore(
  db: DB,
  requestId: number,
  reason: 'review_exists' | 'flag_off' | 'not_in_window' | null,
) {
  const {
    rows: [skipped],
  } = await db.query(
    `UPDATE wa_score_replies SET low_text=NULL WHERE request_id=$1 AND claimed_at IS NULL RETURNING event_id`,
    [requestId],
  );
  if (skipped)
    await db.query(
      `UPDATE analytics_events SET metadata=metadata || jsonb_build_object('skip_reason',$2::text) WHERE id=$1`,
      [skipped.event_id, reason],
    );
}

export type LowAlert = { barber: string; client: string; branch: string; raw: string };
export async function dispatchScoreReply(
  db: DB,
  id: number,
  digits: string,
  requestId: number,
  enabled: boolean,
  send: (body: string) => Promise<string | null>,
  notify: (alert: LowAlert) => Promise<boolean>,
) {
  // The review/opt-out checks and durable claim use one database snapshot.
  // An interrupted or timed-out provider call must not be retried.
  const {
    rows: [request],
  } = await db.query(
    `WITH current_request AS (${requestSql}), claimed AS (
      UPDATE wa_score_replies a SET claimed_at=now() AT TIME ZONE 'UTC'
      FROM wa_messages q, current_request r
      WHERE $5 AND r.recent AND NOT r.stopped AND NOT r.reviewed AND r.cancelled IS NOT TRUE
        AND r.id=$2 AND a.request_id=r.id AND a.claimed_at IS NULL
        AND q.id=$3 AND q.status='sending' AND q.customer_phone=$1 AND q.dedupe_key=$4
        AND q.message_type='autoreply' AND q.deadline>now() AT TIME ZONE 'UTC'
      RETURNING q.message_text,a.event_id,a.low_text
    ) SELECT r.*,c.* FROM current_request r LEFT JOIN claimed c ON true`,
    [digits, requestId, id, scoreKey(requestId), enabled],
  );
  const reason = !enabled
    ? 'flag_off'
    : !request?.recent || request.id !== requestId || request.cancelled
      ? 'not_in_window'
      : request.reviewed
        ? 'review_exists'
        : null;
  if (reason || request.stopped) {
    await skipScore(db, requestId, reason);
    return { skipped: reason ?? 'opt_out' } as const;
  }
  if (!request.event_id) return { skipped: 'already_replied' } as const;
  let providerId;
  try {
    providerId = await send(request.message_text);
  } catch (error) {
    if (isCloudPause(error)) {
      await db.query('UPDATE wa_score_replies SET claimed_at=NULL WHERE request_id=$1',[requestId]);
      throw error;
    }
    if (request.low_text)
      await db.query('UPDATE wa_score_replies SET low_text=NULL WHERE request_id=$1', [requestId]);
    throw error;
  }
  // A logging or notification failure must never turn a successful send into a retry.
  try {
    await db.query(`UPDATE analytics_events SET metadata=metadata || '{"sent":true}'::jsonb WHERE id=$1`, [
      request.event_id,
    ]);
    if (request.low_text) {
      const {
        rows: [s],
      } = await db.query(`SELECT ${branchSql} AS branch FROM specialists s WHERE s.id=$1`, [
        request.specialist_id,
      ]);
      const alert = {
        barber: request.specialist_name,
        client: firstName(request.customer_name),
        raw: request.low_text,
        branch: s?.branch || 'Не указан',
      };
      if (await notify(alert).catch(() => false)) {
        await db.query('UPDATE wa_score_replies SET low_text=NULL WHERE request_id=$1', [requestId]);
      } else {
        await db.query(
          `WITH alert AS (UPDATE wa_score_replies SET alert_at=now() AT TIME ZONE 'UTC' WHERE request_id=$1)
          INSERT INTO analytics_events(event_type,booking_id,specialist_id,metadata)
          SELECT 'wa_low_score_alert',booking_id,specialist_id,metadata FROM analytics_events WHERE id=$2`,
          [requestId, request.event_id],
        );
      }
    }
  } catch {
    console.error('[WA_AUTOREPLY] score reporting failed after send');
  }
  return { providerId } as const;
}

const branchSql = `concat_ws(', ',s.city,nullif(s.service_location,''),nullif(s.work_address,''),
  CASE WHEN nullif(s.service_location,'') IS NULL AND nullif(s.work_address,'') IS NULL
    THEN 'филиал №' || coalesce(s.booking_location_id,s.altegio_company_id) END)`;

export async function listLowScores(db: DB) {
  const { rows } = await db.query(`SELECT a.request_id AS id,a.alert_at AS at,a.low_text AS raw,
    m.specialist_name AS barber,split_part(trim(m.customer_name),' ',1) AS client,
    ${branchSql} AS branch
    FROM wa_score_replies a JOIN wa_messages m ON m.id=a.request_id
    LEFT JOIN specialists s ON s.id=m.specialist_id
    WHERE a.alert_at IS NOT NULL ORDER BY a.alert_at DESC LIMIT 20`);
  return rows.map((row) => ({ ...row, client: firstName(row.client) }));
}
