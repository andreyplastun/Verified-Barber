import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import express from "express";
import { prepareMasterAccess } from "./schema";
import { clientAccess, clientAccessRoutes } from "./client-access";
import { MasterAccess } from "./service";
import { masterAccessRoutes } from "./routes";

// A new offline Postgres cluster on a private unix socket; never reads DATABASE_URL,
// Supabase credentials, AssistBot tokens, production data, or a real recipient.
test("OTP → verified claim → approval → phone login; legacy access and conflicts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rateus-otp-")),
    data = join(dir, "data"),
    sock = join(dir, "sock");
  mkdirSync(sock);
  execFileSync(
    "initdb",
    ["-D", data, "-A", "trust", "--no-locale", "-U", "fixture"],
    { stdio: "ignore" },
  );
  execFileSync("pg_ctl", [
    "-D",
    data,
    "-o",
    `-k ${sock} -c listen_addresses=''`,
    "-l",
    join(dir, "postgres.log"),
    "start",
    "-w",
  ]);
  const db = new pg.Pool({ host: sock, user: "fixture", database: "postgres" });
  const sent = new Map<string, string>();
  let down = false;
  let sessionUnavailable = false;
  const notices: number[] = [];
  const service = new MasterAccess(
    db,
    {
      async sendCode(_phone, code, id) {
        if (down) throw Error("mock rejected");
        sent.set(id, code);
        return { id: "fake-" + id, status: 200 };
      },
      async existingOwner(_t, p) {
        return p.endsWith("0099")
          ? { sid: 93, userId: "verified-fixture" }
          : null;
      },
      async account() {
        return { id: randomUUID(), email: randomUUID() + "@fixture.invalid" };
      },
      async session(id) {
        if (sessionUnavailable) throw Error("fixture session refused");
        return {
          access_token: "fixture-access-" + id,
          refresh_token: "fixture-refresh",
        };
      },
    },
    "fixture-only-secret",
    async (id) => {
      notices.push(id);
    },
  );
  const app = express();
  app.use(express.json());
  masterAccessRoutes(app, service);
  clientAccessRoutes(app, db);
  app.get("/api/bookings/:id", (_req, res) => res.json({ fixture: "allowed" }));
  const server = app.listen(0, "127.0.0.1");
  try {
    await db.query(
      `CREATE TABLE users(id uuid PRIMARY KEY,email text UNIQUE,role text,specialist_id int,onboarding_completed boolean,acquisition jsonb);CREATE TABLE specialists(id serial PRIMARY KEY,name text,owner_user_id text,phone text,whatsapp text,specialty text,bio text,image_url text,category text DEFAULT 'barber',city text,country text,status text,is_active boolean DEFAULT true,referred_by_specialist_id int,trusted_rating real DEFAULT 0,review_count int DEFAULT 0);CREATE TABLE legal_consents(user_id text,document_type text,document_version text,ip_address text);CREATE TABLE claim_requests(id serial PRIMARY KEY,specialist_id int,phone text,status text,token_used_at timestamp,token_expires_at timestamp,claim_token text,resolved_at timestamp);CREATE TABLE specialist_reminders(specialist_id int,claim_request_id int,phone text,reminder_type text,status text,message_text text,dedupe_key text UNIQUE,scheduled_at timestamp);CREATE TABLE analytics_events(event_type text,specialist_id int,anon_id text,source text,metadata jsonb); INSERT INTO specialists VALUES(101,'Тестовый мастер',NULL),(51,'Легаси',NULL),(8,'Старый профиль',NULL),(93,'Занят','owner');INSERT INTO claim_requests(id,specialist_id,phone,status) VALUES(21,51,'7070000002','approved'),(29,8,'7070000003','approved'),(32,93,'7070000004','approved');INSERT INTO users VALUES('00000000-0000-4000-8000-000000000003','fixture@who.kz','specialist',8,true),('00000000-0000-4000-8000-0000000000ad','admin@fixture.invalid','admin',NULL,true)`,
    );
    await prepareMasterAccess(db, true);
    await prepareMasterAccess(db, true);
    const q = async (sql: string) => (await db.query(sql)).rows;
    assert.equal(
      (await q("SELECT * FROM rateus_private.master_claims")).length,
      2,
    );
    assert.equal((await q("SELECT * FROM specialist_reminders")).length, 0);
    const endpoint =
      "http://127.0.0.1:" +
      (server.address() as { port: number }).port +
      "/api/master-access/";
    const post = async (endpointName: string, body: object) => {
      const resp = await fetch(endpoint + endpointName, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: resp.status, ...(await resp.json()) };
    };
    const ask = (phone: string, purpose = "claim", specialistId = 101) =>
      post("request", { phone, purpose, specialistId, anonId: "fixture-anon" });
    const check = (id: string, purpose: string, code = sent.get(id)) =>
      post("verify", { purpose, challengeId: id, code });
    assert.equal((await ask("")).status, 400);
    let v = await ask("8 (707) 000-00-01");
    assert.equal(v.status, 200);
    assert.equal((await ask("7070000001")).status, 429);
    assert.equal(
      (await q("SELECT * FROM claim_requests WHERE specialist_id=101")).length,
      0,
    );
    assert.equal((await check(v.challengeId, "claim", "0000")).status, 400);
    assert.equal((await check(v.challengeId, "login")).status, 400);
    let results = await Promise.all([
      check(v.challengeId, "claim"),
      check(v.challengeId, "claim"),
    ]);
    assert.deepEqual(results.map((x) => x.status).sort(), [200, 400]);
    const [newClaim] = await q(
      "SELECT * FROM claim_requests WHERE specialist_id=101",
    );
    assert.equal(newClaim.phone, "+77070000001");
    assert.equal(newClaim.status, "pending");
    assert.equal((await q("SELECT * FROM specialist_reminders")).length, 0);
    await service.approve(newClaim.id, "admin-fixture", false);
    await service.approve(newClaim.id, "admin-fixture", false);
    const [bound] = await q(
      "SELECT * FROM users u JOIN specialists s ON u.id::text=s.owner_user_id AND s.id=u.specialist_id WHERE s.id=101",
    );
    assert.ok(bound);
    const alerts = await q("SELECT * FROM specialist_reminders");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].message_text, /https:\/\/www\.rateus\.kz\/login$/);
    assert.equal(newClaim.claim_token, null);
    await db.query(
      "UPDATE rateus_private.master_codes SET created_at=now()-interval '61 seconds'",
    );
    const original = bound.owner_user_id;
    assert.equal((await clientAccess(db, 101, original)).reason, "waiting");
    await db.query(
      "CREATE TABLE bookings(id int PRIMARY KEY,specialist_id int,client_id uuid); INSERT INTO bookings VALUES(500,101,NULL)",
    );
    const details = async (uid: string) =>
      fetch(new URL("/api/bookings/500", endpoint), {
        headers: { "x-user-id": uid },
      });
    assert.equal((await details(original)).status, 403);
    await db.query(
      "UPDATE rateus_private.master_identity SET bound_at=now()-interval '168 hours' WHERE specialist_id=101",
    );
    const challenge = await ask("7070000055");
    assert.equal(challenge.status, 200);
    assert.equal((await details(original)).status, 200); // requesting a code has no effect
    assert.match((await check(challenge.challengeId, "claim")).message, /спор/);
    assert.equal((await clientAccess(db, 101, original)).reason, "dispute");
    assert.equal((await details(original)).status, 403);
    const [dispute] = await q(
      "SELECT claim_id FROM rateus_private.master_claims WHERE disputed_owner IS NOT NULL",
    );
    assert.ok(notices.includes(dispute.claim_id));
    await assert.rejects(
      service.approve(dispute.claim_id, "admin-fixture", true),
    );
    await service.resolveDispute(
      dispute.claim_id,
      "admin-fixture",
      "keep",
      original,
    );
    assert.equal((await details(original)).status, 200);
    await assert.rejects(
      service.resolveDispute(
        dispute.claim_id,
        "admin-fixture",
        "transfer",
        original,
      ),
    );
    v = await ask("77070000001", "login");
    assert.match(
      (await check(v.challengeId, "login")).session.access_token,
      /^fixture-access-/,
    );
    sessionUnavailable = true;
    v = await ask("7070000002", "login");
    assert.equal((await check(v.challengeId, "login")).status, 503);
    assert.equal(
      (
        await q(
          "SELECT first_login_at FROM rateus_private.master_claims WHERE claim_id=21",
        )
      )[0].first_login_at,
      null,
    );
    sessionUnavailable = false;
    await db.query(
      "UPDATE rateus_private.master_codes SET created_at=now()-interval '61 seconds'",
    );
    v = await ask("7070000002", "login");
    assert.ok((await check(v.challengeId, "login")).session);
    assert.ok(
      (await q("SELECT owner_user_id FROM specialists WHERE id=51"))[0]
        .owner_user_id,
    );
    assert.ok(
      (
        await q(
          "SELECT first_login_at FROM rateus_private.master_claims WHERE claim_id=21",
        )
      )[0].first_login_at,
    );
    v = await ask("7070000003", "login");
    assert.match(
      (await check(v.challengeId, "login")).message,
      /ручная сверка/,
    );
    assert.equal(
      (await q("SELECT owner_user_id FROM specialists WHERE id=8"))[0]
        .owner_user_id,
      null,
    );
    await assert.rejects(() => service.approve(29, "admin-fixture", false));
    await service.approve(29, "admin-fixture", true);
    await db.query(
      "UPDATE rateus_private.master_codes SET created_at=now()-interval '61 seconds'",
    );
    v = await ask("7070000003", "login");
    assert.ok((await check(v.challengeId, "login")).session);
    assert.equal(
      (await q("SELECT * FROM users WHERE email='fixture@who.kz'"))[0]
        .specialist_id,
      8,
    );
    assert.equal((await q("SELECT * FROM specialist_reminders")).length, 1);
    v = await ask("7070000099", "login");
    assert.match(
      (await check(v.challengeId, "login")).session.access_token,
      /verified-fixture$/,
    );
    await db.query("INSERT INTO specialists VALUES(102,'Дополнительный',NULL)");
    down = true;
    assert.equal((await ask("7070000005", "claim", 102)).status, 503);
    down = false;
    v = await ask("7070000006", "claim", 102);
    for (let i = 0; i < 5; i++)
      assert.equal((await check(v.challengeId, "claim", "0000")).status, 400);
    assert.equal((await check(v.challengeId, "claim")).status, 400);
    v = await ask("7070000007", "claim", 102);
    await db.query(
      "UPDATE rateus_private.master_codes SET created_at=now()-interval '11 minutes' WHERE id=$1",
      [v.challengeId],
    );
    assert.equal((await check(v.challengeId, "claim")).status, 400);
    const d1 = await ask("7070000056"),
      d2 = await ask("7070000057");
    await check(d1.challengeId, "claim");
    await check(d2.challengeId, "claim");
    const ds = await q(
      "SELECT claim_id FROM rateus_private.master_claims WHERE disputed_owner IS NOT NULL AND dispute_decision IS NULL ORDER BY claim_id",
    );
    assert.equal(ds.length, 2);
    await service.resolveDispute(
      ds[0].claim_id,
      "admin-fixture",
      "transfer",
      original,
    );
    const [{ owner_user_id: replacement }] = await q(
      "SELECT owner_user_id FROM specialists WHERE id=101",
    );
    assert.notEqual(replacement, original);
    assert.equal((await details(original)).status, 403);
    assert.equal((await clientAccess(db, 101, replacement)).reason, "dispute");
    await assert.rejects(
      service.resolveDispute(ds[1].claim_id, "admin-fixture", "keep", original),
    );
    await service.resolveDispute(
      ds[1].claim_id,
      "admin-fixture",
      "keep",
      replacement,
    );
    assert.equal((await clientAccess(db, 101, replacement)).reason, "waiting");
    assert.equal(
      (await clientAccess(db, 8, "00000000-0000-4000-8000-000000000003"))
        .allowed,
      true,
    );
    // Admin's own number signs in to the admin account by code.
    await db.query(
      "UPDATE rateus_private.master_codes SET created_at=now()-interval '2 hours'",
    );
    v = await ask("+7 777 190 77 31", "login");
    let r = await check(v.challengeId, "login");
    assert.equal(r.kind, "admin");
    assert.match(r.session.access_token, /0000000000ad$/);
    // An old @who.kz account gets a login number from the admin panel.
    await db.query(
      "INSERT INTO specialists(id,name) VALUES(103,'Старый почтовый');INSERT INTO users VALUES('00000000-0000-4000-8000-000000000103','old@who.kz','specialist',103,true)",
    );
    assert.equal((await service.loginPhone(103)).hasAccount, true);
    await service.setLoginPhone(103, "8 707 000 00 11", "admin-fixture");
    assert.equal((await service.loginPhone(103)).phone, "+77070000011");
    await assert.rejects(
      service.setLoginPhone(101, "7070000011", "admin-fixture"),
    );
    await assert.rejects(service.setLoginPhone(102, "7070000012", "x")); // no account
    v = await ask("7070000011", "login");
    r = await check(v.challengeId, "login");
    assert.equal(r.kind, "known");
    assert.match(r.session.access_token, /000000000103$/);
    // A new number: the code is sent, then "find yourself" or create a profile.
    const fresh = await ask("7070000004", "login");
    assert.equal(sent.has(fresh.challengeId), true);
    const wrongCode = sent.get(fresh.challengeId) === "1111" ? "2222" : "1111";
    assert.equal((await check(fresh.challengeId, "login", wrongCode)).status, 400);
    const created = await check(fresh.challengeId, "login");
    assert.equal(created.kind, "new");
    assert.ok(created.ticket);
    assert.equal(
      (await post("unowned", { ticket: "bad.ticket-value", q: "Доп" })).status,
      401,
    );
    const found = await post("unowned", { ticket: created.ticket, q: "Доп" }); // fixture cluster has C locale
    assert.deepEqual(
      found.profiles.map((p: { id: number }) => p.id),
      [102],
    );
    assert.equal(
      (await post("unowned", { ticket: created.ticket, q: "", prefer: 93 }))
        .profiles[0].owned,
      true,
    );
    const profileBody = {
      ticket: created.ticket,
      anonId: "fixture-anon",
      city: "Астана",
      category: "manicure",
    };
    assert.equal(
      (await post("create-profile", { ...profileBody, name: "А" })).status,
      400,
    );
    const made = await post("create-profile", {
      ...profileBody,
      name: "Новый Специалист",
      attribution: { source: "ig" },
    });
    assert.equal(made.status, 200);
    assert.match(made.session.access_token, /^fixture-access-/);
    const [ns] = await q(
      `SELECT s.*,u.role,u.onboarding_completed,u.acquisition FROM specialists s JOIN users u ON u.id::text=s.owner_user_id WHERE s.id=${made.specialistId}`,
    );
    assert.equal(ns.status, "pending");
    assert.equal(ns.is_active, false);
    assert.equal(ns.city, "Астана");
    assert.equal(ns.role, "specialist");
    assert.deepEqual(ns.acquisition, { source: "ig" });
    assert.equal(
      (await q(`SELECT * FROM legal_consents WHERE user_id='${ns.owner_user_id}'`))
        .length,
      3,
    );
    // The same verified number can't create a second profile; it now signs in directly.
    assert.equal(
      (await post("create-profile", { ...profileBody, name: "Дубль" })).status,
      409,
    );
    await db.query(
      "UPDATE rateus_private.master_codes SET created_at=now()-interval '61 seconds'",
    );
    v = await ask("7070000004", "login");
    r = await check(v.challengeId, "login");
    assert.equal(r.kind, "known");
    // "This is me" on an unowned profile becomes a pending claim for the admin.
    v = await ask("7070000020", "login");
    const other = await check(v.challengeId, "login");
    const me = await post("this-is-me", {
      ticket: other.ticket,
      specialistId: 102,
      anonId: "fixture-anon",
    });
    assert.match(me.message, /Заявка отправлена/);
    assert.equal(
      (
        await q(
          "SELECT * FROM claim_requests WHERE specialist_id=102 AND status='pending'",
        )
      ).length,
      1,
    );
    // Verified number equals the contact number of exactly one profile → straight in.
    await db.query(
      "INSERT INTO specialists(id,name,owner_user_id,phone) VALUES(110,'Джереми','00000000-0000-4000-8000-000000000110','+7 777 300-04-67'),(111,'Свободный',NULL,'87773000468'),(112,'Салон А',NULL,'+77773000469'),(113,'Салон Б',NULL,'77773000469');INSERT INTO users VALUES('00000000-0000-4000-8000-000000000110','jeremytest@who.kz','specialist',110,true)",
    );
    v = await ask("+77773000467", "login");
    let pr = await check(v.challengeId, "login");
    assert.equal(pr.session.access_token, "fixture-access-00000000-0000-4000-8000-000000000110");
    v = await ask("+77773000468", "login");
    pr = await check(v.challengeId, "login");
    assert.ok(pr.session, "free profile with this number opens directly");
    const [freeOwner] = await q("SELECT owner_user_id FROM specialists WHERE id=111");
    assert.ok(freeOwner.owner_user_id);
    v = await ask("+77773000469", "login");
    pr = await check(v.challengeId, "login");
    assert.ok(pr.ticket && !pr.session, "shared number on two profiles keeps the search flow");
    const events = await q("SELECT * FROM analytics_events");
    for (const e of [
      "login_code_requested",
      "login_code_entered",
      "login_success",
      "login_profile_created",
      "login_claim_this_is_me",
    ])
      assert.ok(
        events.some((x) => x.event_type === e),
        e,
      );
    assert.ok(
      events.some(
        (x) => x.event_type === "login_success" && x.metadata.kind === "new",
      ),
    );
    assert.ok(
      (await q("SELECT * FROM analytics_events")).every(
        (e) =>
          (e.specialist_id || e.event_type.startsWith("login_")) &&
          e.anon_id &&
          !JSON.stringify(e.metadata).includes("fixture-access"),
      ),
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await db.end();
    execFileSync("pg_ctl", ["-D", data, "-m", "immediate", "stop", "-w"]);
    rmSync(dir, { recursive: true, force: true });
  }
});
