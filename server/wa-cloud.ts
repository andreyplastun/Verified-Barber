import { localizedLink, toDative, waLanguage } from "./wa-language";
import { formatVisitMoment } from "./visit-confirmation-policy";

export function waProvider(env = process.env) {
  const name = env.WA_PROVIDER || "assistbot";
  return name === "assistbot" || name === "cloud" ? name : "invalid";
}
export type CloudMessage =
  | {
      type: "primary" | "visit_confirmation";
      customerName: string;
      specialistName: string;
      reviewLink: string;
      appointment?: Date | null;
    }
  | { type: "login_code"; code: string; lang: "ru" | "kk" }
  | {
      type: "specialist_reminder";
      template: "specialist_no_reviews_v2" | "specialist_finish_visit_v2";
      params: string[];
    }
  | { type: "autoreply"; text: string };

export function cloudPayload(phone: string, message: CloudMessage) {
  const digits = phone.replace(/\D/g, "");
  const to = digits.length === 10 ? `7${digits}` : digits;
  if (!/^\d{10,15}$/.test(to)) throw new CloudError(100);
  const base = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
  };
  if (message.type === "autoreply")
    return {
      ...base,
      type: "text",
      text: { body: message.text, preview_url: false },
    };
  const text = (value: string) => ({
    type: "text",
    text: value.replace(/\s+/g, " ").trim(),
  });
  const template = (
    name: string,
    code: string,
    params: string[],
    buttons: object[] = [],
  ) => ({
    ...base,
    type: "template",
    template: {
      name,
      language: { code },
      components: [{ type: "body", parameters: params.map(text) }, ...buttons],
    },
  });
  if (message.type === "login_code")
    return template(
      "login_code_v1",
      message.lang,
      [message.code],
      [
        {
          type: "button",
          sub_type: "url",
          index: "0",
          parameters: [text(message.code)],
        },
      ],
    );
  if (message.type === "specialist_reminder") {
    if (message.params.some((value) => !value.trim())) throw new CloudError(100);
    return template(message.template, "ru", message.params);
  }
  if (message.type !== "primary" && message.type !== "visit_confirmation")
    throw new CloudError(100);
  const language = waLanguage(message.customerName, message.reviewLink);
  let link: string;
  try {
    link = localizedLink(message.reviewLink, language);
  } catch {
    throw new CloudError(100);
  }
  if (message.type === "primary")
    return template("review_request_v1", language, [
      message.customerName,
      toDative(message.specialistName),
      link,
    ]);
  const moment = message.appointment
    ? formatVisitMoment(message.appointment, new Date(), language)
    : language === "kk"
      ? "өтінішіңіз бойынша"
      : "по вашему обращению";
  return template(
    language === "kk" ? "visit_confirm_kk_v2" : "visit_confirm_v1",
    language,
    [message.specialistName, moment, link],
  );
}

// Provider response bodies can echo credentials, login codes and recipients.
// Only retain numeric codes and local descriptions, never the raw Graph error.
const descriptions: Record<number, string> = {
  0: "Ошибка сети или таймаут",
  100: "Неверный параметр запроса",
  190: "Токен Meta недействителен. Замените токен и перезапустите сервис.",
  131026: "Сообщение не доставлено: номер недоступен в WhatsApp",
  131049: "Meta отказала в доставке",
  131047: "Окно ответа 24 часа закрыто",
  132000: "Неверное число параметров шаблона",
  132001: "Шаблон или язык не найден",
  132012: "Неверный формат параметров шаблона",
  132015: "Шаблон приостановлен",
  130429: "Превышен лимит скорости",
  131000: "Внутренняя ошибка Meta",
  131016: "Сервис Meta временно недоступен",
  131005: "Нет разрешения на отправку",
  131030: "Номер получателя не разрешён",
};
export class CloudError extends Error {
  readonly retryable: boolean;
  constructor(readonly code: number) {
    super(
      `Meta ${code}: ${descriptions[code] ?? (code >= 132000 && code <= 132015 ? "Ошибка шаблона" : "Запрос отклонён")}`,
    );
    this.retryable = [0, 130429, 131000, 131016].includes(code);
  }
}
export function graphError(status: number, code: unknown) {
  const n = Number(code);
  if (status === 401 || n === 190) return new CloudError(190);
  if (Number.isSafeInteger(n) && n > 0 && n < 1000000) return new CloudError(n);
  return new CloudError(status === 429 ? 130429 : status >= 500 ? 131016 : 100);
}

export function createCloudClient(
  env: NodeJS.ProcessEnv,
  transport: typeof fetch,
) {
  let halted = false,
    storageReady = true;
  let lastAccepted: string | null = null;
  const errors: { at: string; message: string }[] = [];
  function report(error: CloudError) {
    if (error.code === 190) halted = true;
    errors.unshift({ at: new Date().toISOString(), message: error.message });
    errors.splice(5);
    console.error("[WA_CLOUD]", error.message);
  }
  function blocked() {
    if (waProvider(env) === "invalid")
      return "Неизвестный WA_PROVIDER. Отправка остановлена.";
    if (waProvider(env) !== "cloud") return null;
    if (env.NODE_ENV !== "production")
      return "Отправка Meta отключена вне продакшена";
    if (!storageReady) return "Не готово хранилище webhook Meta";
    if (halted) return new CloudError(190).message;
    return env.WA_CLOUD_TOKEN &&
      /^\d+$/.test(env.WA_CLOUD_PHONE_ID || "") &&
      env.WA_CLOUD_APP_SECRET &&
      env.WA_CLOUD_VERIFY_TOKEN
      ? null
      : "Не заполнены настройки WhatsApp Cloud API. Отправка остановлена.";
  }
  async function send(phone: string, message: CloudMessage) {
    if (
      waProvider(env) !== "cloud" ||
      env.NODE_ENV !== "production" ||
      blocked()
    )
      throw new CloudPaused("Отправка Meta остановлена");
    try {
      const payload = cloudPayload(phone, message);
      const response = await transport(
        `https://graph.facebook.com/v25.0/${env.WA_CLOUD_PHONE_ID}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.WA_CLOUD_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(
            message.type === "login_code" ? 12000 : 60000,
          ),
          redirect: "error",
        },
      );
      if (response.status === 401) throw new CloudError(190);
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.error)
        throw graphError(response.status, data?.error?.code);
      const id = data?.messages?.[0]?.id;
      if (
        typeof id !== "string" ||
        !id ||
        id.length > 512 ||
        [
          env.WA_CLOUD_APP_SECRET,
          env.WA_CLOUD_TOKEN,
          env.WA_CLOUD_VERIFY_TOKEN,
        ].some((v) => v && id.includes(v))
      )
        throw new CloudError(131000);
      lastAccepted = new Date().toISOString();
      return { id, status: response.status };
    } catch (e) {
      const safe = e instanceof CloudError ? e : new CloudError(0);
      report(safe);
      throw safe;
    }
  }
  return {
    send,
    blocked,
    report,
    storageUnavailable: () => {
      storageReady = false;
    },
    diagnostics: () => ({
      provider: waProvider(env),
      problem: blocked(),
      lastAccepted,
      errors: [...errors],
    }),
  };
}
export const cloud = createCloudClient(process.env, (...args) =>
  fetch(...args),
);

export function isCloudPause(error: unknown) {
  return (
    (error instanceof CloudError && error.code === 190) ||
    error instanceof CloudPaused
  );
}
class CloudPaused extends Error {}
export async function skipUnsupported(db: Pick<import("pg").Pool, "query">) {
  await db.query(`UPDATE wa_messages SET status='skipped',skip_reason='no_cloud_template'
    WHERE status='queued' AND message_type NOT IN ('primary','visit_confirmation','autoreply','optout_confirm');
    WITH skipped AS (UPDATE specialist_reminders SET status='skipped',skip_reason='cloud_template_pending'
      WHERE status='queued' AND reminder_type NOT IN ('no_reviews','uncompleted_visits') RETURNING id,reminder_type)
    UPDATE rateus_private.claim_invites SET finished_at=now(),response='cloud_template_pending'
      WHERE finished_at IS NULL AND reminder_id IN(SELECT id FROM skipped WHERE reminder_type='claim_invite')`);
}

// A credential rejection isn't a message attempt. Keep the original deadline.
export async function releaseCloudClaim(
  db: Pick<import("pg").Pool, "query">,
  id: number,
  error: unknown,
) {
  if (!(error instanceof Error) || !isCloudPause(error)) return false;
  await db.query(
    `UPDATE wa_messages SET status='queued',sending_started_at=NULL,last_error=$2,
      attempts=CASE WHEN message_type='optout_confirm' THEN 0 ELSE attempts END
    WHERE id=$1 AND status='sending'`,
    [id, error.message],
  );
  return true;
}
