import { drizzle } from "drizzle-orm/node-postgres";
import { claimDueCloudReply } from "./wa-cloud-reply-policy";
import {
  recordCloudOptOut,
  dispatchOptOutConfirmation,
} from "./wa-opt-out-confirmation";
import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import express from "express";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import {
  cloudPayload,
  createCloudClient,
  graphError,
  isCloudPause,
  waProvider,
  skipUnsupported,
  releaseCloudClaim,
} from "./wa-cloud";
import {
  metaSchema,
  parseMeta,
  registerMetaWebhook,
  purgeMeta,
  providerHealth,
  storeMeta,
  flushMeta,
} from "./wa-meta-webhook";
import { buildVisitConfirmationMessage } from "./visit-confirmation-policy";
const env = {
  NODE_ENV: "production",
  WA_PROVIDER: "cloud",
  WA_CLOUD_TOKEN: "fake-bearer",
  WA_CLOUD_PHONE_ID: "123",
  WA_CLOUD_APP_SECRET: "fake-key",
  WA_CLOUD_VERIFY_TOKEN: "fake-verify",
};
const phone = "70000000000";
const reviewLink = "https://example.test/review/a/1234";
const appointment = new Date("2026-10-14T10:00:00Z");
test("review, visit and authentication parameters, languages, free replies only", () => {
  for (const [customerName, lang] of [
    ["Алексей", "ru"],
    ["Әлібек", "kk"],
  ]) {
    const base = { customerName, specialistName: "Денис", reviewLink };
    const expected = reviewLink + (lang === "kk" ? "?lang=kz" : "");
    const body = (t: any) => t.components[0].parameters.map((v: any) => v.text);
    const r = cloudPayload("+" + phone, { ...base, type: "primary" });
    assert.equal(r.to, phone);
    assert.equal(r.template!.name, "review_request_v1");
    assert.equal(r.template!.language.code, lang);
    assert.deepEqual(body(r.template), [customerName, "Денису", expected]);
    const v = cloudPayload(phone, {
      ...base,
      type: "visit_confirmation",
      appointment,
    }).template!;
    assert.equal(
      v.name,
      lang === "kk" ? "visit_confirm_kk_v2" : "visit_confirm_v1",
    );
    assert.equal(v.language.code, lang);
    assert.match(body(v)[1], /15:00/);
    assert.deepEqual(body(v), ["Денис", body(v)[1], expected]);
    const msg = buildVisitConfirmationMessage(
      "Денис",
      appointment,
      appointment,
      reviewLink,
      customerName,
    );
    assert.ok(msg.includes(expected));
    assert.ok(msg.includes(lang === "kk" ? "«Иә»" : "«Да»"));
    const otp = cloudPayload(phone, {
      type: "login_code",
      lang: lang as "ru" | "kk",
      code: "0012",
    }).template!;
    assert.equal(otp.name, "login_code_v1");
    assert.equal(otp.language.code, lang);
    assert.deepEqual(body(otp), ["0012"]);
    assert.deepEqual(otp.components[1], {
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: "0012" }],
    });
  }
  assert.equal(
    cloudPayload(phone, {
      type: "primary",
      customerName: "Alex",
      specialistName: "Jack",
      reviewLink: reviewLink + "?lang=kz",
    }).template!.language.code,
    "kk",
  );
  assert.equal(
    cloudPayload(phone, { type: "autoreply", text: "ok" }).type,
    "text",
  );
  assert.throws(() => cloudPayload(phone, { type: "reminder" } as any));
});
test("specialist reminder templates carry name and visit count", () => {
  const phone = "77011234567";
  const p = cloudPayload(phone, {
    type: "specialist_reminder",
    template: "specialist_finish_visit_v2",
    params: ["Эльдар", "2"],
  }) as any;
  assert.equal(p.type, "template");
  assert.equal(p.template.name, "specialist_finish_visit_v2");
  assert.equal(p.template.language.code, "ru");
  assert.deepEqual(
    p.template.components[0].parameters.map((v: any) => v.text),
    ["Эльдар", "2"],
  );
  assert.throws(() =>
    cloudPayload(phone, {
      type: "specialist_reminder",
      template: "specialist_no_reviews_v2",
      params: [" "],
    }),
  );
});
test("safe errors, retry policy, credentials stop sending, rollback does not hit Graph", async () => {
  for (const code of [
    100,
    131026,
    131047,
    131049,
    ...Array.from({ length: 16 }, (_, i) => 132000 + i),
  ])
    assert.equal(graphError(400, code).retryable, false);
  for (const code of [130429, 131000, 131016])
    assert.equal(graphError(400, code).retryable, true);
  assert.ok(isCloudPause(graphError(401, null)));
  assert.ok(isCloudPause(graphError(400, 190)));
  const config = { ...env };
  let calls = 0;
  const client = createCloudClient(config, async (url, init) => {
    calls++;
    assert.equal(url, "https://graph.facebook.com/v25.0/123/messages");
    assert.equal(init?.method, "POST");
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      "Bearer fake-bearer",
    );
    if (calls === 1) return Response.json({ messages: [{ id: "wamid.1" }] });
    if (calls === 2) throw Error("fake-key");
    return Response.json(
      { error: { code: 190, message: "fake-bearer fake-key" } },
      { status: 400 },
    );
  });
  const send = () =>
    client.send(phone, { type: "login_code", code: "0123", lang: "ru" });
  assert.equal((await send()).id, "wamid.1");
  await assert.rejects(send, /Meta 0:/);
  await assert.rejects(send, /Meta 190:/);
  await assert.rejects(send);
  assert.doesNotMatch(JSON.stringify(client.diagnostics()), /fake|0123/);
  assert.equal(calls, 3);
  config.WA_PROVIDER = "assistbot";
  assert.equal(waProvider(config), "assistbot");
  assert.equal(client.blocked(), null);
  await assert.rejects(send);
  assert.equal(calls, 3);
  assert.equal(waProvider({}), "assistbot");
});
test("HTTP webhook raw signatures, dedup, delivery ordering, race, retention and unsupported queues", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "meta-fixture-"));
  const data = join(dir, "data"),
    sock = join(dir, "socket");
  mkdirSync(sock);
  execFileSync(
    "initdb",
    ["-D", data, "-A", "trust", "--no-locale", "-U", "fixture"],
    { stdio: "ignore" },
  );
  execFileSync(
    "pg_ctl",
    [
      "-D",
      data,
      "-o",
      `-k ${sock} -c listen_addresses=''`,
      "-l",
      join(dir, "log"),
      "start",
      "-w",
    ],
    { stdio: "ignore" },
  );
  const pool = new pg.Pool({
    host: sock,
    user: "fixture",
    database: "postgres",
  });
  try {
    await pool.query(`CREATE TABLE wa_messages(id serial,attempts int default 1,sending_started_at timestamp,assistbot_message_id text,delivery_status text,delivery_received_at timestamp,delivery_raw text,last_error text,status text,sent_at timestamp,message_type text,skip_reason text);
 CREATE TABLE analytics_events(event_type text,created_at timestamp,metadata jsonb);
 CREATE TABLE specialist_reminders(id int,status text,skip_reason text,reminder_type text);
 CREATE SCHEMA rateus_private;CREATE TABLE rateus_private.claim_invites(reminder_id int,finished_at timestamp,response text);
 INSERT INTO specialist_reminders VALUES (1,'queued',null,'claim_invite'),(2,'queued',null,'reminder'); INSERT INTO rateus_private.claim_invites VALUES(1);
 INSERT INTO wa_messages(assistbot_message_id,status,message_type) VALUES ('sent1','sent','primary'),('r','queued','reminder'),('v','queued','visit_confirmation')`);
    await pool.query(metaSchema);
    await pool.query(metaSchema);
    await skipUnsupported(pool);
    assert.equal(
      (
        await pool.query(
          `SELECT count(*) FROM specialist_reminders WHERE status='skipped' AND skip_reason='cloud_template_pending'`,
        )
      ).rows[0].count,
      "2",
    );
    assert.deepEqual(
      (
        await pool.query(
          `SELECT status,skip_reason FROM wa_messages ORDER BY id`,
        )
      ).rows.map((r) => [r.status, r.skip_reason]),
      [
        ["sent", null],
        ["skipped", "no_cloud_template"],
        ["queued", null],
      ],
    );
    await pool.query(
      `UPDATE wa_messages SET status='sending',sending_started_at=now() WHERE id=3`,
    );
    assert.equal(await releaseCloudClaim(pool, 3, graphError(401, null)), true);
    const {
      rows: [paused],
    } = await pool.query("SELECT * FROM wa_messages WHERE id=3");
    assert.equal(paused.status, "queued");
    assert.equal(paused.attempts, 1);
    assert.equal(paused.sending_started_at, null);
    assert.match(paused.last_error, /190/);
    const app = express();
    const seen: any[] = [];
    const handle = async (messages: any[]) => {
      seen.push(...messages);
    };
    const drain = registerMetaWebhook(app, pool, handle, env);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const endpoint = `http://127.0.0.1:${(server.address() as any).port}/api/whatsapp/meta-webhook`;
      const verify =
        endpoint + "?hub.mode=subscribe&hub.challenge=001&hub.verify_token=";
      assert.equal((await fetch(verify + "bad")).status, 403);
      assert.equal(
        await (await fetch(verify + env.WA_CLOUD_VERIFY_TOKEN)).text(),
        "001",
      );
      const timestamp = String(Math.floor(Date.now() / 1000));
      const metadata = {
        phone_number_id: "123",
        display_phone_number: "71111111111",
      };
      const value = {
        metadata,
        messages: [
          {
            from: phone,
            id: "in",
            type: "text",
            timestamp,
            text: { body: "СТОП" },
            context: { id: "sent1" },
          },
          { from: phone, id: "img", type: "image", timestamp },
        ],
        statuses: [
          { id: "sent1", timestamp, status: "read" },
          {
            id: "late",
            timestamp,
            status: "failed",
            errors: [{ code: 131026, message: phone }],
          },
        ],
      };
      const data = { entry: [{ changes: [{ value }] }] };
      const payload = JSON.stringify(data, null, 2);
      assert.equal(parseMeta(data, "555").messages.length, 0);
      const signature =
        "sha256=" +
        createHmac("sha256", env.WA_CLOUD_APP_SECRET)
          .update(payload)
          .digest("hex");
      const post = (sig?: string, body = payload) =>
        fetch(endpoint, {
          method: "POST",
          headers: sig ? { "X-Hub-Signature-256": sig } : {},
          body,
        });
      assert.equal((await post()).status, 401);
      assert.equal((await post(signature, payload + " ")).status, 401);
      assert.equal((await post("bad")).status, 401);
      await drain();
      assert.equal(seen.length, 0);
      for (const response of await Promise.all([
        post(signature),
        post(signature),
      ]))
        assert.equal(response.status, 200);
      await drain();
      assert.equal(seen.length, 1);
      assert.equal(seen[0].text, "СТОП");
      assert.equal(seen[0].personalText, true);
      assert.equal(seen[0].phone, phone);
      assert.equal(
        (await pool.query("SELECT count(*) FROM wa_inbound")).rows[0].count,
        "2",
      );
      assert.equal((await providerHealth(pool)).pending, 1);
      await pool.query(
        `INSERT INTO wa_messages(assistbot_message_id,status) VALUES ('late','sent')`,
      );
      await storeMeta(pool, {
        messages: [],
        statuses: [
          { id: "sent1", status: "delivered", at: new Date(), code: null },
        ],
      });
      await flushMeta(pool, handle);
      const rows = (await pool.query(`SELECT * FROM wa_messages ORDER BY id`))
        .rows;
      assert.equal(rows[0].delivery_status, "read");
      assert.equal(rows[3].delivery_status, "failed");
      assert.match(rows[3].last_error, /131026/);
      assert.ok(!rows[3].delivery_raw.includes(phone));
      assert.equal((await providerHealth(pool)).pending, 0);
      await pool.query(
        `UPDATE wa_inbound SET received_at=now()-interval '91 days' WHERE kind='image'`,
      );
      await purgeMeta(pool);
      assert.equal(
        (await pool.query("SELECT count(*) FROM wa_inbound")).rows[0].count,
        "1",
      );
      await t.test(
        "owner gets only newly inserted texts after handling, even if POST fails",
        { timeout: 3000 },
        async () => {
          await pool.query(`ALTER TABLE wa_messages ADD COLUMN customer_phone text,
          ADD COLUMN customer_name text, ADD COLUMN specialist_name text,
          ADD COLUMN created_at timestamp DEFAULT now()`);
          await pool.query(
            `INSERT INTO wa_messages(customer_phone,customer_name,specialist_name,message_type)
          VALUES ($1,'Old','Old','primary'),('+' || $1,'Client','Barber','visit_confirmation')`,
            [phone],
          );
          const delivered: RequestInit[] = [];
          const handled: string[] = [];
          let rejectPost!: (err: Error) => void;
          const pending = new Promise<Response>((_, reject) => {
            rejectPost = reject;
          });
          const errors: string[] = [];
          const spy = t.mock.method(console, "error", (...args: unknown[]) => {
            errors.push(args.join(" "));
          });
          const hook = registerMetaWebhook(
            express(),
            pool,
            async ([message]) => {
              handled.push(message.text);
              await pool.query(
                `INSERT INTO wa_messages(customer_phone,message_type) VALUES ($1,'autoreply')`,
                [message.phone],
              );
            },
            {
              ...env,
              WA_INBOUND_NOTIFY_URL: "https://example.invalid/fixture",
            },
            async (_, init) => {
              delivered.push(init!);
              return delivered.length === 1
                ? pending
                : new Response(null, { status: 204 });
            },
          );
          const first = parseMeta(data, "123");
          first.statuses = [];
          first.messages[0].id = "new-text";
          first.messages.push({
            ...first.messages[1],
            id: "reaction",
            kind: "reaction",
          });
          await Promise.all([hook(first), hook(first)]);
          // Even while the owner endpoint hangs, processing and deduplication finish.
          assert.deepEqual(handled, ["СТОП"]);
          await pool.query("SELECT 1");
          assert.equal(delivered.length, 1);
          assert.equal(delivered[0].method, "POST");
          assert.ok(delivered[0].signal);
          assert.deepEqual(JSON.parse(String(delivered[0].body)), {
            phone,
            text: "СТОП",
            customerName: "Client",
            specialistName: "Barber",
            lastMessageType: "visit_confirmation",
            isStop: true,
          });
          rejectPost(new Error("sensitive error"));
          const next = {
            ...first.messages[0],
            phone: "70000000009",
            text: "4/5",
            id: "next-text",
          };
          await hook({ messages: [next], statuses: [] });
          await hook(first);
          await hook();
          spy.mock.restore();
          assert.deepEqual(handled, ["СТОП", "4/5"]);
          assert.equal(delivered.length, 2);
          assert.deepEqual(JSON.parse(String(delivered[1].body)), {
            phone: next.phone,
            text: "4/5",
            customerName: null,
            specialistName: null,
            lastMessageType: null,
            isStop: false,
          });
          assert.equal(errors.length, 1);
          assert.doesNotMatch(errors[0], /sensitive|СТОП|fixture|700000/);
          const disabled = registerMetaWebhook(
            express(),
            pool,
            handle,
            env,
            async () => {
              delivered.push({});
              return new Response();
            },
          );
          await disabled({
            messages: [{ ...next, id: "disabled" }],
            statuses: [],
          });
          await disabled();
          assert.equal(delivered.length, 2);
        },
      );
    } finally {
      server.close();
    }
    await t.test(
      "Cloud STOP: first opt-out only, last sent language or inbound fallback, protected handoff",
      async () => {
        await pool.query(`CREATE TABLE wa_opt_outs(phone text unique);
        CREATE TABLE specialists(phone text,whatsapp text);
        CREATE TABLE app_config(key text,value text);
        INSERT INTO app_config VALUES ('WA_SENDING_ENABLED','true');
        ALTER TABLE wa_messages ALTER COLUMN status SET DEFAULT 'queued',
          ADD COLUMN booking_id int, ADD COLUMN specialist_id int, ADD COLUMN review_link text,
          ADD COLUMN message_text text, ADD COLUMN template_index int, ADD COLUMN max_attempts int,
          ADD COLUMN scheduled_at timestamp, ADD COLUMN deadline timestamp, ADD COLUMN dedupe_key text;
        CREATE UNIQUE INDEX stop_unique ON wa_messages(dedupe_key) WHERE dedupe_key IS NOT NULL`);
        const db = drizzle(pool);
        const ru = `Готово, вы отписались. Запросы отзывов от Rateus больше не придут.
Rateus — рейтинг барберов по отзывам реальных клиентов. Выбрать мастера можно на rateus.kz`;
        const kk = `Дайын, сіз жазылымнан бас тарттыңыз. Rateus-тан пікір сұраулары енді келмейді.
Rateus — нақты клиенттердің пікірлері бойынша барберлер рейтингі. Шеберді rateus.kz сайтында таңдай аласыз`;
        const add = async (
          number: string,
          id: string,
          text = "СТОП",
          age = 60,
        ) => {
          await pool.query(
            `INSERT INTO wa_inbound(phone,provider_message_id,kind,text,received_at)
          VALUES($1,$2,'text',$3,now()-$4*interval '1 second')`,
            [number, id, text, age],
          );
          return () => recordCloudOptOut(pool, number, text, id);
        };
        const customer = "77000000001",
          kaz = "77000000002",
          fallback = "77000000003",
          prior = "77000000004",
          master = "77000000005",
          expired = "77000000006";
        await pool.query(
          `INSERT INTO wa_messages(customer_phone,customer_name,review_link,message_type,status,sent_at) VALUES
        ($1,'Иван','','primary','sent',now()),($2,'Иван','','primary','sent',now()-interval '1 hour'),
        ('+'||$2,'Алексей','https://example.test/?lang=kz','primary','sent',now()),($2,'Иван','','primary','failed',now())`,
          [customer, kaz],
        );
        const stop = await add(customer, "ru-stop");
        assert.deepEqual((await Promise.all([stop(), stop()])).sort(), [
          false,
          true,
        ]);
        assert.equal(await (await add(customer, "another-stop"))(), false);
        assert.equal(await (await add(kaz, "kk-stop"))(), true);
        assert.equal(
          await (
            await add(fallback, "fallback", "СТОП, рақмет")
          )(),
          true,
        );
        await pool.query(`INSERT INTO wa_opt_outs VALUES($1)`, [prior]);
        assert.equal(await (await add(prior, "prior"))(), false);
        await pool.query(`INSERT INTO specialists(whatsapp) VALUES($1)`, [
          "+" + master,
        ]);
        assert.equal(await (await add(master, "master"))(), false);
        assert.equal(await (await add(expired, "old", "СТОП", 86401))(), false);
        assert.equal(
          (await pool.query("SELECT * FROM wa_opt_outs")).rowCount,
          6,
        );
        await skipUnsupported(pool);
        const queued =
          await pool.query(`SELECT q.*,q.deadline=(i.received_at AT TIME ZONE 'UTC')+interval '24 hours' AS correct_deadline
        FROM wa_messages q JOIN wa_inbound i ON q.dedupe_key='optout_confirm:'||i.provider_message_id
        WHERE q.message_type='optout_confirm' AND q.status='queued' ORDER BY q.id`);
        assert.deepEqual(
          queued.rows.map((q) => q.message_text),
          [ru, kk, kk],
        );
        assert.ok(
          queued.rows.every((q) => q.correct_deadline && q.max_attempts === 1),
        );
        const send = async (text: string) => {
          assert.equal(
            cloudPayload(customer, { type: "autoreply", text }).text?.body,
            ru,
          );
          return "wamid.stop";
        };
        const [q] = queued.rows;
        assert.equal((await db.execute(claimDueCloudReply())).rows[0].id, q.id);
        assert.equal(
          (await dispatchOptOutConfirmation(pool, q.id, customer, send))
            .providerId,
          "wamid.stop",
        );
        assert.ok(
          (await dispatchOptOutConfirmation(pool, q.id, customer, send))
            .skipped,
        );
        await pool.query("INSERT INTO specialists(phone) VALUES($1)", [kaz]);
        const next = (await db.execute(claimDueCloudReply())).rows[0];
        assert.equal(
          (await dispatchOptOutConfirmation(pool, Number(next.id), kaz, send))
            .skipped,
          "specialist",
        );
      },
    );
  } finally {
    await pool.end();
    execFileSync("pg_ctl", ["-D", data, "stop", "-m", "immediate"], {
      stdio: "ignore",
    });
    rmSync(dir, { recursive: true, force: true });
  }
});
