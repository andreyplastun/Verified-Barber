import { createHmac, timingSafeEqual } from "node:crypto";
import express, { type Express } from "express";
import type { Pool } from "pg";
import type { AssistBotMessage } from "./assistbot-payload";
import { cloud, graphError, waProvider } from "./wa-cloud";
import { isOptOutMessage } from "./wa-opt-out";

export const metaSchema = `SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='12s';
 CREATE TABLE IF NOT EXISTS wa_inbound (
   id bigserial PRIMARY KEY, phone text NOT NULL, text text, provider_message_id text NOT NULL UNIQUE,
   received_at timestamptz NOT NULL, kind text NOT NULL, recipient text, context_id text,
   processed_at timestamptz, lease_until timestamptz
 );
 ALTER TABLE wa_inbound ENABLE ROW LEVEL SECURITY;
 CREATE INDEX IF NOT EXISTS wa_inbound_window ON wa_inbound(phone,received_at DESC);
 CREATE INDEX IF NOT EXISTS wa_inbound_pending ON wa_inbound(id) WHERE processed_at IS NULL;
 CREATE TABLE IF NOT EXISTS wa_meta_status (
   provider_message_id text PRIMARY KEY, status text NOT NULL, happened_at timestamptz NOT NULL,
   error_code int, processed_at timestamptz, queued_at timestamptz NOT NULL DEFAULT now()
 );
 ALTER TABLE wa_meta_status ENABLE ROW LEVEL SECURITY;
 CREATE INDEX IF NOT EXISTS wa_meta_status_pending ON wa_meta_status(queued_at) WHERE processed_at IS NULL;`;

type DB = Pick<Pool, "query">;
type Handler = (
  messages: AssistBotMessage[],
  config: { connectedPhone: string; instanceId: string },
) => Promise<unknown>;
const path = "/api/whatsapp/meta-webhook";
function same(a: unknown, b: string) {
  if (typeof a !== "string" || !b) return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function verified(body: Buffer, signature: unknown, secret?: string) {
  return (
    !!secret &&
    Buffer.isBuffer(body) &&
    same(
      signature,
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    )
  );
}
export function challenge(query: Record<string, unknown>, token?: string) {
  return query["hub.mode"] === "subscribe" &&
    same(query["hub.verify_token"], token || "") &&
    typeof query["hub.challenge"] === "string"
    ? query["hub.challenge"]
    : null;
}
const array = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const digits = (v: unknown) =>
  typeof v === "string" ? v.replace(/\D/g, "") : "";
const validId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 512;
function eventDate(value: unknown) {
  const ms = Number(value) * 1000;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= Date.now() + 300000
    ? new Date(ms)
    : null;
}
export function parseMeta(input: any, phoneId: string) {
  const messages: {
    id: string;
    phone: string;
    text: string | null;
    kind: string;
    at: Date;
    recipient: string;
    context: string | null;
  }[] = [];
  const statuses: {
    id: string;
    status: string;
    at: Date;
    code: number | null;
  }[] = [];
  for (const entry of array(input?.entry))
    for (const change of array(entry?.changes)) {
      const v = change?.value;
      if (!phoneId || String(v?.metadata?.phone_number_id) !== phoneId)
        continue;
      const recipient = digits(v.metadata.display_phone_number);
      for (const m of array(v.messages)) {
        const at = eventDate(m?.timestamp),
          phone = digits(m?.from);
        if (
          !at ||
          !validId(m?.id) ||
          !/^\d{10,15}$/.test(phone) ||
          phone === recipient ||
          m.group_id
        )
          continue;
        const kind =
          typeof m.type === "string" ? m.type.slice(0, 40) : "unknown";
        const text =
          kind === "text" && typeof m.text?.body === "string"
            ? m.text.body.replaceAll("\0", "")
            : null;
        messages.push({
          id: m.id,
          phone,
          text,
          kind,
          at,
          recipient,
          context: validId(m.context?.id) ? m.context.id : null,
        });
      }
      for (const s of array(v.statuses)) {
        const at = eventDate(s?.timestamp);
        if (
          !at ||
          !validId(s?.id) ||
          !["sent", "delivered", "read", "failed"].includes(s.status)
        )
          continue;
        statuses.push({
          id: s.id,
          status: s.status,
          at,
          code:
            s.status === "failed"
              ? graphError(400, s.errors?.[0]?.code).code
              : null,
        });
      }
    }
  return { messages, statuses };
}

// A callback may beat the HTTP response that stores the wamid. Hold just the
// latest non-regressing status until the queue row is visible.
export async function storeMeta(
  db: DB,
  events: ReturnType<typeof parseMeta>,
  newTexts?: Map<string, string>,
) {
  for (const m of events.messages) {
    const {
      rows: [inserted],
    } = await db.query(
      `INSERT INTO wa_inbound(phone,text,provider_message_id,received_at,kind,recipient,context_id,processed_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,CASE WHEN nullif(trim($2),'') IS NULL THEN now() END
    WHERE $4::timestamptz>now()-interval '90 days' ON CONFLICT(provider_message_id) DO NOTHING
    RETURNING provider_message_id, (now() AT TIME ZONE 'UTC')::text AS inserted_at`,
      [m.phone, m.text, m.id, m.at, m.kind, m.recipient, m.context],
    );
    if (inserted && m.kind === "text" && m.text?.trim())
      newTexts?.set(inserted.provider_message_id, inserted.inserted_at);
  }
  for (const s of events.statuses)
    await db.query(
      `INSERT INTO wa_meta_status AS old(provider_message_id,status,happened_at,error_code)
    VALUES ($1,$2,$3,$4) ON CONFLICT(provider_message_id) DO UPDATE SET status=excluded.status,happened_at=excluded.happened_at,
    error_code=excluded.error_code,processed_at=NULL,queued_at=now()
    WHERE (old.status='sent' AND excluded.status IN ('delivered','read','failed')) OR (old.status='delivered' AND excluded.status='read')`,
      [s.id, s.status, s.at, s.code],
    );
}

type Notifications = {
  url: string;
  transport: typeof fetch;
  newTexts: Map<string, string>;
};

async function notifyOwner(
  db: DB,
  { url, transport }: Notifications,
  phone: string,
  text: string,
  insertedAt: string,
) {
  try {
    // Exclude any auto-reply just queued by the handler for this same message.
    const {
      rows: [last],
    } = await db.query(
      `SELECT customer_name, specialist_name, message_type FROM wa_messages
       WHERE customer_phone IN ($1, '+' || $1) AND created_at <= $2::timestamp
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [phone, insertedAt],
    );
    const response = await transport(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({
        phone,
        text,
        customerName: last?.customer_name || null,
        specialistName: last?.specialist_name || null,
        lastMessageType: last?.message_type || null,
        isStop: isOptOutMessage(text),
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } catch {
    console.error(
      "[WA_META] Не удалось уведомить владельца о входящем сообщении",
    );
  }
}

export async function flushMeta(
  db: DB,
  handle: Handler,
  notifications?: Notifications,
) {
  const pending = await db.query(
    `SELECT * FROM wa_meta_status WHERE processed_at IS NULL AND queued_at > now()-interval '1 day' ORDER BY queued_at DESC LIMIT 100`,
  );
  for (const s of pending.rows) {
    const failure =
      s.status === "failed" ? graphError(400, s.error_code) : null;
    const raw = JSON.stringify({
      status: s.status,
      timestamp: s.happened_at,
      code: s.error_code,
    });
    const result = await db.query(
      `WITH received AS (
        SELECT * FROM wa_meta_status WHERE provider_message_id=$1 AND status=$2 AND processed_at IS NULL FOR UPDATE
      ), updated AS (
        UPDATE wa_messages w SET delivery_status=$2,delivery_received_at=received.happened_at AT TIME ZONE 'UTC',delivery_raw=$3,
          last_error=coalesce($4,w.last_error)
        FROM received WHERE w.assistbot_message_id=received.provider_message_id RETURNING w.id
      ) UPDATE wa_meta_status ms SET processed_at=now() FROM received r WHERE ms.provider_message_id=r.provider_message_id
        AND (EXISTS(SELECT 1 FROM updated)
        OR EXISTS(SELECT 1 FROM analytics_events WHERE event_type IN ('login_code_requested','claim_code_sent') AND created_at>now()-interval '2 days' AND metadata->>'providerId'=$1)) RETURNING ms.status`,
      [s.provider_message_id, s.status, raw, failure?.message ?? null],
    );
    if (failure && result.rows.length) cloud.report(failure);
  }
  for (let i = 0; i < 100; i++) {
    const {
      rows: [m],
    } =
      await db.query(`UPDATE wa_inbound SET lease_until=now()+interval '2 minutes'
      WHERE id=(SELECT id FROM wa_inbound WHERE processed_at IS NULL AND (lease_until IS NULL OR lease_until<now())
        ORDER BY received_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
    if (!m) break;
    try {
      const receivedAt = new Date(m.received_at).getTime();
      await handle(
        [
          {
            id: m.provider_message_id,
            phone: m.phone,
            text: m.text.trim(),
            direction: "incoming",
            personalText: true,
            receivedAt,
            instanceId: null,
            chatId: null,
            recipientPhone: m.recipient || null,
          },
        ],
        { connectedPhone: m.recipient || "", instanceId: "" },
      );
      await db.query(
        "UPDATE wa_inbound SET processed_at=now(),lease_until=NULL WHERE id=$1",
        [m.id],
      );
      const insertedAt = notifications?.newTexts.get(m.provider_message_id);
      if (notifications && insertedAt) {
        notifications.newTexts.delete(m.provider_message_id);
        void notifyOwner(db, notifications, m.phone, m.text, insertedAt);
      }
    } catch {
      console.error("[WA_META] Ошибка обработки входящего сообщения");
    }
  }
}
export async function purgeMeta(db: DB) {
  await db.query(`DELETE FROM wa_inbound WHERE received_at<now()-interval '90 days';
    DELETE FROM wa_meta_status WHERE happened_at<now()-interval '90 days'`);
}
// Until insertion succeeds the acknowledged batch is still outstanding.
let pendingWrites = 0;
export function registerMetaWebhook(
  app: Express,
  db: DB,
  handle: Handler,
  env = process.env,
  transport: typeof fetch = fetch,
) {
  const url = env.WA_INBOUND_NOTIFY_URL?.trim();
  const notifications = url
    ? { url, transport, newTexts: new Map<string, string>() }
    : undefined;
  let work = Promise.resolve();
  const schedule = (events?: ReturnType<typeof parseMeta>) => {
    const size = events ? events.messages.length + events.statuses.length : 0;
    pendingWrites += size;
    work = work
      .then(async () => {
        if (events) {
          try {
            await storeMeta(db, events, notifications?.newTexts);
            pendingWrites -= size;
          } catch {
            // Retries are safe after partial writes: both inserts are idempotent.
            console.error(
              "[WA_META] Не удалось сохранить webhook, повтор через 30 секунд",
            );
            setTimeout(() => {
              pendingWrites -= size;
              void schedule(events);
            }, 30000).unref();
            return;
          }
        }
        await flushMeta(db, handle, notifications);
      })
      .catch(() => console.error("[WA_META] Не удалось обработать webhook"));
    return work;
  };
  app.get(path, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const result = challenge(req.query, env.WA_CLOUD_VERIFY_TOKEN);
    if (result === null) return void res.sendStatus(403);
    res.type("text/plain").send(result);
  });
  app.post(
    path,
    express.raw({ type: () => true, limit: "2mb", inflate: false }),
    (req, res) => {
      if (
        !verified(
          req.body,
          req.get("X-Hub-Signature-256"),
          env.WA_CLOUD_APP_SECRET,
        )
      )
        return void res.sendStatus(401);
      res.sendStatus(200);
      if (waProvider(env) !== "cloud") return;
      try {
        void schedule(
          parseMeta(
            JSON.parse(req.body.toString("utf8")),
            env.WA_CLOUD_PHONE_ID || "",
          ),
        );
      } catch {
        console.error("[WA_META] Некорректный webhook");
      }
    },
  );
  return schedule;
}

export async function providerHealth(db: DB) {
  const runtime = cloud.diagnostics();
  try {
    const {
      rows: [row],
    } = await db.query(`SELECT
      (SELECT count(*) FROM wa_inbound WHERE processed_at IS NULL)+
      (SELECT count(*) FROM wa_meta_status WHERE processed_at IS NULL) AS pending,
      (SELECT sent_at AT TIME ZONE 'UTC' FROM wa_messages WHERE status='sent' ORDER BY sent_at DESC NULLS LAST LIMIT 1) AS last_sent,
      (SELECT delivery_status FROM wa_messages WHERE status='sent' ORDER BY sent_at DESC NULLS LAST LIMIT 1) AS delivery`);
    const latest =
      runtime.lastAccepted &&
      (!row.last_sent ||
        Date.parse(runtime.lastAccepted) > new Date(row.last_sent).getTime());
    return {
      ...runtime,
      pending: Number(row.pending) + pendingWrites,
      lastSent: latest ? runtime.lastAccepted : row.last_sent,
      delivery: latest ? "sent" : row.delivery,
    };
  } catch {
    return {
      ...runtime,
      pending: null,
      lastSent: runtime.lastAccepted,
      delivery: null,
    };
  }
}
