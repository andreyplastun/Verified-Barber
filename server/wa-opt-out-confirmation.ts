import type { Pool } from "pg";
import { isSpecialistPhone, kazakh } from "./wa-autoreply";
import { waLanguage } from "./wa-language";
import { isOptOutMessage } from "./wa-opt-out";

type DB = Pick<Pool, "query">;
const copy = {
  ru: `Готово, вы отписались. Запросы отзывов от Rateus больше не придут.
Rateus — рейтинг барберов по отзывам реальных клиентов. Выбрать мастера можно на rateus.kz`,
  kk: `Дайын, сіз жазылымнан бас тарттыңыз. Rateus-тан пікір сұраулары енді келмейді.
Rateus — нақты клиенттердің пікірлері бойынша барберлер рейтингі. Шеберді rateus.kz сайтында таңдай аласыз`,
};

// Only the transaction that inserts the opt-out may create a confirmation.
// The deadline is tied to the original signed inbound event, never a later chat.
export async function recordCloudOptOut(
  db: DB,
  phone: string,
  text: string,
  inboundId: string,
) {
  if (!isOptOutMessage(text)) return false;
  const specialist = await isSpecialistPhone(db, "+" + phone);
  const {
    rows: [last],
  } = await db.query(
    `SELECT customer_name, review_link FROM wa_messages
    WHERE customer_phone IN ($1,'+' || $1) AND status='sent'
    ORDER BY sent_at DESC NULLS LAST, id DESC LIMIT 1`,
    [phone],
  );
  const language = last
    ? waLanguage(last.customer_name || "", last.review_link || "")
    : kazakh.test(text)
      ? "kk"
      : "ru";
  const queued = await db.query(
    `WITH opted AS (
    INSERT INTO wa_opt_outs(phone) VALUES ($1) ON CONFLICT(phone) DO NOTHING RETURNING phone
  ) INSERT INTO wa_messages(booking_id,specialist_id,customer_phone,customer_name,specialist_name,
      review_link,message_type,message_text,template_index,max_attempts,attempts,scheduled_at,deadline,dedupe_key)
    SELECT 0,0,o.phone,'','','','optout_confirm',$3,0,1,0,now() AT TIME ZONE 'UTC',
      (i.received_at + interval '24 hours') AT TIME ZONE 'UTC','optout_confirm:' || i.provider_message_id
    FROM opted o JOIN wa_inbound i ON i.phone=o.phone
    WHERE NOT $4::boolean AND i.provider_message_id=$2 AND i.kind='text'
      AND i.received_at > now()-interval '24 hours'
      AND NOT EXISTS(SELECT 1 FROM wa_opt_outs WHERE phone='+' || o.phone)
    ON CONFLICT DO NOTHING RETURNING id`,
    [phone, inboundId, copy[language], specialist],
  );
  return queued.rows.length === 1;
}

// Consume the single handoff before network I/O. A recovered 'sending' row
// must not replay an ambiguous timeout or a send interrupted by a restart.
export async function dispatchOptOutConfirmation(
  db: DB,
  id: number,
  phone: string,
  send: (text: string) => Promise<string>,
) {
  if (await isSpecialistPhone(db, "+" + phone))
    return { skipped: "specialist" } as const;
  const {
    rows: [claim],
  } = await db.query(
    `UPDATE wa_messages q SET attempts=1
    FROM wa_inbound i WHERE q.id=$1 AND q.message_type='optout_confirm' AND q.status='sending'
      AND q.attempts=0 AND q.max_attempts=1 AND q.customer_phone=$2
      AND q.deadline > now() AT TIME ZONE 'UTC'
      AND i.provider_message_id=substring(q.dedupe_key from length('optout_confirm:')+1)
      AND q.dedupe_key='optout_confirm:' || i.provider_message_id AND i.phone=q.customer_phone
      AND i.kind='text' AND i.received_at>now()-interval '24 hours' AND i.received_at<=now()
      AND EXISTS(SELECT 1 FROM wa_opt_outs WHERE phone=q.customer_phone)
      AND q.message_text IN ($3,$4) RETURNING q.message_text`,
    [id, phone, copy.ru, copy.kk],
  );
  if (!claim) return { skipped: "optout_confirmation_unavailable" } as const;
  return { providerId: await send(claim.message_text) } as const;
}
