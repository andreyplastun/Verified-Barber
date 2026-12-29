import { isCloudPause } from './wa-cloud';
import { dispatchScoreReply, skipScore, type LowAlert } from './wa-score-replies';
import type { Pool } from 'pg';
import type { AssistBotMessage } from './assistbot-payload';
import { normalizePhone } from './phone-normalization';

export const AUTO_REPLY_RU = 'Здравствуйте! Это Rateus, сервис отзывов и рейтингов мастеров. Здесь мы не отвечаем на сообщения. Вы можете выбрать мастера по отзывам клиентов и нажать «Записаться онлайн» в его профиле. Так вы сразу попадёте в его расписание. Если кнопки нет, вы можете записаться через онлайн-запись салона.\n\nЛента специалистов: https://www.rateus.kz/';
export const AUTO_REPLY_KZ = 'Сәлеметсіз бе! Бұл Rateus — шеберлердің пікірлері мен рейтингін жинайтын сервис. Бұл чатта хабарламаларға жауап бермейміз. Сіз клиенттердің пікірлері бойынша шеберді таңдап, оның профилінде «Записаться онлайн» батырмасын баса аласыз. Сонда шебердің жұмыс кестесін бірден көресіз. Батырма болмаса, салонның онлайн жазылу жүйесі арқылы жазыла аласыз.\n\nМамандар тізімі: https://www.rateus.kz/';
const replies = { ru: AUTO_REPLY_RU, kz: AUTO_REPLY_KZ };
type Lang = keyof typeof replies;
type Incoming = Pick<AssistBotMessage, 'phone' | 'text' | 'direction' | 'personalText'>;
export const kazakh = /[әғқңөұүһі]|(?:^|[^\p{L}])(?:сәлем|сәлеметсіз|жазыңызшы|жазып|рахмет)(?!\p{L})/iu;
const acknowledgement = /^(?:спасибо|спс|благодарю|рахмет|рақмет|окей|okay|ок|ok|да|нет|иә|жоқ|хорошо|понятно|поняла?|жақсы)$/iu;

export function decideAutoReply(message: Incoming, enabled: boolean, specialist: boolean,
  lastSent: number | null, now: number): 'disabled' | 'ignored' | 'specialist' | 'thanks' | 'cooldown' | Lang {
  if (!enabled) return 'disabled';
  const text = message.text.trim();
  if (message.direction !== 'incoming' || !message.personalText || !message.phone || !text || /RU-/i.test(text)) return 'ignored';
  if (specialist) return 'specialist';
  const words = text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const shortReply = words.replace(/(?:^|\s)(?:большое|огромное|вам|көп|үлкен|сізге)(?=\s|$)/giu, ' ').trim();
  if (!words || (shortReply && shortReply.split(/\s+/).every(word => acknowledgement.test(word)))) return 'thanks';
  if (/^(?:да |нет )?(?:я )?(?:не )?(?:был[аи]?|был на приеме|визит состоялся|клиент был|клиент приходил|услуга оказана|подтверждаю|перенесено|визит перенесен)$/iu.test(words.replace(/ё/g, 'е')) ||
      /^(?:\d{1,4}[./-]){1,2}\d{1,4}(?:\s+\d{1,2}:\d{2})?$/.test(text)) return 'ignored';
  if (lastSent !== null && now - lastSent <= 7 * 86400000) return 'cooldown';
  return kazakh.test(text) ? 'kz' : 'ru';
}

export function logAutoReply(phone: string, outcome: string) {
  console.log(`[WA_AUTOREPLY] ***${phone.replace(/\D/g, '').slice(-4)} ${outcome}`);
}

// Compare both fields, including inactive profiles. Narrow the lookup by suffix only.
export async function isSpecialistPhone(db: Pick<Pool, 'query'>, phone: string) {
  const { rows } = await db.query(`SELECT phone, whatsapp FROM specialists
    WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = $1
       OR right(regexp_replace(whatsapp, '[^0-9]', '', 'g'), 10) = $1`, [phone.slice(-10)]);
  const canonical = (value: string | null) => {
    const normalized = normalizePhone(value);
    return normalized?.length === 11 ? '+7' + normalized.slice(1) : normalized;
  };
  return rows.some(row => [row.phone, row.whatsapp].some(value => canonical(value) === canonical(phone)));
}

// Reserve and enqueue in one statement: no queue row on conflict or SQL failure.
// Zero IDs denote a service message with no appointment or specialist.
export async function enqueueAutoReply(db: Pick<Pool, 'query'>, phone: string, lang: Lang) {
  const result = await db.query(`WITH reserved AS (
    INSERT INTO wa_autoreply_log(phone, last_sent_at, lang) VALUES ($1, now(), $2)
    ON CONFLICT (phone) DO UPDATE SET last_sent_at = now(), lang = excluded.lang
    WHERE wa_autoreply_log.last_sent_at < now() - interval '7 days'
    RETURNING phone, last_sent_at
  ) INSERT INTO wa_messages (booking_id, specialist_id, customer_phone, customer_name, specialist_name,
      review_link, message_type, message_text, max_attempts, created_at, deadline)
    SELECT 0, 0, substring(phone from 2), '', '', '', 'autoreply', $3, 1,
      last_sent_at AT TIME ZONE 'UTC', now() + interval '24 hours' FROM reserved RETURNING id`,
    [phone, lang, replies[lang]]);
  return result.rows.length === 1;
}

type Actions = {
  score?: (phone: string, lang: Lang, enabled: boolean) => Promise<boolean>;
  isSpecialist: (phone: string) => Promise<boolean>;
  enqueue: (phone: string, lang: Lang) => Promise<boolean>;
};
export async function handleAutoReply(message: Incoming, enabled: boolean, actions: Actions) {
  let phone = '';
  try {
    phone = normalizePhone(message.phone) ?? '';
    if (phone.length === 11) phone = '+7' + phone.slice(1);
    // Evaluate before the generic thanks/date filter: 3/10 and emoji are valid scores.
    if (actions.score && phone && message.direction === 'incoming' && message.personalText &&
        message.text.trim() && !/RU-/i.test(message.text)) {
      if (await actions.score(phone, kazakh.test(message.text) ? 'kz' : 'ru', enabled)) return;
    }
    const decision = decideAutoReply(message, enabled, false, null, Date.now());
    if (decision !== 'ru' && decision !== 'kz') return logAutoReply(phone, `skipped ${decision}`);
    if (!phone) return logAutoReply(phone, 'skipped invalid_phone');
    if (await actions.isSpecialist(phone)) return logAutoReply(phone, 'skipped specialist');
    const queued = await actions.enqueue(phone, decision);
    logAutoReply(phone, queued ? 'queued' : 'skipped cooldown');
  } catch {
    logAutoReply(phone, 'skipped database');
  }
}

// Consume this exact reservation before handoff. A recovered 'sending' row must
// not retry an ambiguous provider timeout. Cooldown starts at dispatch, not enqueue.
export async function dispatchAutoReply(db: Pick<Pool, 'query'>, id: number, digits: string,
  enabled: boolean, send: (text: string) => Promise<string | null>,
  score?: {requestId:number; notify:(alert:LowAlert)=>Promise<boolean>}) {
  const phone = '+' + digits;
  if (score) {
    if (enabled && await isSpecialistPhone(db, phone)) {
      await skipScore(db, score.requestId, null);
      return { skipped:'specialist' } as const;
    }
    return dispatchScoreReply(db,id,digits,score.requestId,enabled,send,score.notify);
  }
  if (!enabled) return { skipped: 'disabled' } as const;
  if (await isSpecialistPhone(db, phone)) return { skipped: 'specialist' } as const;
  const { rows } = await db.query(`UPDATE wa_autoreply_log l SET last_sent_at = clock_timestamp()
    FROM wa_messages m WHERE m.id = $1 AND m.status = 'sending' AND m.message_type = 'autoreply'
    AND l.phone = $2 AND l.phone = '+' || m.customer_phone AND l.lang IN ('ru','kz')
    AND l.last_sent_at = (m.created_at AT TIME ZONE 'UTC')
    AND NOT EXISTS (SELECT 1 FROM wa_opt_outs WHERE phone IN (l.phone, m.customer_phone))
    RETURNING l.lang,l.last_sent_at::text AS reservation`, [id, phone]);
  if (!rows.length) return { skipped: 'cooldown_or_opt_out' } as const;
  let providerId;
  try { providerId = await send(replies[rows[0].lang as Lang]); }
  catch (error) {
    if (isCloudPause(error)) await db.query(`UPDATE wa_autoreply_log l SET last_sent_at=m.created_at AT TIME ZONE 'UTC'
      FROM wa_messages m WHERE m.id=$1 AND l.phone=$2 AND l.last_sent_at=$3::timestamptz`,[id,phone,rows[0].reservation]);
    throw error;
  }
  logAutoReply(phone, 'sent');
  return { providerId } as const;
}
