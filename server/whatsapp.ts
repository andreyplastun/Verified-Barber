import { recordCloudOptOut, dispatchOptOutConfirmation } from './wa-opt-out-confirmation';
import { isOptOutMessage } from "./wa-opt-out";
export { isOptOutMessage } from "./wa-opt-out";
import { claimDueCloudReply, replyWindowOpen, usesOutboundSlot } from './wa-cloud-reply-policy';
import { cloud, waProvider, CloudError, releaseCloudClaim, skipUnsupported, isCloudPause } from './wa-cloud';
import { isKazakhName, isNonDeclinable, toDative } from './wa-language';
export { toDative } from './wa-language';
import { ensureSpecialistLimits, withinSpecialistLimit, growthOrder, fairDeadline } from "./wa-specialist-limits";
import { scoreRequestId, skipScore } from './wa-score-replies';
import { notifyLowScore } from './admin-score-alert';
import { dispatchAutoReply, logAutoReply } from "./wa-autoreply";
import {dispatchInvite,finishInvite,recoverInterruptedInvites} from "./master-access/invites";
import { storage } from "./storage";
import { simplifyAnonymousReviewCopy } from "./review-message-copy";
import { manualPresenceDispatchAllowed } from "./manual-presence-policy";
import { markManualPresenceMessageSent } from "./manual-presence-store";
import { db, pool } from "./db";
import { withDbSource } from "./db-egress";
import { wakeQueue, queueGeneration, waitForQueue } from "./queue-wake";
import { unseenWaCandidate } from "./wa-candidate-query";
import { boundedQueueSleep, queueWakeBoundarySql } from "./queue-sleep";
import { eq, and, asc, gte, sql } from "drizzle-orm";
import { isValidKzPhone, normalizePhone } from "./client-identity";
import {
  evaluateDispatchBudget,
  dispatchTierSql,
  expiredManualConfirmationSweepSql,
  findFirstEligibleCandidate,
  getChannelRateLimitWaitMs,
  getEffectiveHardLimit,
  type FirstVisitStatus,
} from "./wa-dispatch-policy";
import {
  canDispatchSpecialistReminder,
  SPECIALIST_REMINDER_DAILY_LIMIT,
  CLAIM_REMINDER_DAILY_LIMIT,
  isDispatchableSpecialistReminderText,
  type SpecialistReminderType,
} from "./specialist-reminder-policy";
import type { PoolClient } from "pg";
import { getVisitConfirmationSendAt } from "./visit-confirmation-policy";
import { confirmVisitFromSpecialistChat } from "./visit-confirmations";
import { hashPhoneToLockId } from "./wa-phone-lock";
import { appConfig, waMessages, magicLinks, bookings, specialistReminders, specialists } from "@shared/schema";
import {
  assertReviewDispatchAllowed,
  dispatchWithReviewPolicy,
  expiredReviewRequestsSweepSql,
  isReviewRequestPaused,
  reviewRequestCandidateSql,
  ReviewRequestsPausedError,
  type WaSendMessageType,
} from "./review-request-pause-policy";

const IS_PRODUCTION = process.env.REPL_SLUG === 'rateus' || process.env.RAILWAY_ENVIRONMENT === 'production' || process.env.NODE_ENV === 'production';

async function acquirePhoneLock(phone: string): Promise<PoolClient | null> {
  const lockKey = hashPhoneToLockId(phone);
  const client = await pool.connect();
  try {
    const result = await client.query("SELECT pg_try_advisory_lock($1) AS acquired", [lockKey]);
    if (!result.rows[0]?.acquired) {
      client.release();
      return null;
    }
    return client;
  } catch {
    client.release();
    return null;
  }
}

async function releasePhoneLock(phone: string, client: PoolClient): Promise<void> {
  const lockKey = hashPhoneToLockId(phone);
  try {
    await client.query("SELECT pg_advisory_unlock($1)", [lockKey]);
  } catch {
    // Closing/releasing the dedicated session also releases its advisory lock.
  } finally {
    client.release();
  }
}

async function phoneCooldownCheck(phone: string, excludeMsgId?: number): Promise<{ inCooldown: boolean; lastSentAt?: Date; reason?: string }> {
  const cleanPhone = phone.replace(/\D/g, "");
  const result = await db.execute(sql`
    SELECT id, booking_id, message_type, sent_at FROM wa_messages 
    WHERE customer_phone = ${cleanPhone} 
    AND status = 'sent' 
    AND sent_at > NOW() - INTERVAL '20 hours'
    ${excludeMsgId ? sql`AND id != ${excludeMsgId}` : sql``}
    ORDER BY sent_at DESC LIMIT 1
  `);
  if (result.rows.length > 0) {
    const prev = result.rows[0] as any;
    return { inCooldown: true, lastSentAt: new Date(prev.sent_at), reason: `phone_cooldown_20h (prev msg=${prev.id} booking=${prev.booking_id} sent=${prev.sent_at})` };
  }
  return { inCooldown: false };
}

function validateReviewLink(link: string, context: string): void {
  if (!link.startsWith('https://')) {
    const stack = new Error().stack || '';
    console.error(`[INVALID_LINK_DETECTED] context=${context} link="${link}" stack=${stack}`);
    throw new Error(`[FAIL_FAST] Relative review link forbidden: "${link}" in ${context}`);
  }
}

function validateMessageText(text: string, context: string): void {
  if (/:\s*\/r\//.test(text) && !text.includes('https://')) {
    const stack = new Error().stack || '';
    console.error(`[INVALID_MESSAGE_TEXT] context=${context} text="${text.substring(0, 120)}" stack=${stack}`);
    throw new Error(`[FAIL_FAST] Message contains relative /r/ link in ${context}`);
  }
}

const ALMATY_UTC_OFFSET = 5;

function getAlmatyHour(): number {
  const now = new Date();
  return (now.getUTCHours() + ALMATY_UTC_OFFSET) % 24;
}

function getAlmatyMinute(): number {
  return new Date().getUTCMinutes();
}

function isVisitToday(appointmentTime: Date | string | null): boolean {
  if (!appointmentTime) return false;
  const appt = new Date(appointmentTime);
  const nowAlmaty = new Date(Date.now() + ALMATY_UTC_OFFSET * 60 * 60 * 1000);
  const apptAlmaty = new Date(appt.getTime() + ALMATY_UTC_OFFSET * 60 * 60 * 1000);
  return nowAlmaty.getUTCFullYear() === apptAlmaty.getUTCFullYear() &&
         nowAlmaty.getUTCMonth() === apptAlmaty.getUTCMonth() &&
         nowAlmaty.getUTCDate() === apptAlmaty.getUTCDate();
}

const WINDOW_START_HOUR = 10;
const WINDOW_START_MINUTE = 0;
const PRIMARY_END_HOUR = 21;
const PRIMARY_END_MINUTE = 45;
const PRIORITY_NEW_CLIENT_END_HOUR = 21;
const PRIORITY_NEW_CLIENT_END_MINUTE = 45;
const FOLLOWUP_END_HOUR = 20;
const FOLLOWUP_END_MINUTE = 0;
const SEND_WINDOW_MINUTES = (PRIMARY_END_HOUR * 60 + PRIMARY_END_MINUTE) - (WINDOW_START_HOUR * 60 + WINDOW_START_MINUTE);
// Primary messages are throttled to one per ~12-15min (getMinIntervalMs) and capped
// per day (WA_DAILY_LIMIT). A short deadline made most messages expire in the queue
// before their rate-limit slot ("expired_primary"), so the daily cap was never reached.
// Give primary a full send-window buffer to wait for its slot; quiet hours (21:45) is
// the real end-of-day cutoff.
const PRIMARY_DEADLINE_MINUTES = SEND_WINDOW_MINUTES;

function isBeforeWindowStart(): boolean {
  const h = getAlmatyHour();
  const m = getAlmatyMinute();
  return h < WINDOW_START_HOUR || (h === WINDOW_START_HOUR && m < WINDOW_START_MINUTE);
}

function isPrimaryPastQuiet(): boolean {
  const h = getAlmatyHour();
  const m = getAlmatyMinute();
  return h > PRIMARY_END_HOUR || (h === PRIMARY_END_HOUR && m >= PRIMARY_END_MINUTE);
}

function isPriorityNewClientPastQuiet(): boolean {
  const h = getAlmatyHour();
  const m = getAlmatyMinute();
  return h > PRIORITY_NEW_CLIENT_END_HOUR ||
    (h === PRIORITY_NEW_CLIENT_END_HOUR && m >= PRIORITY_NEW_CLIENT_END_MINUTE);
}

function getAlmatyCutoff(now: Date, hour: number, minute: number): Date {
  const almaty = new Date(now.getTime() + ALMATY_UTC_OFFSET * 3600000);
  return new Date(Date.UTC(
    almaty.getUTCFullYear(),
    almaty.getUTCMonth(),
    almaty.getUTCDate(),
    hour - ALMATY_UTC_OFFSET,
    minute,
    0,
    0,
  ));
}

export const NEW_CLIENT_PRIORITY = 100;

export function isPriorityNewClientMessage(
  msg: Pick<typeof waMessages.$inferSelect, "messageType" | "priority">,
): boolean {
  return msg.messageType === "primary" && msg.priority >= NEW_CLIENT_PRIORITY;
}

function isFollowupPastQuiet(): boolean {
  const h = getAlmatyHour();
  const m = getAlmatyMinute();
  return h >= FOLLOWUP_END_HOUR && m >= FOLLOWUP_END_MINUTE;
}

const PRIMARY_TEMPLATES = [
  "{clientName}, спасибо за визит к вашему барберу {specialistNameDative}.\nОставьте, пожалуйста, отзыв — можно анонимно:\n{reviewLink}",
  "{clientName}, благодарим за визит к вашему барберу {specialistNameDative}.\nБудем признательны за отзыв. Можно анонимно:\n{reviewLink}",
  "{clientName}, как прошёл визит к вашему барберу {specialistNameDative}?\nОставьте, пожалуйста, отзыв:\n{reviewLink}\nМожно анонимно.",
  "{clientName}, спасибо, что выбрали барбера {specialistNameGenitive}.\nПоделитесь, пожалуйста, впечатлением по ссылке:\n{reviewLink}\nМожно анонимно.",
  "{clientName}, визит к вашему барберу {specialistNameDative} завершён.\nОцените, пожалуйста, специалиста — можно анонимно:\n{reviewLink}",
];

const REMINDER_TEMPLATES = [
  "{clientName}, отзыв о визите к барберу {specialistNameDative} ещё не оставлен. Можно анонимно:\n{reviewLink}",
  "{clientName}, напоминаем об отзыве для барбера {specialistNameGenitive}.\nЭто займёт всего несколько секунд, можно анонимно:\n{reviewLink}",
  "{clientName}, если удобно — оставьте, пожалуйста, отзыв о визите к барберу {specialistNameDative}. Можно анонимно:\n{reviewLink}",
  "{clientName}, оценка визита к барберу {specialistNameDative} ещё не завершена. Завершить, можно анонимно, или пропустить: {reviewLink}",
  "{clientName}, последняя возможность оценить визит к барберу {specialistNameDative}. Можно анонимно:\n{reviewLink}",
];

const PRIMARY_TEMPLATES_KZ = [
  "{clientName}, сіздің барберіңіз {specialistNameDative} қабылдауына келгеніңіз үшін рақмет.\nПікір қалдырыңыз — анонимді түрде де болады, маман кім бағалағанын білмейді:\n{reviewLink}",
  "{clientName}, сіздің барберіңіз {specialistNameDative} қабылдауына келгеніңіз үшін алғыс білдіреміз.\nПікір үшін ризамыз. Анонимді түрде де болады — атыңыз көрсетілмейді:\n{reviewLink}",
  "{clientName}, сіздің барберіңіз {specialistNameDative} қабылдауына визит қалай өтті?\nПікір қалдырыңыз:\n{reviewLink}\nАнонимді түрде де болады — маман кім бағалағанын білмейді.",
  "{clientName}, барбер {specialistNameGenitive} таңдағаныңыз үшін рақмет.\nСілтеме арқылы әсеріңізбен бөлісіңіз:\n{reviewLink}\nАнонимді түрде болады, атыңызды маманға көрсетпейміз.",
  "{clientName}, сіздің барберіңіз {specialistNameDative} қабылдауына визит аяқталды.\nМаманды бағалаңыз — анонимді түрде де болады, маман кім бағалағанын білмейді:\n{reviewLink}",
];

const REMINDER_TEMPLATES_KZ = [
  "{clientName}, барбер {specialistNameDative} қабылдауына қатысты пікір әлі қалдырылмаған. Анонимді түрде де болады:\n{reviewLink}",
  "{clientName}, барбер {specialistNameGenitive} үшін пікір туралы еске саламыз.\nБұл небәрі бірнеше секунд алады, анонимді түрде де болады:\n{reviewLink}",
  "{clientName}, егер ыңғайлы болса — барбер {specialistNameDative} қабылдауына қатысты пікір қалдырыңыз. Маман кім бағалағанын білмейді:\n{reviewLink}",
  "{clientName}, барбер {specialistNameDative} қабылдауына бағалау әлі аяқталмаған. Аяқтау, анонимді түрде де болады, немесе өткізіп жіберу: {reviewLink}",
  "{clientName}, барбер {specialistNameDative} қабылдауын бағалаудың соңғы мүмкіндігі. Анонимді түрде де болады:\n{reviewLink}",
];

const REMINDER_OPENED_TEMPLATES = [
  "{clientName}, вы уже заходили по ссылке — можно быстро завершить оценку визита к барберу {specialistNameDative}: {reviewLink}",
  "{clientName}, осталось совсем немного — завершите отзыв о визите к вашему барберу {specialistNameDative}: {reviewLink}",
  "{clientName}, вы начали оценку визита к барберу {specialistNameDative}. Завершить можно за пару секунд: {reviewLink}",
  "{clientName}, мы заметили, что вы заглянули — оставьте, пожалуйста, отзыв о визите к барберу {specialistNameDative}: {reviewLink}",
  "{clientName}, отзыв о визите к вашему барберу {specialistNameDative} почти готов, осталось только оценить: {reviewLink}",
];

function getTemplates(type: "primary" | "reminder" | "reminder_opened", kz: boolean = false): string[] {
  if (type === "primary") return kz ? PRIMARY_TEMPLATES_KZ : PRIMARY_TEMPLATES;
  if (type === "reminder_opened") return REMINDER_OPENED_TEMPLATES;
  if (type === "reminder") return kz ? REMINDER_TEMPLATES_KZ : REMINDER_TEMPLATES;
  return REMINDER_TEMPLATES;
}

function genitiveWord(n: string): string {
  if (!n) return n;
  if (/[a-zA-Z]/.test(n)) return n;
  if (isNonDeclinable(n)) return n;
  if (n.endsWith("ия")) return n.slice(0, -2) + "ии";
  if (n.endsWith("ья")) return n.slice(0, -2) + "ьи";
  if (n.endsWith("а")) return n.slice(0, -1) + "ы";
  if (n.endsWith("я")) return n.slice(0, -1) + "и";
  if (n.endsWith("ий")) return n.slice(0, -2) + "ия";
  if (n.endsWith("й")) return n.slice(0, -1) + "я";
  if (n.endsWith("ь")) return n.slice(0, -1) + "я";
  if (n.endsWith("ім")) return n.slice(0, -2) + "ім";
  const lastChar = n[n.length - 1];
  if ("бвгджзклмнпрстфхцчшщ".includes(lastChar.toLowerCase())) {
    return n + "а";
  }
  return n;
}

function toGenitive(name: string): string {
  const n = name.trim();
  if (!n) return n;
  return n.split(/\s+/).map(genitiveWord).join(" ");
}

function renderTemplate(template: string, vars: { clientName: string; specialistName: string; reviewLink: string }): string {
  return template
    .replace(/\{clientName\}/g, vars.clientName)
    .replace(/\{specialistNameDative\}/g, toDative(vars.specialistName))
    .replace(/\{specialistNameGenitive\}/g, toGenitive(vars.specialistName))
    .replace(/\{specialistName\}/g, vars.specialistName)
    .replace(/\{reviewLink\}/g, vars.reviewLink);
}

function pickTemplateIndex(type: "primary" | "reminder" | "reminder_opened", lastIndex: number | null): number {
  const templates = getTemplates(type);
  const count = templates.length;
  let idx: number;
  do {
    idx = Math.floor(Math.random() * count);
  } while (idx === lastIndex && count > 1);
  return idx;
}

export async function getWaSettings(): Promise<{
  enabled: boolean;
  warmupStartDate: string;
  dailyLimit: number;
  priorityDailyLimit: number;
  hardDailyLimit: number;
  followupEnabled: boolean;
}> {
  const rows = await db.select({ key: appConfig.key, value: appConfig.value }).from(appConfig)
    .where(sql`${appConfig.key} LIKE 'WA_%'`);
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  const dailyLimit = Math.max(0, parseInt(map["WA_DAILY_LIMIT"] || "20", 10) || 0);
  const priorityDailyLimit = Math.max(0, parseInt(map["WA_PRIORITY_DAILY_LIMIT"] || "10", 10) || 0);
  const configuredHardLimit = parseInt(map["WA_HARD_DAILY_LIMIT"] || "", 10);
  return {
    enabled: map["WA_SENDING_ENABLED"] === "true",
    warmupStartDate: map["WA_WARMUP_START_DATE"] || "",
    dailyLimit,
    priorityDailyLimit,
    hardDailyLimit: Number.isFinite(configuredHardLimit) && configuredHardLimit >= 0
      ? configuredHardLimit
      : dailyLimit + priorityDailyLimit,
    // Follow-ups (reminder messages) default ON; admin can disable from dashboard.
    followupEnabled: map["WA_FOLLOWUP_ENABLED"] !== "false",
  };
}

export async function setWaSetting(key: string, value: string): Promise<void> {
  await db.insert(appConfig).values({ key, value })
    .onConflictDoUpdate({ target: appConfig.key, set: { value } });
  wakeQueue();
}

async function getWaDailyUsage(): Promise<{
  totalSent: number;
  prioritySent: number;
  ordinarySent: number;
}> {
  const result = await db.execute(sql`
    SELECT
      COUNT(*)::int AS total_sent,
      COUNT(*) FILTER (WHERE is_priority)::int AS priority_sent
    FROM (
      SELECT (
        message_type = 'primary' AND priority >= ${NEW_CLIENT_PRIORITY}
      ) AS is_priority
      FROM wa_messages
      WHERE status = 'sent' AND ${usesOutboundSlot(sql`message_type`)}
        AND sent_at >= (now() AT TIME ZONE 'Asia/Almaty')::date AT TIME ZONE 'Asia/Almaty'
      UNION ALL
      SELECT false AS is_priority
      FROM specialist_reminders
      WHERE status = 'sent'
        AND sent_at >= (now() AT TIME ZONE 'Asia/Almaty')::date AT TIME ZONE 'Asia/Almaty'
    ) sent_messages
  `);
  const totalSent = Number((result.rows[0] as any)?.total_sent || 0);
  const prioritySent = Number((result.rows[0] as any)?.priority_sent || 0);
  return {
    totalSent,
    prioritySent,
    ordinarySent: Math.max(0, totalSent - prioritySent),
  };
}

function getWarmupDailyLimit(warmupStartDate: string, configLimit: number): number {
  if (!warmupStartDate) return configLimit;
  const start = new Date(warmupStartDate);
  start.setHours(0, 0, 0, 0);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const daysSinceStart = Math.floor((now.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;

  if (daysSinceStart < 1) return 0;
  if (daysSinceStart === 1) return Math.min(2, configLimit);
  if (daysSinceStart === 2) return Math.min(3, configLimit);
  if (daysSinceStart === 3) return Math.min(5, configLimit);
  if (daysSinceStart === 4) return Math.min(8, configLimit);
  if (daysSinceStart === 5) return Math.min(12, configLimit);
  if (daysSinceStart <= 14) return Math.min(15, configLimit);
  return configLimit;
}

function randomMinutes(minMin: number, maxMin: number): number {
  return (minMin + Math.random() * (maxMin - minMin)) * 60 * 1000;
}

function getMinIntervalMs(): number {
  return (12 + Math.random() * 3) * 60000;
}

function getPriorityNewClientMinIntervalMs(): number {
  return (4 + Math.random() * 2) * 60000;
}

async function getLastSentAt(): Promise<number> {
  const result = await db.execute(sql`
    SELECT MAX(sent_at) AS last_sent
    FROM (
      SELECT sent_at FROM wa_messages
      WHERE status = 'sent' AND ${usesOutboundSlot(sql`message_type`)}
        AND sent_at >= (now() AT TIME ZONE 'Asia/Almaty')::date AT TIME ZONE 'Asia/Almaty'
      UNION ALL
      SELECT sent_at FROM specialist_reminders
      WHERE status = 'sent'
        AND sent_at >= (now() AT TIME ZONE 'Asia/Almaty')::date AT TIME ZONE 'Asia/Almaty'
    ) channel_sends
  `);
  const lastSent = (result.rows[0] as any)?.last_sent;
  if (!lastSent) return 0;
  return new Date(lastSent).getTime();
}

// Reserve against the same hard cap as the dispatcher. OTP is user-requested and
// immediate, but an ambiguous provider timeout must not free a slot for a double send.
async function reserveAuthChannelSlot(statement: ReturnType<typeof sql>) {
  const settings=await getWaSettings();
  const hard=getEffectiveHardLimit(settings.hardDailyLimit,getWarmupDailyLimit(settings.warmupStartDate,settings.dailyLimit),settings.priorityDailyLimit);
  return db.transaction(async tx=>{
    await tx.execute(sql`SELECT pg_advisory_xact_lock(602173145)`);
    const counts=await tx.execute(sql`WITH day AS (SELECT date_trunc('day',now() AT TIME ZONE 'Asia/Almaty') AT TIME ZONE 'Asia/Almaty' AS start)
      SELECT (SELECT count(*) FROM wa_messages,day WHERE ${usesOutboundSlot(sql`message_type`)} AND ((status='sent' AND sent_at>=day.start) OR (status='sending' AND sending_started_at>=day.start)))+
      (SELECT count(*) FROM specialist_reminders,day WHERE (status='sent' AND sent_at>=day.start) OR (status='sending' AND sending_started_at>=day.start)) AS used`);
    if(!settings.enabled || Number(counts.rows[0].used)>=hard)return {rows:[]};
    return tx.execute(statement);
  });
}
export async function reserveOtpSlot(id:string,phone:string){
  if(await storage.isWaOptedOut(phone)||await storage.isWaOptedOut(phone.slice(1)))return false;
  // Login codes are requested by the person themself and are not part of the
  // daily review-message cap (otherwise review traffic locks masters out of login).
  // Per-phone/IP request limits in master-access still apply; the kill switch too.
  if(!(await getWaSettings()).enabled)return false;
  const r=await db.execute(sql`UPDATE rateus_private.master_codes SET charged=true WHERE id=${id} AND NOT charged AND state='sending' RETURNING id`);
  return !!r.rows.length;
}

export async function getAssistBotToken(): Promise<string | null> {
  if (process.env.ASSISTBOT_TOKEN) return process.env.ASSISTBOT_TOKEN;
  try {
    const rows = await db.select().from(appConfig);
    for (const row of rows) {
      if (row.key === "ASSISTBOT_TOKEN" && row.value) {
        process.env.ASSISTBOT_TOKEN = row.value;
        return row.value;
      }
    }
  } catch (e) {}
  return null;
}

async function sendViaAssistBot(
  phone: string,
  text: string,
  bookingId: number,
  messageType: WaSendMessageType,
  source: string = "unknown",
  idempotencyTimestamp: number = Date.now(),
): Promise<string | null> {
  assertReviewDispatchAllowed(messageType);
  if (waProvider() !== 'assistbot') throw new Error('AssistBot отключён');
  if (!IS_PRODUCTION || (source === "claim_invite" && process.env.NODE_ENV !== "production")) {
    console.log(`[WA_ENV_GUARD] BLOCKED send in non-production env. source=${source} phone=***${phone.slice(-4)} booking=${bookingId}`);
    throw new Error(`[ENV_GUARD] WA sending blocked in non-production environment`);
  }

  const allRLinks = text.match(/(?:^|\s|:)\s*(\/r\/\S+)/g) || [];
  const hasAbsoluteRLink = /https:\/\/\S*\/r\//.test(text);
  if (allRLinks.length > 0 && !hasAbsoluteRLink) {
    const stack = new Error().stack || '';
    console.error(`[CRITICAL_BYPASS] source=${source} booking=${bookingId} matches=${JSON.stringify(allRLinks)} text="${text}" stack=${stack}`);
    throw new Error(`[BLOCKED] Relative /r/ link detected at final sender. source=${source} booking=${bookingId}`);
  }
  const bareSlashR = text.match(/(?<!\S)\/r\/\S+/g);
  if (bareSlashR) {
    const stack = new Error().stack || '';
    console.error(`[CRITICAL_BYPASS_BARE] source=${source} booking=${bookingId} bare=${JSON.stringify(bareSlashR)} text="${text}" stack=${stack}`);
    throw new Error(`[BLOCKED] Bare /r/ link at final sender. source=${source} booking=${bookingId}`);
  }

  const token = await getAssistBotToken();
  if (!token) {
    throw new Error("AssistBot not configured (ASSISTBOT_TOKEN missing)");
  }

  const cleanPhone = phone.replace(/\D/g, "");
  // Keep country code as-is for KZ (+7) and UZ (+998); only prepend +7 for bare local KZ numbers.
  const phoneFormatted = messageType === "autoreply" || cleanPhone.startsWith("998")
    ? `+${cleanPhone}`
    : cleanPhone.startsWith("7")
    ? `+${cleanPhone}`
    : `+7${cleanPhone}`;

  const messageUniqueId = source === "claim_invite"
    ? `rateus-claim-invite-${bookingId}` // Not a booking ID for delivery callbacks.
    : `rateus_${source}_${bookingId}_${idempotencyTimestamp}`;
  const payload = {
    destination_params: [
      {
        id: messageUniqueId,
        phone: phoneFormatted,
      },
    ],
    text: text,
    salon: "",
    type: "sms",
    // AssistBot rejects every send without this field (HTTP 400), including claim invites.
    delivery_callback_url: "https://www.rateus.kz/api/webhooks/assistbot-delivery",
  };

  const containsVisitConfirmationToken = messageType === "autoreply" || source.includes("visit_confirmation") || source === "claim_invite";
  if (containsVisitConfirmationToken) {
    console.log(`[WA_SEND] source=${source} bookingId=${bookingId} content=[redacted]`);
  } else {
    console.log(`[WA_SEND] source=${source} phone=***${phoneFormatted.slice(-4)} bookingId=${bookingId} text="${text}"`);
    console.log(`[WA_LINK] source=${source} booking=${bookingId} link=${text.match(/https?:\/\/[^\s]+/)?.[0] || 'NO_LINK_FOUND'}`);
  }

  const response = await dispatchWithReviewPolicy(messageType, () => fetch("https://lk.assistbot.ru/api/web/index.php/sms/", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  }));

  const respBody = await response.text();

  if (!response.ok) {
    if(source === "claim_invite")throw new Error(`AssistBot HTTP ${response.status}`);
    if (containsVisitConfirmationToken) {
      console.error(`[WA_SEND] AssistBot error: bookingId=${bookingId} status=${response.status} body=[redacted]`);
      throw new Error(`AssistBot visit confirmation error ${response.status}`);
    }
    console.error(`[WA_SEND] AssistBot error: status=${response.status} body=${respBody.substring(0, 500)}`);
    throw new Error(`AssistBot API error ${response.status}: ${respBody.substring(0, 300)}`);
  }

  let assistbotMessageId: string | null = null;
  let respJson: any = null;
  try {
    respJson = JSON.parse(respBody);
    assistbotMessageId = respJson?.message_id || respJson?.id || respJson?.data?.id || null;
  } catch {}

  // Even with HTTP 200, AssistBot may return an error envelope. Surface it.
  if(source === "claim_invite" && (!respJson || typeof respJson!=="object" || Array.isArray(respJson) || !(assistbotMessageId || respJson.success===true || /^(ok|sent|accepted|success|queued)$/i.test(String(respJson.status)))))throw new Error("provider_response_unconfirmed");
  if(source === "verified_approval" && !respJson) throw new Error("provider_response_unconfirmed");
  const explicitError =
    respJson?.error ||
    respJson?.errors ||
    (respJson?.success === false ? (respJson?.message || "success=false") : null) ||
    (respJson?.status && /^(error|fail|reject)/i.test(String(respJson.status)) ? respJson.status : null);

  console.log(
    containsVisitConfirmationToken
      ? `[WA_SEND] Response: bookingId=${bookingId} http=${response.status} body=[redacted]`
      : `[WA_SEND] Response: phone=***${phoneFormatted.slice(-4)} bookingId=${bookingId} http=${response.status} body=${respBody.substring(0, 400)}`,
  );

  if (explicitError) {
    if (containsVisitConfirmationToken) {
      console.error(`[WA_SEND] AssistBot returned error envelope: bookingId=${bookingId} error=[redacted]`);
      throw new Error("AssistBot visit confirmation returned an error");
    }
    console.error(`[WA_SEND] AssistBot returned 200 but with error envelope: ${JSON.stringify(explicitError)}`);
    throw new Error(`AssistBot returned error: ${typeof explicitError === "string" ? explicitError : JSON.stringify(explicitError).substring(0, 200)}`);
  }

  console.log(
    containsVisitConfirmationToken
      ? `[WA_SEND] Success: bookingId=${bookingId} assistbot_id=${assistbotMessageId}`
      : `[WA_SEND] Success: phone=***${phoneFormatted.slice(-4)} bookingId=${bookingId} assistbot_id=${assistbotMessageId}`,
  );

  return assistbotMessageId;
}

export async function sendDirectWaMessage(phone: string, text: string, bookingId: number, messageType: WaSendMessageType): Promise<{ success: boolean; assistbotMessageId?: string | null; error?: string }> {
  try {
    if (waProvider() !== 'assistbot') {
      await pool.query(`INSERT INTO wa_messages(booking_id,specialist_id,customer_phone,customer_name,specialist_name,review_link,
        message_type,status,template_index,message_text,scheduled_at,skip_reason)
        SELECT id,specialist_id,$2,'','','',$3,'skipped',0,'',now(),'no_cloud_template' FROM bookings WHERE id=$1`,
        [bookingId,phone.replace(/\D/g,''),messageType]);
      return {success:false,error:'no_cloud_template'};
    }
    const assistbotMessageId = await sendViaAssistBot(phone, text, bookingId, messageType, "direct_api");
    return { success: true, assistbotMessageId };
  } catch (err: any) {
    console.error(`[WA_DIRECT] Failed to send to phone=***${phone.slice(-4)} booking=${bookingId}: ${err.message}`);
    return { success: false, error: err.message };
  }
}
export async function testAssistBotConnection(): Promise<{ success: boolean; status?: number; body?: string; error?: string; tokenLength?: number }> {
  if (waProvider() !== 'assistbot') return {success:false,error:'AssistBot отключён'};
  const token = await getAssistBotToken();
  if (!token) {
    return { success: false, error: "ASSISTBOT_TOKEN not configured" };
  }
  try {
    const testPayload = {
      destination_params: [{ id: "rateus_test_connection", phone: "+77000000000" }],
      text: "test_connection",
      salon: "",
      type: "sms",
      delivery_callback_url: "https://www.rateus.kz/api/webhooks/assistbot-delivery",
    };
    console.log(`[WA_TEST] Testing AssistBot connection, token_len=${token.length}`);
    const response = await fetch("https://lk.assistbot.ru/api/web/index.php/sms/", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(testPayload),
    });
    const body = await response.text();
    console.log(`[WA_TEST] Response: status=${response.status} body=${body.substring(0, 500)}`);
    return { success: response.ok || response.status === 200, status: response.status, body: body.substring(0, 300), tokenLength: token.length };
  } catch (e: any) {
    return { success: false, error: e.message, tokenLength: token.length };
  }
}

export async function handleIncomingMessage(
  phone: string,
  text: string,
  options: { allowSpecialistVisitConfirmation?: boolean; cloudInboundId?: string | null } = {},
): Promise<{
  optedOut: boolean;
  specialistVisitDecision: "confirmed" | "ignored";
}> {
  if (options.allowSpecialistVisitConfirmation) {
    const specialistVisit = await confirmVisitFromSpecialistChat(phone, text);
    if (specialistVisit.decision === "confirmed") {
      console.log(
        `[SPECIALIST_CHAT_CONFIRMATION] decision=confirmed booking=${specialistVisit.bookingId} reason=${specialistVisit.reason}`,
      );
      return { optedOut: false, specialistVisitDecision: "confirmed" };
    }
  }
  if (isOptOutMessage(text)) {
    const cleanPhone = phone.replace(/\D/g, "");
    if (options.cloudInboundId && waProvider() === 'cloud' && process.env.WA_AUTOREPLY_ENABLED === 'true') {
      try {
        if (await recordCloudOptOut(pool, cleanPhone, text, options.cloudInboundId)) wakeQueue();
      } catch {
        // A confirmation failure must never prevent the opt-out itself.
        await storage.addWaOptOut(cleanPhone);
        console.error('[WA_OPT_OUT] Не удалось подготовить подтверждение отписки');
      }
    } else {
      await storage.addWaOptOut(cleanPhone);
    }
    console.log(`[WA_OPT_OUT] Incoming phone opted out`);
    return { optedOut: true, specialistVisitDecision: "ignored" };
  }
  return { optedOut: false, specialistVisitDecision: "ignored" };
}

async function getClientStrategy(phone: string, specialistId: number, currentBookingId: number): Promise<"primary_only" | "primary_plus_followup"> {
  const booking = await storage.getBooking(currentBookingId);
  if (booking?.bookingSource === "altegio") {
    const firstVisitStatus = await storage.getAltegioFirstVisitStatus(currentBookingId);
    // Follow-ups add channel volume. For Altegio, only a confirmed first visit
    // may create one; incomplete history fails closed instead of guessing from
    // a phone number that can be reused or shared.
    return firstVisitStatus === "confirmed_new" ? "primary_plus_followup" : "primary_only";
  }
  const cleanPhone = phone.replace(/\D/g, "");
  const result = await db.execute(sql`
    SELECT COUNT(*) as cnt FROM wa_messages
    WHERE customer_phone = ${cleanPhone}
    AND specialist_id = ${specialistId}
    AND message_type = 'primary'
    AND status = 'sent'
    AND booking_id != ${currentBookingId}
  `);
  const prevSentCount = Number((result.rows[0] as any)?.cnt || 0);
  if (prevSentCount > 0) {
    return "primary_only";
  }
  return "primary_plus_followup";
}

export async function prepareReviewMessage(params: {
  bookingId: number;
  specialistId: number;
  customerPhone: string;
  customerName: string;
  specialistName: string;
  reviewLink: string;
  messageType: "primary" | "reminder";
  delayMs?: number;
  immediate?: boolean;
  isSpecialistAction?: boolean;
}) {
  validateReviewLink(params.reviewLink, `enqueue_${params.messageType}_booking=${params.bookingId}`);

  const dedupeKey = `${params.messageType}_${params.bookingId}`;
  const normalizedPhone = normalizePhone(params.customerPhone);
  if (!isValidKzPhone(normalizedPhone)) {
    console.log(`[WA_QUEUE] Skipping ${params.messageType} for booking=${params.bookingId}: invalid phone`);
    return;
  }
  const cleanPhone = normalizedPhone!.replace(/\D/g, "");

  const isOptedOut = await storage.isWaOptedOut(cleanPhone);
  if (isOptedOut) {
    console.log(`[WA_QUEUE] Skipping ${params.messageType} for booking=${params.bookingId}: phone opted out`);
    return;
  }

  let booking = params.messageType === "primary"
    ? await storage.getBooking(params.bookingId)
    : undefined;
  let priority = 0;
  const supersedeIds: number[] = [];

  if (params.messageType === "primary") {
    if (!booking) {
      console.log(`[WA_QUEUE] Skipping primary for booking=${params.bookingId}: booking not found`);
      return;
    }
    if (!isVisitToday(booking.appointmentTime)) {
      console.log(`[WA_QUEUE] Skipping primary for booking=${params.bookingId}: visit not today (appt=${booking.appointmentTime})`);
      return;
    }
    if (booking.bookingSource === "altegio") {
      const firstVisitStatus = await storage.getAltegioFirstVisitStatus(booking.id);
      const isFirst = firstVisitStatus === "confirmed_new";
      if (booking.isNewClient !== isFirst || booking.firstVisitStatus !== firstVisitStatus) {
        const updated = await storage.updateBooking(booking.id, {
          isNewClient: isFirst,
          firstVisitStatus,
        } as any);
        if (updated) booking = updated;
        console.log(`[WA_NEW_CLIENT_RECONCILE] booking=${booking.id} altegioClientId=${booking.altegioClientId || "none"} firstVisitStatus=${firstVisitStatus}`);
      }
      if (isFirst) priority = NEW_CLIENT_PRIORITY;
    }
  }

  if (params.messageType === "primary" && !params.isSpecialistAction && !isReviewRequestPaused(params.messageType)) {
    const existingQueued = await db.execute(sql`
      SELECT wm.id, wm.booking_id, wm.priority, b.appointment_time
      FROM wa_messages wm
      JOIN bookings b ON b.id = wm.booking_id
      WHERE wm.customer_phone = ${cleanPhone} 
      AND wm.message_type = 'primary'
      AND wm.status = 'queued'
      ORDER BY b.appointment_time DESC
    `);

    if (existingQueued.rows.length > 0) {
      const newApptTime = booking?.appointmentTime ? new Date(booking.appointmentTime) : new Date(0);

      for (const existing of existingQueued.rows as any[]) {
        const existingApptTime = existing.appointment_time ? new Date(existing.appointment_time) : new Date(0);
        const existingPriority = Number(existing.priority || 0);
        const shouldReplace = priority > existingPriority ||
          (priority === existingPriority && newApptTime >= existingApptTime);
        if (shouldReplace) {
          supersedeIds.push(Number(existing.id));
          console.log(`[WA_PHONE_CENTRIC] Superseded msg=${existing.id} booking=${existing.booking_id} priority=${existingPriority} in favor of booking=${params.bookingId} priority=${priority} phone=***${cleanPhone.slice(-4)}`);
        } else {
          console.log(`[WA_PHONE_CENTRIC] Skipping enqueue for booking=${params.bookingId}: existing msg=${existing.id} booking=${existing.booking_id} has priority=${existingPriority} phone=***${cleanPhone.slice(-4)}`);
          return;
        }
      }
    }
  }

  const kz = isKazakhName(params.customerName);
  const reviewLinkWithLang = kz && !params.reviewLink.includes('lang=') 
    ? params.reviewLink + (params.reviewLink.includes('?') ? '&' : '?') + 'lang=kz'
    : params.reviewLink;
  const lastIndex = await storage.getLastSentTemplateIndex(params.messageType);
  const templateIndex = pickTemplateIndex(params.messageType, lastIndex);
  const templates = getTemplates(params.messageType, kz);
  const messageText = renderTemplate(templates[templateIndex], {
    clientName: params.customerName,
    specialistName: params.specialistName,
    reviewLink: reviewLinkWithLang,
  });
  if (kz) console.log(`[WA_KZ] booking=${params.bookingId} → Kazakh template`);

  validateMessageText(messageText, `enqueue_${params.messageType}_booking=${params.bookingId}`);

  const now = new Date();
  let scheduledAt: Date;
  let deadline: Date | null = null;

  if (params.messageType === "primary") {
    if (priority >= NEW_CLIENT_PRIORITY) {
      const cutoff = getAlmatyCutoff(
        now,
        PRIORITY_NEW_CLIENT_END_HOUR,
        PRIORITY_NEW_CLIENT_END_MINUTE,
      );
      if (now >= cutoff) {
        console.log(`[WA_QUEUE] Skipping priority new-client primary for booking=${params.bookingId}: after same-day cutoff`);
        return;
      }
      const delayMinutes = 1 + Math.random() * 2;
      scheduledAt = new Date(Math.min(
        now.getTime() + delayMinutes * 60000,
        cutoff.getTime() - 5000,
      ));
      deadline = cutoff;
      console.log(`[WA_QUEUE] Priority new-client primary: booking=${params.bookingId} priority=${priority} scheduledAt=${scheduledAt.toISOString()} deadline=${deadline.toISOString()} (delay=${Math.round(delayMinutes)}min)`);
    } else {
      const delayMinutes = 10 + Math.random() * 10;
      scheduledAt = new Date(now.getTime() + delayMinutes * 60000);
      const quietCutoff = getAlmatyCutoff(now, PRIMARY_END_HOUR, PRIMARY_END_MINUTE);
      deadline = new Date(Math.min(
        now.getTime() + PRIMARY_DEADLINE_MINUTES * 60000,
        quietCutoff.getTime(),
      ));
      console.log(`[WA_QUEUE] Primary: booking=${params.bookingId} scheduledAt=${scheduledAt.toISOString()} deadline=${deadline.toISOString()} (delay=${Math.round(delayMinutes)}min)`);
    }
  } else {
    const delayMs = params.delayMs || randomMinutes(20 * 60, 24 * 60);
    scheduledAt = new Date(now.getTime() + delayMs);
    deadline = new Date(scheduledAt.getTime() + 2 * 60 * 60000);
    console.log(`[WA_QUEUE] Followup: booking=${params.bookingId} scheduledAt=${scheduledAt.toISOString()} deadline=${deadline.toISOString()}`);
  }

  return { supersedeIds, message: {
      bookingId: params.bookingId,
      specialistId: params.specialistId,
      customerPhone: cleanPhone,
      customerName: params.customerName,
      specialistName: params.specialistName,
      reviewLink: params.reviewLink,
      messageType: params.messageType,
      templateIndex,
      messageText,
      scheduledAt,
      deadline,
      dedupeKey,
      priority,
    } };
}

export async function enqueueReviewMessage(params: Parameters<typeof prepareReviewMessage>[0]): Promise<void> {
  const prepared = await prepareReviewMessage(params);
  if (!prepared) return;
  try {
    await db.transaction(async tx => {
      const inserted = await tx.insert(waMessages).values(prepared.message).onConflictDoNothing().returning({id:waMessages.id});
      if (inserted.length) for (const id of prepared.supersedeIds) {
        await tx.update(waMessages).set({status:"skipped",skipReason:"superseded_by_newer_visit"})
          .where(and(eq(waMessages.id,id),eq(waMessages.status,"queued")));
      }
    });
    wakeQueue();
  } catch (err: any) {
    if (err.code === '23505' && err.constraint?.includes('dedupe')) {
      console.log(`[WA_QUEUE] Dedupe: ${params.messageType} for booking=${params.bookingId} already exists`);
      return;
    }
    throw err;
  }

  console.log(`[WA_QUEUE] Enqueued ${params.messageType} for booking=${params.bookingId}`);
}

async function createFollowup(msg: typeof waMessages.$inferSelect, opts?: { baseDateMs?: number }): Promise<void> {
  const waSettings = await getWaSettings();
  if (!waSettings.followupEnabled) {
    console.log(`[WA_FOLLOWUP] Skip followup for booking=${msg.bookingId}: follow-ups disabled (WA_FOLLOWUP_ENABLED=false)`);
    return;
  }

  const booking = await storage.getBooking(msg.bookingId);
  if (booking?.hasReview) {
    console.log(`[WA_FOLLOWUP] Skip followup for booking=${msg.bookingId}: review already submitted`);
    return;
  }

  const superseded = await db.update(waMessages)
    .set({ status: "skipped", skipReason: "superseded_followup_same_phone" } as any)
    .where(and(
      sql`${waMessages.customerPhone} = ${msg.customerPhone}`,
      sql`${waMessages.messageType} = 'reminder'`,
      sql`${waMessages.status} IN ('queued', 'sending')`,
      sql`${waMessages.bookingId} != ${msg.bookingId}`
    ))
    .returning({ id: waMessages.id, bookingId: waMessages.bookingId });
  if (superseded.length > 0) {
    console.log(`[WA_PHONE_CENTRIC] Superseded ${superseded.length} old reminders for phone=***${msg.customerPhone.slice(-4)}: ${superseded.map(s => `msg=${s.id}/booking=${s.bookingId}`).join(', ')}`);
  }

  const magicLink = await storage.getMagicLinkByBookingId(msg.bookingId);
  const isOpened = !!magicLink?.openedAt;

  let delayMs: number;
  let priority: number;
  let templateType: "reminder" | "reminder_opened";

  if (isOpened) {
    delayMs = randomMinutes(2 * 60, 4 * 60);
    priority = 10;
    templateType = "reminder_opened";
    console.log(`[WA_FOLLOWUP] booking=${msg.bookingId} segment=OPENED_NOT_CONVERTED priority=HIGH delay=2-4h`);
  } else {
    delayMs = randomMinutes(20 * 60, 24 * 60);
    priority = 0;
    templateType = "reminder";
    console.log(`[WA_FOLLOWUP] booking=${msg.bookingId} segment=NOT_OPENED priority=NORMAL delay=20-24h`);
  }

  const baseDate = opts?.baseDateMs ?? Date.now();
  let scheduledAt = new Date(baseDate + delayMs);
  if (scheduledAt.getTime() < Date.now()) {
    scheduledAt = new Date(Date.now() + randomMinutes(1, 5));
    console.log(`[WA_FOLLOWUP] booking=${msg.bookingId} scheduledAt was in the past, adjusted to near-immediate: ${scheduledAt.toISOString()}`);
  }
  const deadlineAt = new Date(scheduledAt.getTime() + 2 * 60 * 60000);
  const dedupeKey = `reminder_${msg.bookingId}`;

  const reviewLink = msg.reviewLink;
  validateReviewLink(reviewLink, `createFollowup_booking=${msg.bookingId}`);

  const kzFollowup = isKazakhName(msg.customerName);
  const followupLink = kzFollowup && !reviewLink.includes('lang=')
    ? reviewLink + (reviewLink.includes('?') ? '&' : '?') + 'lang=kz'
    : reviewLink;
  const lastIndex = await storage.getLastSentTemplateIndex("reminder");
  const templateIndex = pickTemplateIndex(templateType, lastIndex);
  const templates = getTemplates(templateType, kzFollowup);
  const messageText = renderTemplate(templates[templateIndex], {
    clientName: msg.customerName,
    specialistName: msg.specialistName,
    reviewLink: followupLink,
  });

  validateMessageText(messageText, `createFollowup_booking=${msg.bookingId}`);

  try {
    await db.insert(waMessages).values({
      bookingId: msg.bookingId,
      specialistId: msg.specialistId,
      customerPhone: msg.customerPhone,
      customerName: msg.customerName,
      specialistName: msg.specialistName,
      reviewLink: reviewLink,
      messageType: "reminder",
      templateIndex,
      messageText,
      scheduledAt,
      deadline: deadlineAt,
      dedupeKey,
      priority,
    } as any).onConflictDoNothing();
    wakeQueue();
    console.log(`[WA_FOLLOWUP] Created followup for booking=${msg.bookingId} phone=***${msg.customerPhone.slice(-4)} scheduledAt=${scheduledAt.toISOString()} deadline=${deadlineAt.toISOString()} priority=${priority} dedupe=${dedupeKey}`);
  } catch (err: any) {
    if (err.code === '23505') {
      console.log(`[WA_FOLLOWUP] Dedupe: followup for booking=${msg.bookingId} already exists`);
      return;
    }
    console.error(`[WA_FOLLOWUP] Error creating followup for booking=${msg.bookingId}: ${err.message}`);
  }
}

export async function upgradeFollowupOnLinkOpen(bookingId: number, openedAt: Date): Promise<void> {
  // Opening a link during the pause must not extend a queued review's lifetime.
  if (isReviewRequestPaused("reminder")) return;
  const [existingFollowup] = await db.select().from(waMessages)
    .where(and(
      eq(waMessages.bookingId, bookingId),
      sql`${waMessages.messageType} = 'reminder'`,
      sql`${waMessages.status} = 'queued'`
    ));

  if (!existingFollowup) return;
  if (existingFollowup.deadline && new Date(existingFollowup.deadline).getTime() <= Date.now()) return;

  const delayMs = randomMinutes(2 * 60, 4 * 60);
  const newScheduledAt = new Date(openedAt.getTime() + delayMs);
  const newDeadline = new Date(newScheduledAt.getTime() + 2 * 60 * 60000);

  const lastIndex = await storage.getLastSentTemplateIndex("reminder");
  const templateIndex = pickTemplateIndex("reminder_opened", lastIndex);
  const templates = getTemplates("reminder_opened");
  const messageText = renderTemplate(templates[templateIndex], {
    clientName: existingFollowup.customerName,
    specialistName: existingFollowup.specialistName,
    reviewLink: existingFollowup.reviewLink,
  });

  await db.update(waMessages)
    .set({
      scheduledAt: newScheduledAt,
      deadline: newDeadline,
      priority: 10,
      templateIndex,
      messageText,
    } as any)
    .where(eq(waMessages.id, existingFollowup.id));
  wakeQueue();

  console.log(`[FOLLOWUP_UPGRADED] booking=${bookingId} msg=${existingFollowup.id} upgraded to OPENED segment, newScheduledAt=${newScheduledAt.toISOString()} deadline=${newDeadline.toISOString()} priority=10`);
}

async function checkPrimaryBeforeFollowup(msg: Pick<typeof waMessages.$inferSelect, "bookingId">): Promise<"ok" | "wait" | "orphan"> {
  const [primary] = await db.select().from(waMessages)
    .where(and(
      eq(waMessages.bookingId, msg.bookingId),
      sql`${waMessages.messageType} = 'primary'`
    ))
    .limit(1);

  if (!primary) {
    return "orphan";
  }

  if (primary.status === "sent") {
    return "ok";
  }

  if (primary.status === "failed" || primary.status === "skipped") {
    return "orphan";
  }

  return "wait";
}

const REVIEW_BASE_URL = 'https://www.rateus.kz';

async function refreshLinkIfExpired(msg: typeof waMessages.$inferSelect): Promise<typeof waMessages.$inferSelect> {
  if (!msg.reviewLink) return msg;

  let link: any;
  const tokenMatch = msg.reviewLink.match(/\/r\/([^\/\s]+)$/);
  const shortMatch = msg.reviewLink.match(/\/review\/([^\/]+)\/(\d+)$/);

  if (tokenMatch) {
    link = await storage.getMagicLinkByToken(tokenMatch[1]);
  } else if (shortMatch) {
    link = await storage.getMagicLinkByShortCodeAndSlug(parseInt(shortMatch[2], 10), shortMatch[1]);
  } else {
    return msg;
  }

  if (!link) {
    console.log(`[WA_LINK_REFRESH] msg=${msg.id} booking=${msg.bookingId}: link token not found, keeping as-is`);
    return msg;
  }

  const now = new Date();
  if (new Date(link.expiresAt) > now) {
    return msg;
  }

  console.log(`[WA_LINK_REFRESH] msg=${msg.id} booking=${msg.bookingId}: link expired at ${link.expiresAt}, creating new one`);

  const newLink = await storage.createMagicLink(
    link.userId,
    link.bookingId,
    link.specialistId,
    link.isFollowup || false,
    link.customerPhone
  );

  let newReviewLink: string;
  if (newLink.shortCode) {
    const spec = await storage.getSpecialist(newLink.specialistId);
    if (spec?.slug) {
      newReviewLink = `${REVIEW_BASE_URL}/review/${spec.slug}/${newLink.shortCode}`;
    } else {
      newReviewLink = `${REVIEW_BASE_URL}/r/${newLink.token}`;
    }
  } else {
    newReviewLink = `${REVIEW_BASE_URL}/r/${newLink.token}`;
  }
  const newMessageText = msg.messageText.replace(msg.reviewLink, newReviewLink);

  validateReviewLink(newReviewLink, `refreshLinkIfExpired_booking=${msg.bookingId}`);
  validateMessageText(newMessageText, `refreshLinkIfExpired_booking=${msg.bookingId}`);

  await db.update(waMessages)
    .set({ reviewLink: newReviewLink, messageText: newMessageText } as any)
    .where(eq(waMessages.id, msg.id));

  console.log(`[WA_LINK_REFRESH] msg=${msg.id} booking=${msg.bookingId}: link refreshed, expires=${newLink.expiresAt}`);

  return { ...msg, reviewLink: newReviewLink, messageText: newMessageText };
}

async function doSend(msg: typeof waMessages.$inferSelect, source: string = "queue"): Promise<boolean> {
  // Defense in depth for any row already claimed before dispatch. Do not fail,
  // consume retries, refresh links or mark delivered while paused.
  if (isReviewRequestPaused(msg.messageType)) return false;
  if (msg.deadline && new Date(msg.deadline).getTime() <= Date.now()) {
    if (waProvider() === 'cloud' && msg.messageType === 'autoreply') {
      const scoreId = scoreRequestId(msg.dedupeKey);
      if (scoreId) await skipScore(pool, scoreId, 'not_in_window');
    }
    await storage.markWaMessageSkipped(msg.id, "expired_at_send");
    return false;
  }
  const useCloud = waProvider() === 'cloud';
  if (useCloud && !['primary','visit_confirmation','autoreply','optout_confirm'].includes(msg.messageType)) {
    await storage.markWaMessageSkipped(msg.id, 'no_cloud_template');
    return false;
  }
  let acceptedId:string|null=null;
  const logPhone = "***" + msg.customerPhone.slice(-4);
  const phoneLockClient = await acquirePhoneLock(msg.customerPhone);
  if (!phoneLockClient) {
    console.log(`[WA_LOCK] Could not acquire lock for phone=${logPhone} msg=${msg.id} booking=${msg.bookingId} — will retry next cycle`);
    await db.update(waMessages)
      .set({ status: "queued", sendingStartedAt: null } as any)
      .where(eq(waMessages.id, msg.id));
    return false;
  }

  try {
    if (msg.messageType === 'optout_confirm') {
      if (!useCloud || process.env.WA_AUTOREPLY_ENABLED !== 'true') {
        await storage.markWaMessageSkipped(msg.id, 'disabled');
        return false;
      }
      const result = await dispatchOptOutConfirmation(phoneLockClient, msg.id, msg.customerPhone,
        async text => (await cloud.send(msg.customerPhone, {type:'autoreply', text})).id);
      if (result.skipped) {
        await storage.markWaMessageSkipped(msg.id, result.skipped);
        return false;
      }
      acceptedId = result.providerId;
      await storage.markWaMessageSent(msg.id, acceptedId);
      return true;
    }
    // A solicited chat reply must not be blocked by its own outbound invitation.
    const scoreId = msg.messageType === 'autoreply' ? scoreRequestId(msg.dedupeKey) : null;
    // The 20h cold-contact delay is not a reply debounce. Replies still use
    // the seven-day reservation or the per-visit claim in dispatchAutoReply.
    const cooldown = useCloud && msg.messageType === 'autoreply'
      ? null : await phoneCooldownCheck(msg.customerPhone, scoreId ?? msg.id);
    if (cooldown?.inCooldown && cooldown.lastSentAt) {
      let bypassCooldown = false;
      if (msg.messageType === "reminder" && (msg as any).priority >= 10) {
        const magicLink = await storage.getMagicLinkByBookingId(msg.bookingId);
        if (magicLink?.openedAt) {
          const [primaryMsg] = await db.select().from(waMessages)
            .where(and(
              eq(waMessages.bookingId, msg.bookingId),
              sql`${waMessages.messageType} = 'primary'`,
              sql`${waMessages.status} = 'sent'`
            ));
          if (primaryMsg?.sentAt) {
            const hoursSincePrimary = (Date.now() - new Date(primaryMsg.sentAt).getTime()) / (1000 * 60 * 60);
            if (hoursSincePrimary >= 2) {
              bypassCooldown = true;
              console.log(`[COOLDOWN_BYPASS] msg=${msg.id} booking=${msg.bookingId} type=reminder opened=true hoursSincePrimary=${hoursSincePrimary.toFixed(1)} — bypassing 20h cooldown`);
            }
          }
        }
      }
      if (!bypassCooldown) {
        const msgDeadline = (msg as any).deadline ? new Date((msg as any).deadline) : null;
        const deferTo = new Date(cooldown.lastSentAt.getTime() + 20 * 60 * 60 * 1000);
        if (msgDeadline && deferTo > msgDeadline) {
          await storage.markWaMessageSkipped(msg.id, "cooldown_past_deadline");
          console.log(`[WA_COOLDOWN] SKIP msg=${msg.id} booking=${msg.bookingId}: cooldown ends ${deferTo.toISOString()} past deadline ${msgDeadline.toISOString()}`);
          return false;
        }
        await db.update(waMessages)
          .set({ scheduledAt: deferTo, status: "queued", sendingStartedAt: null } as any)
          .where(eq(waMessages.id, msg.id));
        console.log(`[WA_COOLDOWN] Deferred msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} phone=${logPhone} reason=${cooldown.reason} defer_to=${deferTo.toISOString()}`);
        return false;
      }
    }

    if (useCloud && msg.messageType !== "autoreply" && (await phoneLockClient.query(`SELECT 1 FROM wa_opt_outs WHERE phone IN ($1,'+' || $1) LIMIT 1`,[msg.customerPhone])).rowCount) {
      await storage.markWaMessageSkipped(msg.id,'opt_out');
      return false;
    }
    if (msg.messageType === "autoreply") {
      if (useCloud && !(await phoneLockClient.query(`SELECT 1 FROM wa_inbound WHERE phone=$1 AND kind='text'
        AND received_at > now()-interval '24 hours' AND received_at<=now() LIMIT 1`,[msg.customerPhone])).rowCount) {
        if (scoreId) await skipScore(phoneLockClient, scoreId, 'not_in_window');
        await storage.markWaMessageSkipped(msg.id,'not_in_window');
        return false;
      }
      const result = await dispatchAutoReply(phoneLockClient, msg.id, msg.customerPhone,
        process.env.WA_AUTOREPLY_ENABLED === "true" && process.env.NODE_ENV === "production" &&
        replyWindowOpen(!isBeforeWindowStart() && !isPrimaryPastQuiet()),
        text => useCloud ? cloud.send(msg.customerPhone,{type:'autoreply',text}).then(r=>acceptedId=r.id)
          : sendViaAssistBot(msg.customerPhone, text, msg.id, "autoreply", "autoreply", msg.createdAt!.getTime()),
        scoreId ? { requestId: scoreId, notify: notifyLowScore } : undefined);
      if (result.skipped) {
        logAutoReply(msg.customerPhone, `skipped ${result.skipped}`);
        await storage.markWaMessageSkipped(msg.id, result.skipped);
        return false;
      }
      await storage.markWaMessageSent(msg.id, result.providerId);
      return true;
    }
    const presenceBooking = await storage.getBooking(msg.bookingId);
    if (presenceBooking?.manualPresenceVersion && (
      msg.messageType !== "visit_confirmation" ||
      !manualPresenceDispatchAllowed({
        status: presenceBooking.visitConfirmationStatus || "",
        bookingToken: presenceBooking.visitConfirmationToken || "",
        messageToken: msg.reviewLink.split("/").pop() || "",
        dueAt: new Date(presenceBooking.appointmentTime).getTime() + (presenceBooking.durationMinutes || 0) * 60_000,
        deadline: msg.deadline ? new Date(msg.deadline).getTime() : 0,
        expiresAt: presenceBooking.visitConfirmationExpiresAt ? new Date(presenceBooking.visitConfirmationExpiresAt).getTime() : 0,
      }, Date.now())
    )) {
      await storage.markWaMessageSkipped(msg.id, "manual_presence_gate_at_send");
      return false;
    }
    msg = await refreshLinkIfExpired(msg);
    if (msg.deadline && new Date(msg.deadline).getTime() <= Date.now()) {
      await storage.markWaMessageSkipped(msg.id, "expired_at_send");
      return false;
    }
    const assistbotMessageId = useCloud ? await dispatchWithReviewPolicy(msg.messageType, async () => {
      if(msg.messageType !== 'primary' && msg.messageType !== 'visit_confirmation') throw new CloudError(100);
      const result = await cloud.send(msg.customerPhone, {
        type:msg.messageType, customerName:msg.customerName,specialistName:msg.specialistName,reviewLink:msg.reviewLink,
        appointment:msg.dedupeKey?.startsWith('whatsapp_enquiry_confirmation_')?null:presenceBooking?.appointmentTime,
      });
      acceptedId=result.id;
      return result.id;
    }) : await sendViaAssistBot(
      msg.customerPhone,
      simplifyAnonymousReviewCopy(msg.messageText),
      msg.bookingId,
      msg.messageType,
      `${source}_${msg.messageType}`,
      msg.createdAt ? new Date(msg.createdAt).getTime() : 946684800000 + msg.id,
    );
    if (msg.messageType === "visit_confirmation" && presenceBooking?.manualPresenceVersion === 1) {
      await markManualPresenceMessageSent(
        msg.id, msg.bookingId, msg.reviewLink.split("/").pop() || "", assistbotMessageId,
      );
    } else {
      await storage.markWaMessageSent(msg.id, assistbotMessageId);
    }
    if (msg.messageType === "visit_confirmation" && !presenceBooking?.manualPresenceVersion) {
      await db.update(bookings)
        .set({ visitConfirmationSentAt: new Date() } as any)
        .where(and(
          eq(bookings.id, msg.bookingId),
          eq(bookings.visitConfirmationStatus, "pending"),
        ));
    }
    console.log(`[WA_SENT] msg=${msg.id} type=${msg.messageType} booking=${msg.bookingId} scheduledAt=${msg.scheduledAt} actualSendTime=${new Date().toISOString()} reason=SENT`);

    if (!useCloud && msg.messageType === "primary") {
      const strategy = await getClientStrategy(msg.customerPhone, msg.specialistId, msg.bookingId);
      if (strategy === "primary_only") {
        console.log(`[WA_STRATEGY] booking=${msg.bookingId} phone=***${msg.customerPhone.slice(-4)} specialist=${msg.specialistId} → primary_only (repeat client), skipping follow-up`);
      } else {
        await createFollowup(msg);
      }
    }
    return true;
  } catch (err: any) {
    if (acceptedId) {
      // Never re-send after an accepted Graph request, even if bookkeeping failed.
      await phoneLockClient.query(`UPDATE wa_messages SET status='sent',sent_at=now(),sending_started_at=NULL,
        assistbot_message_id=$2,last_error='post_send_update_failed' WHERE id=$1 AND status='sending'`,[msg.id,acceptedId]);
      console.error('[WA_CLOUD] Ошибка сохранения после отправки',msg.id);
      return true;
    }
    if (await releaseCloudClaim(phoneLockClient, msg.id, err)) return false;
    if (msg.messageType === 'optout_confirm') {
      await phoneLockClient.query(`UPDATE wa_messages SET status='failed',sending_started_at=NULL,last_error=$2
        WHERE id=$1 AND status='sending'`, [msg.id, err instanceof CloudError ? err.message : 'optout_confirm_error']);
      return false;
    }
    if (err instanceof CloudError && !err.retryable) {
      await storage.markWaMessageFailed(msg.id,err.message);
      return false;
    }
    if (msg.messageType === "autoreply") {
      logAutoReply(msg.customerPhone, "skipped dispatch_error");
      await storage.markWaMessageFailed(msg.id, err instanceof CloudError ? err.message : "autoreply_dispatch_error");
      return false;
    }
    if (err instanceof ReviewRequestsPausedError) return false;
    const newAttempts = (msg.attempts || 0) + 1;
    if (newAttempts >= msg.maxAttempts) {
      await storage.markWaMessageFailed(msg.id, err.message);
      console.error(`[WA_PROCESSOR] Failed permanently msg=${msg.id} type=${msg.messageType} booking=${msg.bookingId} error=${err.message} attempts=${newAttempts}/${msg.maxAttempts}`);
    } else {
      const retryDelayMs = isPriorityNewClientMessage(msg)
        ? randomMinutes(1, 3)
        : randomMinutes(10, 30);
      const nextScheduledAt = new Date(Date.now() + retryDelayMs);
      await storage.markWaMessageFailed(msg.id, err.message, nextScheduledAt);
      console.error(`[WA_PROCESSOR] Failed msg=${msg.id} type=${msg.messageType} booking=${msg.bookingId} error=${err.message} attempt=${newAttempts}/${msg.maxAttempts} retry_at=${nextScheduledAt.toISOString()}`);
    }
    return false;
  } finally {
    await releasePhoneLock(msg.customerPhone, phoneLockClient);
  }
}

export async function sendWaMessageNow(messageId: number): Promise<{ success: boolean; queued?: boolean; error?: string }> {
  const queued = await db.update(waMessages)
    .set({ scheduledAt: new Date(), sendingStartedAt: null } as any)
    .where(and(
      eq(waMessages.id, messageId),
      eq(waMessages.status, "queued"),
      reviewRequestCandidateSql(waMessages.messageType),
    ))
    .returning();

  if (queued.length === 0) {
    const [existing] = await db.select().from(waMessages).where(eq(waMessages.id, messageId));
    if (!existing) return { success: false, error: "Сообщение не найдено" };
    if (isReviewRequestPaused(existing.messageType)) {
      return { success: false, queued: existing.status === "queued", error: "Запросы отзывов временно приостановлены" };
    }
    return { success: false, error: `Статус "${existing.status}" — можно отправить только из очереди` };
  }
  console.log(`[WA_SEND_NOW] msg=${messageId} moved to the front of the safe dispatcher; no direct-send bypass`);
  wakeQueue();
  return { success: true, queued: true };
}

export async function backfillMissingReminders(): Promise<{ created: number; skipped: number; errors: number; details: string[] }> {
  const cutoff = new Date(Date.now() - 48 * 60 * 60000);
  const sentPrimaries = await db.select().from(waMessages)
    .where(and(
      sql`${waMessages.messageType} = 'primary'`,
      sql`${waMessages.status} = 'sent'`,
      sql`${waMessages.sentAt} >= ${cutoff}`
    ));

  let created = 0, skipped = 0, errors = 0;
  const details: string[] = [];

  console.log(`[WA_BACKFILL] Found ${sentPrimaries.length} sent primaries (last 48h) to check`);

  for (const msg of sentPrimaries) {
    const existingReminder = await storage.getWaMessageByBookingAndType(msg.bookingId, "reminder");
    if (existingReminder) {
      skipped++;
      continue;
    }

    const booking = await storage.getBooking(msg.bookingId);
    if (!booking) { skipped++; continue; }
    if (booking.hasReview) { skipped++; continue; }

    const strategy = await getClientStrategy(msg.customerPhone, msg.specialistId, msg.bookingId);
    if (strategy === "primary_only") {
      skipped++;
      console.log(`[WA_BACKFILL] Skip booking=${msg.bookingId} phone=***${msg.customerPhone.slice(-4)}: primary_only (repeat client)`);
      continue;
    }

    try {
      const baseDateMs = msg.sentAt ? new Date(msg.sentAt).getTime() : Date.now();
      await createFollowup(msg, { baseDateMs });
      created++;
      details.push(`booking=${msg.bookingId} phone=***${msg.customerPhone.slice(-4)}`);
    } catch (err: any) {
      errors++;
      console.error(`[WA_BACKFILL] Failed to create followup for booking=${msg.bookingId}: ${err.message}`);
    }
  }

  console.log(`[WA_BACKFILL] Complete: ${created} created, ${skipped} skipped, ${errors} errors`);
  return { created, skipped, errors, details };
}

const EXPIRED_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

async function expireOldMessages(): Promise<number> {
  const cutoff = new Date(Date.now() - EXPIRED_THRESHOLD_MS);
  const result = await db.update(waMessages)
    .set({ status: "skipped", skipReason: "expired_7d" } as any)
    .where(and(
      eq(waMessages.status, "queued"),
      sql`${waMessages.createdAt} < ${cutoff}`
    ))
    .returning({ id: waMessages.id });
  return result.length;
}

async function deduplicateQueueByPhone(): Promise<number> {
  const dupes = await db.execute(sql`
    WITH ranked AS (
      SELECT wm.id, wm.booking_id, wm.customer_phone, wm.message_type,
             wm.priority, b.appointment_time, b.price,
             ROW_NUMBER() OVER (
               PARTITION BY wm.customer_phone, wm.message_type
               ORDER BY wm.priority DESC, b.appointment_time DESC NULLS LAST, b.price DESC NULLS LAST, wm.id DESC
             ) as rn
      FROM wa_messages wm
      JOIN bookings b ON b.id = wm.booking_id
      WHERE wm.status = 'queued'
        AND wm.message_type <> 'visit_confirmation'
        AND ${reviewRequestCandidateSql(sql`wm.message_type`)}
    )
    SELECT id, booking_id, customer_phone, message_type FROM ranked WHERE rn > 1
  `);

  let superseded = 0;
  for (const row of dupes.rows as any[]) {
    await db.update(waMessages)
      .set({ status: "skipped", skipReason: "superseded_phone_dedup" } as any)
      .where(eq(waMessages.id, row.id));
    console.log(`[WA_PHONE_CENTRIC] Pre-batch superseded msg=${row.id} booking=${row.booking_id} type=${row.message_type} phone=***${row.customer_phone.slice(-4)}`);
    superseded++;
  }
  return superseded;
}

async function claimWaMessageForDispatch(
  messageId: number,
  isPriorityNewClient: boolean,
): Promise<typeof waMessages.$inferSelect | null> {
  const priorityGuard = isPriorityNewClient
    ? sql`
        AND EXISTS (
          SELECT 1
          FROM bookings b
          JOIN specialists s ON s.id = b.specialist_id
          JOIN altegio_client_history h
            ON h.specialist_id = b.specialist_id
           AND h.altegio_client_id = b.altegio_client_id
          WHERE b.id = wm.booking_id
            AND b.booking_source = 'altegio'
            AND b.status = 'completed'
            AND b.first_visit_status = 'confirmed_new'
            AND s.altegio_history_status = 'ready'
            AND h.first_altegio_appointment_id = b.altegio_appointment_id
        )
      `
    : sql``;
  const claimed = await reserveAuthChannelSlot(sql`
    UPDATE wa_messages wm
    SET status = 'sending', sending_started_at = NOW()
    WHERE wm.id = ${messageId}
      AND wm.status = 'queued'
      AND ${reviewRequestCandidateSql(sql`wm.message_type`)}
      AND ${usesOutboundSlot(sql`wm.message_type`)}
      AND ${withinSpecialistLimit(sql`wm.message_type`,sql`wm.specialist_id`)}
      AND (wm.deadline IS NULL OR wm.deadline > NOW())
      AND ((wm.message_type = 'autoreply' AND wm.booking_id = 0 AND wm.specialist_id = 0) OR EXISTS (
        SELECT 1
        FROM bookings b
        WHERE b.id = wm.booking_id
          AND b.status <> 'cancelled'
          AND COALESCE(b.has_review, false) = false
          AND (
            b.manual_presence_version IS NULL
            OR wm.message_type = 'visit_confirmation'
          )
           AND (
             wm.message_type <> 'visit_confirmation'
             OR (
               (b.status = 'ready_to_complete' OR b.manual_presence_version = 1)
               AND b.visit_confirmation_status = 'pending'
               AND b.visit_confirmation_expires_at > NOW()
               AND (b.manual_presence_version IS NULL OR (
                 wm.review_link = 'https://www.rateus.kz/visit-confirm/' || b.visit_confirmation_token
                 AND wm.deadline > NOW()
                 AND b.appointment_time + b.duration_minutes * INTERVAL '1 minute' <= NOW()
               ))
             )
           )
      ))
      ${priorityGuard}
    RETURNING wm.id
  `);
  if (claimed.rows.length === 0) return null;
  const [message] = await db.select()
    .from(waMessages)
    .where(eq(waMessages.id, messageId))
    .limit(1);
  return message || null;
}

type SpecialistReminderRow = typeof specialistReminders.$inferSelect;
const SAFEGUARD_PAUSE_MS = 300000;

let workerConsecutiveFailures = 0;
let heartbeatCounter = 0;
const HEARTBEAT_EVERY_N = 60;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function wakeClaimApprovalDispatcher(): void {
  wakeQueue();
}
let observedGeneration = queueGeneration();
async function dispatcherSleep(ms: number): Promise<void> {
  const result=await db.execute(queueWakeBoundarySql());
  const at=(result.rows[0] as any)?.at;
  await waitForQueue(boundedQueueSleep(ms,Date.now(),at?new Date(at).getTime():null), observedGeneration);
  observedGeneration = queueGeneration();
}

// Idle polling re-reads the whole ready queue on every tick. At 5-10s this was
// thousands of queue scans per day and a likely main source of Supabase egress;
// near-future messages are still caught by the nextReady wait below.
function idleSleep(): number {
  return 600000;
}

function tickSleep(): number {
  return 600000;
}

export async function startWaWorkerLoop(): Promise<void> {
  return withDbSource("whatsapp_dispatch", runWaWorkerLoop);
}
async function runWaWorkerLoop(): Promise<void> {
  console.log(`[WA_WORKER] Continuous loop started`);

  // Only one app instance may dispatch queue messages. The lock is bound to
  // this dedicated PostgreSQL session and is automatically released if the
  // instance dies or loses its database connection.
  let dispatcherClient: PoolClient;
  while (true) {
    dispatcherClient = await pool.connect();
    const dispatcherLock = await dispatcherClient.query(
      "SELECT pg_try_advisory_lock($1) AS acquired",
      [0x57414451],
    );
    if (dispatcherLock.rows[0]?.acquired) break;
    dispatcherClient.release();
    console.log("[WA_WORKER] Another instance owns the dispatcher lease; retrying in 30s");
    await sleep(30000);
  }
  console.log("[WA_WORKER] Acquired global dispatcher lease");

  // Never replay a queued Meta-only confirmation through AssistBot after rollback.
  if (waProvider() === 'assistbot') {
    await dispatcherClient.query(`UPDATE wa_messages SET status='skipped',skip_reason='cloud_only'
      WHERE status='queued' AND message_type='optout_confirm'`).catch(() =>
      console.error('[WA_WORKER] Не удалось снять подтверждения Meta с очереди'));
  }
  let maintenanceAt = 0;
  while (true) {
    try {
      try {
        await dispatcherClient.query("SELECT 1");
      } catch (leaseError: any) {
        console.error(`[WA_WORKER] Dispatcher lease session lost: ${leaseError.message}; reacquiring`);
        try { dispatcherClient.release(true); } catch {}
        return startWaWorkerLoop();
      }

      if (waProvider()==='cloud') await skipUnsupported(dispatcherClient);
      if (cloud.blocked()) { await dispatcherSleep(600000); continue; }
      await ensureSpecialistLimits(pool);
      // One scalar result while idle; no message bodies or candidate lists.
      const probe = await db.execute(sql`
        SELECT min(next_at) AS next_at FROM (
          SELECT min(scheduled_at) AS next_at FROM wa_messages
            WHERE status='queued' AND ${reviewRequestCandidateSql(sql`message_type`)}
          UNION ALL SELECT min(scheduled_at) FROM specialist_reminders WHERE status='queued'
          UNION ALL SELECT min(coalesce(sending_started_at,created_at)+interval '10 minutes')
            FROM wa_messages WHERE status='sending'
          UNION ALL SELECT min(coalesce(sending_started_at,created_at)+interval '10 minutes')
            FROM specialist_reminders WHERE status='sending'
        ) q`);
      const next = (probe.rows[0] as any)?.next_at;
      const dueIn = next ? new Date(next).getTime() - Date.now() : 600000;
      if (dueIn > 0 && Date.now() < maintenanceAt) { await dispatcherSleep(Math.min(dueIn, maintenanceAt-Date.now())); continue; }
      maintenanceAt = Date.now() + 600000;
      const settings = await getWaSettings();
      await recoverInterruptedInvites(pool);
      await db.execute(expiredReviewRequestsSweepSql());
      // Even a closed send window or exhausted budget must not leave timed-out links queued.
      const expiredConfirmations = await db.execute(expiredManualConfirmationSweepSql());
      if (expiredConfirmations.rows.length > 0) {
        console.log(`[WA_PROCESSOR] Expired ${expiredConfirmations.rows.length} manual visit confirmations`);
      }
      if (!settings.enabled) {
        await dispatcherSleep(600000);
        continue;
      }

      const effectiveLimit = getWarmupDailyLimit(settings.warmupStartDate, settings.dailyLimit);
      const effectivePriorityLimit = settings.priorityDailyLimit;
      const effectiveHardLimit = getEffectiveHardLimit(
        settings.hardDailyLimit,
        effectiveLimit,
        effectivePriorityLimit,
      );
      if (workerConsecutiveFailures >= 5) {
        const cooldownMs = SAFEGUARD_PAUSE_MS + Math.floor(Math.random() * SAFEGUARD_PAUSE_MS);
        console.log(`[WA_SAFEGUARD] ${workerConsecutiveFailures} consecutive failures, pausing ${Math.round(cooldownMs / 1000)}s`);
        workerConsecutiveFailures = 0;
        await sleep(cooldownMs);
        continue;
      }

      // Check replies before quiet hours, daily limits and outbound pacing.
      // Re-enter the loop after each claim so global switches are read again.
      if (waProvider() === 'cloud') {
        const { rows: [reply] } = await db.execute(claimDueCloudReply());
        if (reply) {
          const [claimed] = await db.select().from(waMessages)
            .where(and(eq(waMessages.id, Number(reply.id)), eq(waMessages.status, 'sending')));
          if (claimed && await doSend(claimed, 'queue')) workerConsecutiveFailures = 0;
          continue;
        }
      }
      if (isBeforeWindowStart()) {
        const nowMs = Date.now();
        const almatyMs = nowMs + ALMATY_UTC_OFFSET * 3600000;
        const almaty = new Date(almatyMs);
        const windowStartMs = Date.UTC(almaty.getUTCFullYear(), almaty.getUTCMonth(), almaty.getUTCDate(), WINDOW_START_HOUR - ALMATY_UTC_OFFSET, WINDOW_START_MINUTE, 0, 0);
        const waitMs = Math.max(windowStartMs - nowMs, 0);
        console.log(`[WA_WORKER] Before window start (10:00 Almaty). Sleeping ${Math.round(waitMs / 60000)}min`);
        await dispatcherSleep(waitMs + 5000);
        continue;
      }

      const stuckResult = await db.update(waMessages)
        .set({ status: "queued", sendingStartedAt: null } as any)
        .where(and(
          eq(waMessages.status, "sending"),
          sql`COALESCE(${waMessages.sendingStartedAt}, ${waMessages.createdAt}) < NOW() - INTERVAL '10 minutes'`,
        ))
        .returning({ id: waMessages.id, bookingId: waMessages.bookingId });
      if (stuckResult.length > 0) {
        console.log(`[WA_PROCESSOR] Recovered ${stuckResult.length} stuck 'sending' messages: ${stuckResult.map(r => `msg=${r.id}/booking=${r.bookingId}`).join(', ')}`);
      }
      const blankLegacyReminderResult = await db.update(specialistReminders)
        .set({
          status: "skipped",
          skipReason: "legacy_inflight_not_requeued",
          sendingStartedAt: null,
        } as any)
        .where(and(
          sql`${specialistReminders.status} IN ('queued', 'sending')`,
          sql`NULLIF(BTRIM(${specialistReminders.messageText}), '') IS NULL`,
        ))
        .returning({ id: specialistReminders.id });
      if (blankLegacyReminderResult.length > 0) {
        console.log(`[WA_PROCESSOR] Terminally skipped ${blankLegacyReminderResult.length} blank legacy specialist reminders`);
      }
      const stuckReminderResult = await db.update(specialistReminders)
        .set({ status: "queued", sendingStartedAt: null } as any)
        .where(and(
          eq(specialistReminders.status, "sending"),
          sql`${specialistReminders.reminderType} <> 'claim_invite'`,
          sql`NULLIF(BTRIM(${specialistReminders.messageText}), '') IS NOT NULL`,
          sql`COALESCE(${specialistReminders.sendingStartedAt}, ${specialistReminders.createdAt}) < NOW() - INTERVAL '10 minutes'`,
        ))
        .returning({ id: specialistReminders.id });
      if (stuckReminderResult.length > 0) {
        console.log(`[WA_PROCESSOR] Recovered ${stuckReminderResult.length} stuck specialist reminders`);
      }

      const expired = await expireOldMessages();
      if (expired > 0) {
        console.log(`[WA_PROCESSOR] Expired ${expired} messages older than 7 days`);
      }

      const deduped = await deduplicateQueueByPhone();
      if (deduped > 0) {
        console.log(`[WA_PROCESSOR] Phone dedup: superseded ${deduped} duplicate messages`);
      }

      const currentNow = new Date();
      const approvalDispatch = await tryDispatchSpecialistReminder({
        ordinaryLimit: effectiveLimit,
        priorityLimit: effectivePriorityLimit,
        hardLimit: effectiveHardLimit,
      }, true);
      if (approvalDispatch === "sent") {
        workerConsecutiveFailures = 0;
        continue;
      }
      let usage = await getWaDailyUsage();
      const hardBudgetOpen = usage.totalSent < effectiveHardLimit;
      const priorityBudgetOpen = hardBudgetOpen && usage.prioritySent < effectivePriorityLimit;
      const ordinaryBudgetOpen = hardBudgetOpen && usage.ordinarySent < effectiveLimit;
      const confirmedPrioritySql = sql`
        ${waMessages.messageType} = 'primary'
        AND ${waMessages.priority} >= ${NEW_CLIENT_PRIORITY}
        AND ${bookings.firstVisitStatus} = 'confirmed_new'
      `;
      const budgetPredicate = priorityBudgetOpen && ordinaryBudgetOpen
        ? sql`TRUE`
        : priorityBudgetOpen
          ? sql`(${confirmedPrioritySql})`
          : ordinaryBudgetOpen
            ? sql`NOT (${confirmedPrioritySql})`
            : sql`FALSE`;
      // Message bodies and delivery payloads are not needed to pick a candidate;
      // the claim below re-reads the full row before sending.
      let candidatesScanned = 0;
      const candidates = (async function* () {
        const seen: number[] = [];
        while (true) {
      const [candidate] = await db.select({
        id: waMessages.id, bookingId: waMessages.bookingId, dedupeKey: waMessages.dedupeKey,
        messageType: waMessages.messageType, priority: waMessages.priority,
        deadline: waMessages.deadline, scheduledAt: waMessages.scheduledAt,
        customerPhone: waMessages.customerPhone,
        reviewLink: waMessages.reviewLink,
        firstVisitStatus: bookings.firstVisitStatus,
        manualPresenceVersion: bookings.manualPresenceVersion,
        bookingSource: bookings.bookingSource,
      })
        .from(waMessages)
        .leftJoin(bookings, eq(bookings.id, waMessages.bookingId))
        .leftJoin(specialists, eq(specialists.id, waMessages.specialistId))
        .where(
          and(
            eq(waMessages.status, "queued"),
            withinSpecialistLimit(waMessages.messageType,waMessages.specialistId),
            unseenWaCandidate(seen),
            usesOutboundSlot(waMessages.messageType),
            reviewRequestCandidateSql(waMessages.messageType),
            sql`${waMessages.scheduledAt} <= ${currentNow}`,
            budgetPredicate,
          )
        )
        .orderBy(
          dispatchTierSql(
            waMessages.messageType, waMessages.priority, bookings.firstVisitStatus,
            bookings.manualPresenceVersion, NEW_CLIENT_PRIORITY, bookings.bookingSource,
          ),
          growthOrder(waMessages.messageType, specialists.trustedReviewsTotal),
          fairDeadline(waMessages.messageType, specialists.trustedReviewsTotal, waMessages.deadline),
          asc(waMessages.id),
        )
        .limit(1);
          if (!candidate) return;
          seen.push(candidate.id);
          candidatesScanned++;
          yield candidate;
        }
      })();

      const msg = await findFirstEligibleCandidate(candidates, async (candidate) => {
        if (isReviewRequestPaused(candidate.messageType)) return false;
        const msgDeadline = candidate.deadline ? new Date(candidate.deadline) : null;
        let firstVisitStatus = candidate.firstVisitStatus as FirstVisitStatus;
        let isPriorityNewClient = candidate.messageType === "primary"
          && candidate.priority >= NEW_CLIENT_PRIORITY
          && firstVisitStatus === "confirmed_new";

        if (candidate.messageType === "primary" && candidate.priority >= NEW_CLIENT_PRIORITY) {
          const liveStatus = await storage.getAltegioFirstVisitStatus(candidate.bookingId);
          if (liveStatus !== firstVisitStatus) {
            const updated = await storage.updateBooking(candidate.bookingId, {
              firstVisitStatus: liveStatus,
              isNewClient: liveStatus === "confirmed_new",
            } as any);
            if (updated) firstVisitStatus = liveStatus;
          }
          if (firstVisitStatus !== "confirmed_new") {
            await db.update(waMessages)
              .set({ priority: 0 })
              .where(and(
                eq(waMessages.id, candidate.id),
                eq(waMessages.status, "queued"),
              ));
            console.warn(`[WA_PRIORITY_DOWNGRADE] msg=${candidate.id} booking=${candidate.bookingId} firstVisitStatus=${firstVisitStatus}`);
            return false;
          }
          isPriorityNewClient = true;
          candidate.firstVisitStatus = "confirmed_new";
        }

        const scoreId = candidate.messageType === 'autoreply' ? scoreRequestId(candidate.dedupeKey) : null;
        if (msgDeadline && Date.now() >= msgDeadline.getTime()) {
          if (scoreId) await skipScore(pool,scoreId,'not_in_window');
          const reason = candidate.messageType === "primary"
            ? "expired_primary"
            : candidate.messageType === "visit_confirmation"
              ? "expired_visit_confirmation"
              : "expired_followup";
          await storage.markWaMessageSkipped(candidate.id, reason);
          console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=${candidate.messageType} scheduledAt=${candidate.scheduledAt} deadline=${msgDeadline.toISOString()} actualTime=${new Date().toISOString()} reason=${reason}`);
          return false;
        }

        if (candidate.messageType === "primary" && !isPriorityNewClient && isPrimaryPastQuiet()) {
          await storage.markWaMessageSkipped(candidate.id, "quiet_hours_primary");
          console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=primary reason=quiet_hours_primary (past 21:45)`);
          return false;
        }
        if (isPriorityNewClient && isPriorityNewClientPastQuiet()) {
          await storage.markWaMessageSkipped(candidate.id, "quiet_hours_priority_new_client");
          console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=primary priority=${candidate.priority} reason=quiet_hours_priority_new_client (past 21:45)`);
          return false;
        }
        if (candidate.messageType === "reminder" && !settings.followupEnabled) {
          await storage.markWaMessageSkipped(candidate.id, "followup_disabled");
          console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=reminder reason=followup_disabled`);
          return false;
        }
        if (candidate.messageType === "reminder" && isFollowupPastQuiet()) {
          await storage.markWaMessageSkipped(candidate.id, "quiet_hours_followup");
          console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=reminder reason=quiet_hours_followup (past 20:00)`);
          return false;
        }
        if (candidate.messageType === "visit_confirmation") {
          const nextAllowed = getVisitConfirmationSendAt(new Date());
          if (nextAllowed.getTime() > Date.now() + 1000) {
            await db.update(waMessages)
              .set({ scheduledAt: nextAllowed } as any)
              .where(and(
                eq(waMessages.id, candidate.id),
                eq(waMessages.status, "queued"),
              ));
            console.log(`[WA_DEFER] msg=${candidate.id} booking=${candidate.bookingId} type=visit_confirmation next=${nextAllowed.toISOString()} reason=quiet_hours`);
            return false;
          }
        }

        if (await storage.isWaOptedOut(candidate.customerPhone)) {
          if (scoreId) await skipScore(pool,scoreId,null);
          await storage.markWaMessageSkipped(candidate.id, "opt_out");
          console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=${candidate.messageType} reason=opt_out`);
          return false;
        }

        if (candidate.messageType === "autoreply") {
          if (process.env.WA_AUTOREPLY_ENABLED !== "true") {
            if (scoreId) await skipScore(pool,scoreId,'flag_off');
            const reason = "disabled";
            await storage.markWaMessageSkipped(candidate.id, reason);
            logAutoReply(candidate.customerPhone, `skipped ${reason}`);
            return false;
          }
          if (isPrimaryPastQuiet()) {
            const tomorrow = new Date(Date.now() + 86400000);
            await db.update(waMessages).set({ scheduledAt: getAlmatyCutoff(tomorrow, WINDOW_START_HOUR, WINDOW_START_MINUTE) })
              .where(and(eq(waMessages.id, candidate.id), eq(waMessages.status, "queued")));
            return false;
          }
          // Score replies revalidate the source visit at the final send claim.
          return ordinaryBudgetOpen;
        }
        const booking = await storage.getBooking(candidate.bookingId);
        if (!booking) {
          await storage.markWaMessageSkipped(candidate.id, "booking_not_found");
          return false;
        }
        if (booking.hasReview) {
          await storage.markWaMessageSkipped(candidate.id, "review_already_submitted");
          return false;
        }
        if (booking.status === "cancelled") {
          await storage.markWaMessageSkipped(candidate.id, "booking_cancelled");
          return false;
        }
        if (booking.manualPresenceVersion && (
          candidate.messageType !== "visit_confirmation" ||
          !manualPresenceDispatchAllowed({
            status: booking.visitConfirmationStatus || "",
            bookingToken: booking.visitConfirmationToken || "",
            messageToken: candidate.reviewLink.split("/").pop() || "",
            dueAt: new Date(booking.appointmentTime).getTime() + (booking.durationMinutes || 0) * 60_000,
            deadline: candidate.deadline ? new Date(candidate.deadline).getTime() : 0,
            expiresAt: booking.visitConfirmationExpiresAt ? new Date(booking.visitConfirmationExpiresAt).getTime() : 0,
          }, Date.now())
        )) {
          await storage.markWaMessageSkipped(candidate.id, "manual_presence_gate");
          return false;
        }
        if (
          candidate.messageType === "visit_confirmation" &&
          ((!booking.manualPresenceVersion && booking.status !== "ready_to_complete") || booking.visitConfirmationStatus !== "pending")
        ) {
          await storage.markWaMessageSkipped(candidate.id, "visit_confirmation_superseded");
          return false;
        }
        if (candidate.messageType === "primary" && !isVisitToday(booking.appointmentTime)) {
          await storage.markWaMessageSkipped(candidate.id, "expired_not_today");
          return false;
        }

        if (candidate.messageType === "reminder") {
          const primaryCheck = await checkPrimaryBeforeFollowup(candidate);
          if (primaryCheck === "wait") {
            const deferTo = new Date(Date.now() + 30 * 60 * 1000);
            await db.update(waMessages)
              .set({ scheduledAt: deferTo } as any)
              .where(and(
                eq(waMessages.id, candidate.id),
                eq(waMessages.status, "queued"),
              ));
            console.log(`[WA_PROCESSOR] Deferred msg=${candidate.id} booking=${candidate.bookingId} type=reminder reason=WAIT_PRIMARY`);
            return false;
          }
          if (primaryCheck === "orphan") {
            await storage.markWaMessageSkipped(candidate.id, "orphan_primary_terminal");
            return false;
          }
        }

        const budgetDecision = evaluateDispatchBudget(isPriorityNewClient, {
          ...usage,
          ordinaryLimit: effectiveLimit,
          priorityLimit: effectivePriorityLimit,
          hardLimit: effectiveHardLimit,
        });
        if (!budgetDecision.allowed) {
          console.log(`[WA_BUDGET] msg=${candidate.id} booking=${candidate.bookingId} type=${candidate.messageType} priority=${isPriorityNewClient} blocked=${budgetDecision.reason} usage=${usage.ordinarySent}+${usage.prioritySent}/${effectiveLimit}+${effectivePriorityLimit} hard=${effectiveHardLimit}`);
          return false;
        }

        const minInterval = isPriorityNewClient
          ? getPriorityNewClientMinIntervalMs()
          : getMinIntervalMs();
        if (msgDeadline) {
          const timeLeft = msgDeadline.getTime() - Date.now();
          const lastSentMs = await getLastSentAt();
          const earliestSendIn = getChannelRateLimitWaitMs(
            lastSentMs,
            Date.now(),
            minInterval,
          );
          if (timeLeft < earliestSendIn) {
            await storage.markWaMessageSkipped(candidate.id, "cannot_meet_sla");
            console.log(`[WA_SKIP] msg=${candidate.id} booking=${candidate.bookingId} type=${candidate.messageType} reason=cannot_meet_sla`);
            return false;
          }
        }

        return true;
      });

      if (!msg) {
        const specialistDispatch = await tryDispatchSpecialistReminder({
          ordinaryLimit: effectiveLimit,
          priorityLimit: effectivePriorityLimit,
          hardLimit: effectiveHardLimit,
        });
        if (specialistDispatch === "sent") {
          workerConsecutiveFailures = 0;
          await dispatcherSleep(Math.min(getMinIntervalMs(), tickSleep()));
          continue;
        }
        if (specialistDispatch === "preempted") continue;

        heartbeatCounter++;
        if (heartbeatCounter >= HEARTBEAT_EVERY_N) {
          heartbeatCounter = 0;
          const queuedCount = await db.select({ count: sql<number>`count(*)` })
            .from(waMessages)
            .where(eq(waMessages.status, "queued"));
          const totalQueued = Number(queuedCount[0]?.count || 0);
          const nextScheduled = await db.execute(sql`
            SELECT MIN(scheduled_at) as next_at FROM wa_messages WHERE status = 'queued' AND scheduled_at > NOW()
              AND ${reviewRequestCandidateSql(sql`message_type`)}
          `);
          const nextAt = (nextScheduled.rows[0] as any)?.next_at;
          console.log(`[WA_HEARTBEAT] No eligible candidates. readyScanned=${candidatesScanned} queued=${totalQueued} usage=${usage.ordinarySent}+${usage.prioritySent}/${effectiveLimit}+${effectivePriorityLimit} hard=${effectiveHardLimit} nextScheduledAt=${nextAt || 'none'} time=${currentNow.toISOString()}`);
        }

        const nextReady = await db.execute(sql`
          SELECT MIN(next_at) AS next_at FROM (
            SELECT MIN(scheduled_at) AS next_at FROM wa_messages WHERE status = 'queued' AND scheduled_at > NOW()
              AND ${reviewRequestCandidateSql(sql`message_type`)}
            UNION ALL SELECT MIN(scheduled_at) FROM specialist_reminders
              WHERE status='queued' AND scheduled_at>NOW()
          ) q
        `);
        const nextReadyAt = (nextReady.rows[0] as any)?.next_at;
        if (nextReadyAt) {
          const waitUntil = new Date(nextReadyAt).getTime() - Date.now();
          if (waitUntil > 0 && waitUntil < 600000) {
            await dispatcherSleep(waitUntil + 500);
            continue;
          }
        }
        await dispatcherSleep(idleSleep());
        continue;
      }

      heartbeatCounter = 0;

      const msgDeadline: Date | null = msg.deadline ? new Date(msg.deadline) : null;
      const isPriorityNewClient = msg.messageType === "primary"
        && msg.priority >= NEW_CLIENT_PRIORITY
        && msg.firstVisitStatus === "confirmed_new";

      let minInterval = isPriorityNewClient
        ? getPriorityNewClientMinIntervalMs()
        : getMinIntervalMs();

      if (msgDeadline) {
        const timeLeft = msgDeadline.getTime() - Date.now();
        if (timeLeft <= 0) {
          const reason = msg.messageType === "primary"
            ? "expired_primary"
            : msg.messageType === "visit_confirmation"
              ? "expired_visit_confirmation"
              : "expired_followup";
          await storage.markWaMessageSkipped(msg.id, reason);
          console.log(`[WA_SKIP] msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} reason=${reason} (pre-rate-limit check, timeLeft=${Math.round(timeLeft/1000)}s)`);
          continue;
        }

        const lastSentMs = await getLastSentAt();
        const earliestSendIn = getChannelRateLimitWaitMs(
          lastSentMs,
          Date.now(),
          minInterval,
        );
        if (timeLeft < earliestSendIn) {
          await storage.markWaMessageSkipped(msg.id, "cannot_meet_sla");
          console.log(`[WA_SKIP] msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} reason=cannot_meet_sla (timeLeft=${Math.round(timeLeft/1000)}s < earliestSendIn=${Math.round(earliestSendIn/1000)}s)`);
          continue;
        }
      }

      let rateLimitSkipped = false;
      let preemptedByPriority = false;
      while (true) {
        if (await hasReadyClaimApproval()) {
          preemptedByPriority = true;
          break;
        }
        const lastSentMs = await getLastSentAt();
        const now = Date.now();

        const waitTime = getChannelRateLimitWaitMs(lastSentMs, now, minInterval);
        if (waitTime <= 0) {
          break;
        }

        const timeLeft = msgDeadline ? msgDeadline.getTime() - now : Infinity;

        if (waitTime > timeLeft) {
          await storage.markWaMessageSkipped(msg.id, "rate_limit_would_break_ttl");
          console.log(`[WA_SKIP] msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} reason=rate_limit_would_break_ttl (wait=${Math.round(waitTime/1000)}s > timeLeft=${Math.round(timeLeft/1000)}s)`);
          rateLimitSkipped = true;
          break;
        }

        const chunkMs = Math.min(waitTime, tickSleep());
        console.log(`[WA_RATE_LIMIT] msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} — sleeping ${Math.round(chunkMs / 1000)}s chunk (remaining=${Math.round(waitTime / 1000)}s, minInterval=${Math.round(minInterval / 60000)}min)`);
        await dispatcherSleep(chunkMs);
        // Reselect after a wake: newly queued manual confirmations outrank an
        // ordinary primary, even when that primary was already waiting on spacing.
        preemptedByPriority = true;
        break;
      }
      if (rateLimitSkipped) continue;
      if (preemptedByPriority) continue;
      if (isReviewRequestPaused(msg.messageType)) {
        await sleep(idleSleep());
        continue;
      }

      if (msgDeadline && Date.now() > msgDeadline.getTime()) {
        await storage.markWaMessageSkipped(msg.id, "expired_after_wait");
        console.log(`[WA_SKIP] msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} reason=expired_after_wait`);
        continue;
      }

      if (isPriorityNewClient) {
        const liveStatus = await storage.getAltegioFirstVisitStatus(msg.bookingId);
        if (liveStatus !== "confirmed_new") {
          await db.update(waMessages)
            .set({ priority: 0 })
            .where(and(eq(waMessages.id, msg.id), eq(waMessages.status, "queued")));
          await storage.updateBooking(msg.bookingId, {
            firstVisitStatus: liveStatus,
            isNewClient: false,
          } as any);
          console.warn(`[WA_PRIORITY_DOWNGRADE] msg=${msg.id} booking=${msg.bookingId} changed_during_wait status=${liveStatus}`);
          continue;
        }
      }

      usage = await getWaDailyUsage();
      const finalBudgetDecision = evaluateDispatchBudget(isPriorityNewClient, {
        ...usage,
        ordinaryLimit: effectiveLimit,
        priorityLimit: effectivePriorityLimit,
        hardLimit: effectiveHardLimit,
      });
      if (!finalBudgetDecision.allowed) {
        console.log(`[WA_BUDGET] msg=${msg.id} booking=${msg.bookingId} blocked_before_claim=${finalBudgetDecision.reason}`);
        continue;
      }

      const claimed = await claimWaMessageForDispatch(msg.id, isPriorityNewClient);
      if (!claimed) {
        console.log(`[WA_CLAIM] msg=${msg.id} booking=${msg.bookingId} atomic eligibility/claim failed`);
        continue;
      }

      const result = await doSend(claimed, "queue");

      if (result) {
        workerConsecutiveFailures = 0;
        console.log(`[WA_PROCESSOR] Sent msg=${msg.id} booking=${msg.bookingId} type=${msg.messageType} priority=${msg.priority} usageAfter=${usage.ordinarySent + (isPriorityNewClient ? 0 : 1)}+${usage.prioritySent + (isPriorityNewClient ? 1 : 0)} hard=${usage.totalSent + 1}/${effectiveHardLimit} nextEligibleIn=${Math.round(minInterval / 60000)}min`);
        // Re-check the queue frequently so a newly-arrived priority client is
        // not hidden behind a long normal-message sleep. The last-sent guard
        // above still enforces the selected message's interval.
          await dispatcherSleep(Math.min(minInterval, tickSleep()));
      } else {
        const [refreshed] = await db.select().from(waMessages).where(eq(waMessages.id, msg.id));
        if (refreshed?.status === "sending") {
          await db.update(waMessages)
            .set({ status: "queued", sendingStartedAt: null } as any)
            .where(eq(waMessages.id, msg.id));
        }
        if (refreshed && (refreshed.status === "queued" || refreshed.status === "skipped" || refreshed.status === "failed")) {
          workerConsecutiveFailures = 0;
        } else {
          workerConsecutiveFailures++;
        }
      }

    } catch (err) {
      console.error("[WA_WORKER] Unhandled error in loop:", err);
      workerConsecutiveFailures++;
      await sleep(30000);
    }
  }
}

export async function processWaQueue(): Promise<void> {
}

// Builds the Cloud API template for a specialist reminder from fresh data, so the
// message never claims something that is no longer true. Null = nothing to say now.
async function cloudReminderPayload(specialistId: number, reminderType: string) {
  const { rows: [row] } = await db.execute(sql`
    SELECT s.name,
      COALESCE(s.trusted_reviews_total, 0)::int AS reviews,
      (SELECT COUNT(*)::int FROM bookings b
        WHERE b.specialist_id = s.id AND b.booking_source = 'specialist_manual'
          AND b.status NOT IN ('completed', 'cancelled')
          AND b.visit_confirmation_status IS NULL
          AND b.appointment_time < now()) AS uncompleted
    FROM specialists s WHERE s.id = ${specialistId}
  `) as any;
  if (!row) return null;
  const firstName = String(row.name || '').trim().split(/\s+/)[0] || 'коллега';
  if (reminderType === 'no_reviews' && Number(row.reviews) === 0) {
    return { type: 'specialist_reminder' as const, template: 'specialist_no_reviews_v2' as const, params: [firstName] };
  }
  if (reminderType === 'uncompleted_visits' && Number(row.uncompleted) > 0) {
    return { type: 'specialist_reminder' as const, template: 'specialist_finish_visit_v2' as const, params: [firstName, String(row.uncompleted)] };
  }
  return null;
}

async function tryDispatchSpecialistReminder(params: {
  ordinaryLimit: number;
  priorityLimit: number;
  hardLimit: number;
}, approvalsOnly = false): Promise<"sent" | "none" | "preempted"> {
  const provider = waProvider();
  if ((provider !== 'assistbot' && provider !== 'cloud') || !isSpecialistReminderWindowOpen()) return "none";
  // On Cloud API only approved templates can be sent to specialists.
  const cloudTemplateTypes = provider === 'cloud';

  let channelUsage = await getWaDailyUsage();
  const channelBudget = evaluateDispatchBudget(false, {
    ...channelUsage,
    ordinaryLimit: params.ordinaryLimit,
    priorityLimit: params.priorityLimit,
    hardLimit: params.hardLimit,
  });
  if (!channelBudget.allowed) return "none";

  let reminderUsage = await getSpecialistReminderDailyUsage();
  // Capped reminders can sit queued for days and are rescanned on every idle
  // tick, so pick by metadata only and load the message body for the winner.
  const candidates = await db.select({ id: specialistReminders.id, reminderType: specialistReminders.reminderType })
    .from(specialistReminders)
    .where(and(
      eq(specialistReminders.status, "queued"),
      sql`(${specialistReminders.reminderType} = 'claim_approved' OR
        (${reminderUsage.specialistSent} < ${SPECIALIST_REMINDER_DAILY_LIMIT} AND
          (${specialistReminders.reminderType} <> 'claim_ownership' OR ${reminderUsage.claimSent} < ${CLAIM_REMINDER_DAILY_LIMIT})))`,
      approvalsOnly
        ? eq(specialistReminders.reminderType, "claim_approved")
        : sql`${specialistReminders.reminderType} <> 'claim_approved'`,
      cloudTemplateTypes
        ? sql`${specialistReminders.reminderType} IN ('no_reviews', 'uncompleted_visits')`
        : sql`TRUE`,
      sql`${specialistReminders.scheduledAt} <= NOW()`,
      sql`${specialistReminders.messageText} ~ '\\S'`,
    ))
    // Approval replies are dispatched in a separate pass before client messages.
    // Cold outreach remains last among ordinary specialist reminders.
    .orderBy(
      sql`CASE WHEN ${specialistReminders.reminderType} = 'claim_ownership' THEN 1 ELSE 0 END`,
      asc(specialistReminders.scheduledAt),
      asc(specialistReminders.id),
    )
    .limit(1);

  const picked = candidates.find((candidate) =>
    canDispatchSpecialistReminder(
      candidate.reminderType as SpecialistReminderType,
      reminderUsage,
    ).allowed,
  );
  if (!picked) return "none";
  const [reminder] = await db.select().from(specialistReminders)
    .where(and(eq(specialistReminders.id, picked.id), eq(specialistReminders.status, "queued")));
  if (!reminder || !isDispatchableSpecialistReminderText(reminder.messageText)) return "none";

  if (reminder.reminderType === 'claim_approved' && !await verifiedApprovalReady(reminder.id)) {
    await finishSpecialistReminder(reminder.id,'skipped',{skipReason:'obsolete_claim'});return 'none';
  }

  if (await storage.isWaOptedOut(reminder.phone)) {
    if(reminder.reminderType==="claim_invite")await finishInvite(pool,reminder.id,"skipped","Номер отказался от сообщений");
    else await finishSpecialistReminder(reminder.id, "skipped", { skipReason: "opt_out" });
    return "none";
  }

  const minInterval = getMinIntervalMs();
  while (true) {
    if (!approvalsOnly && await hasReadyClaimApproval()) return "preempted";
    const lastSentMs = await getLastSentAt();
    const now = Date.now();
    if (lastSentMs <= 0 || now >= lastSentMs + minInterval) break;

    const waitTime = getChannelRateLimitWaitMs(lastSentMs, now, minInterval);
    const chunkMs = Math.min(waitTime, tickSleep());
    console.log(`[WA_RATE_LIMIT] specialist_reminder=${reminder.id} specialist=${reminder.specialistId} — sleeping ${Math.round(chunkMs / 1000)}s chunk (remaining=${Math.round(waitTime / 1000)}s, minInterval=${Math.round(minInterval / 60000)}min)`);
    await dispatcherSleep(chunkMs);

    if (!approvalsOnly && (await hasReadyClaimApproval() || await hasReadyClientMessage())) {
      console.log(`[WA_PREEMPT] specialist_reminder=${reminder.id} yielding rate-limit wait to ready client message`);
      return "preempted";
    }
    if (waProvider() !== provider || !isSpecialistReminderWindowOpen()) return "none";
  }

  channelUsage = await getWaDailyUsage();
  const finalChannelBudget = evaluateDispatchBudget(false, {
    ...channelUsage,
    ordinaryLimit: params.ordinaryLimit,
    priorityLimit: params.priorityLimit,
    hardLimit: params.hardLimit,
  });
  if (!finalChannelBudget.allowed) {
    console.log(`[WA_BUDGET] specialist_reminder=${reminder.id} blocked=${finalChannelBudget.reason}`);
    return "none";
  }

  reminderUsage = await getSpecialistReminderDailyUsage();
  const finalReminderBudget = canDispatchSpecialistReminder(
    reminder.reminderType as SpecialistReminderType,
    reminderUsage,
  );
  if (!finalReminderBudget.allowed) {
    console.log(`[SPEC_REMINDER] reminder=${reminder.id} blocked=${finalReminderBudget.reason}`);
    return "none";
  }

  const claimed = await claimSpecialistReminderForDispatch(reminder.id);
  if (!claimed) return "none";
  if(claimed.reminderType==='claim_invite'){
    const sent=await dispatchInvite(pool,claimed.id,(phone,text)=>sendViaAssistBot(phone,text,claimed.id,'specialist_reminder','claim_invite',claimed.createdAt?.getTime()));
    return sent?'sent':'none';
  }

  try {
    // Re-check after winning the queue row. This closes the ordinary race where
    // the link is consumed while this dispatcher was waiting for channel space.
    if (claimed.reminderType === 'claim_approved' && !await verifiedApprovalReady(claimed.id)) {
      await finishSpecialistReminder(claimed.id,'skipped',{skipReason:'obsolete_claim'});return 'none';
    }
    if (provider === 'cloud') {
      const payload = await cloudReminderPayload(claimed.specialistId, claimed.reminderType);
      if (!payload) {
        await finishSpecialistReminder(claimed.id, 'skipped', { skipReason: 'obsolete_reminder' });
        return 'none';
      }
      try {
        const result = await cloud.send(claimed.phone, payload);
        await finishSpecialistReminder(claimed.id, 'sent', { assistbotMessageId: result.id });
        console.log(`[WA_PROCESSOR] Sent cloud specialist_reminder=${claimed.id} specialist=${claimed.specialistId} type=${claimed.reminderType} template=${payload.template}`);
        return 'sent';
      } catch (error) {
        if (isCloudPause(error)) {
          // Credential/pause problem is not a delivery attempt: put it back.
          await db.update(specialistReminders)
            .set({ status: 'queued', sendingStartedAt: null } as any)
            .where(eq(specialistReminders.id, claimed.id));
          return 'none';
        }
        throw error;
      }
    }
    const assistbotMessageId = await sendViaAssistBot(
      claimed.phone,
      claimed.messageText,
      claimed.specialistId,
      "specialist_reminder",
      claimed.reminderType === "claim_approved" ? "verified_approval" : "specialist_reminder",
      claimed.createdAt?.getTime() || Date.now(),
    );
    await finishSpecialistReminder(claimed.id, "sent", { assistbotMessageId });
    console.log(`[WA_PROCESSOR] Sent specialist_reminder=${claimed.id} specialist=${claimed.specialistId} type=${claimed.reminderType} channelHard=${channelUsage.totalSent + 1}/${params.hardLimit}`);
    return "sent";
  } catch (error: any) {
    await finishSpecialistReminder(claimed.id, "failed", {
      lastError: (error?.message || "send_failed").slice(0, 200),
    });
    console.error(`[SPEC_REMINDER] Failed reminder=${claimed.id} specialist=${claimed.specialistId}: ${error?.message}`);
    return "none";
  }
}

function isSpecialistReminderWindowOpen(): boolean {
  const hour = getAlmatyHour();
  return hour >= WINDOW_START_HOUR && hour < 21;
}

async function claimSpecialistReminderForDispatch(
  reminderId: number,
): Promise<SpecialistReminderRow | null> {
  const claimed = await reserveAuthChannelSlot(sql`
    UPDATE specialist_reminders
    SET status = 'sending', sending_started_at = NOW()
    WHERE id = ${reminderId}
      AND status = 'queued'
    RETURNING id
  `);
  if (claimed.rows.length === 0) return null;
  const [reminder] = await db.select()
    .from(specialistReminders)
    .where(eq(specialistReminders.id, reminderId))
    .limit(1);
  return reminder || null;
}

async function hasReadyClientMessage(): Promise<boolean> {
  const [clientMessage] = await db.select({ id: waMessages.id })
    .from(waMessages)
    .where(and(
      eq(waMessages.status, "queued"),
      reviewRequestCandidateSql(waMessages.messageType),
      withinSpecialistLimit(waMessages.messageType,waMessages.specialistId),
      sql`${waMessages.scheduledAt} <= NOW()`,
    ))
    .limit(1);
  return !!clientMessage;
}

// Bound verified claims only; never send a legacy recovery/link message.
const verifiedApprovalQuery = sql`FROM specialist_reminders r JOIN rateus_private.master_claims m ON m.claim_id=r.claim_request_id
 JOIN specialists s ON s.id=m.specialist_id AND s.owner_user_id::text=m.bound_user
 WHERE r.reminder_type='claim_approved' AND NOT m.legacy AND r.specialist_id=m.specialist_id AND r.phone=substr(m.phone,2)`;
async function verifiedApprovalReady(id:number){const result=await db.execute(sql`SELECT 1 ${verifiedApprovalQuery} AND r.id=${id}`);return !!result.rows.length;}
async function hasReadyClaimApproval(){if(waProvider()!=='assistbot'||!isSpecialistReminderWindowOpen())return false;
 const result=await db.execute(sql`SELECT 1 ${verifiedApprovalQuery} AND r.status='queued' AND r.scheduled_at<=now() LIMIT 1`);return !!result.rows.length;}

async function finishSpecialistReminder(
  reminderId: number,
  status: "sent" | "failed" | "skipped",
  fields: {
    skipReason?: string | null;
    lastError?: string | null;
    assistbotMessageId?: string | null;
  } = {},
): Promise<void> {
  await db.update(specialistReminders)
    .set({
      status,
      sentAt: status === "sent" ? new Date() : null,
      sendingStartedAt: null,
      skipReason: fields.skipReason ?? null,
      lastError: fields.lastError ?? null,
      assistbotMessageId: fields.assistbotMessageId ?? null,
    })
    .where(eq(specialistReminders.id, reminderId));
  await db.execute(sql`INSERT INTO analytics_events(event_type,specialist_id,anon_id,source,metadata)
    SELECT 'claim_message_sent',m.specialist_id,m.anon_id,'master_access',jsonb_build_object('result',${status}::text,'providerId',${fields.assistbotMessageId??null}::text,'response',${status==='sent'?'HTTP 2xx, no explicit error':status==='failed'?'provider_error':fields.skipReason??null}::text)
    FROM specialist_reminders r JOIN rateus_private.master_claims m ON m.claim_id=r.claim_request_id WHERE r.id=${reminderId} AND NOT m.legacy`);

}

async function getSpecialistReminderDailyUsage(): Promise<{
  specialistSent: number;
  claimSent: number;
}> {
  const result = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE reminder_type <> 'claim_approved')::int AS specialist_sent,
      COUNT(*) FILTER (WHERE reminder_type = 'claim_ownership')::int AS claim_sent
    FROM specialist_reminders
    WHERE status = 'sent'
      AND sent_at >= (now() AT TIME ZONE 'Asia/Almaty')::date AT TIME ZONE 'Asia/Almaty'
  `);
  const row = result.rows[0] as any;
  return {
    specialistSent: Number(row?.specialist_sent || 0),
    claimSent: Number(row?.claim_sent || 0),
  };
}
