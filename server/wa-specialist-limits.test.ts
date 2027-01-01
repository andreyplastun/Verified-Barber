import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { seedLimits, withinSpecialistLimit, growthOrder, fairDeadline, validWeeklyLimit } from './wa-specialist-limits';
import { specialists, waMessages } from '@shared/schema';
import { eq } from 'drizzle-orm';

test('admin can set a positive integer or clear a cap', () => {
  for (const n of [null, 1, 4, 5, 7, 10]) assert.ok(validWeeklyLimit(n));
  for (const n of [0, -1, '4', 1.5, 1000, Infinity]) assert.ok(!validWeeklyLimit(n));
});
test('weekly and Almaty daily cap at selection and dispatch; new profiles win the free slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'limits-fixture-'));
  const data = join(dir, 'data'),
    sock = join(dir, 'socket');
  mkdirSync(sock);
  execFileSync('initdb', ['-D', data, '-A', 'trust', '--no-locale', '-U', 'fixture'], { stdio: 'ignore' });
  execFileSync(
    'pg_ctl',
    ['-D', data, '-o', `-k ${sock} -c listen_addresses=''`, '-l', join(dir, 'log'), 'start', '-w'],
    { stdio: 'ignore' },
  );
  const pool = new pg.Pool({ host: sock, user: 'fixture', database: 'postgres' });
  try {
    await pool.query(`CREATE TABLE app_config(key text PRIMARY KEY,value text NOT NULL);
      INSERT INTO app_config VALUES('WA_DAILY_LIMIT','40'),('another:key','text');
      CREATE TABLE specialists(id int primary key,name text,city text,category text default 'barber',trusted_reviews_total int default 30);
      INSERT INTO specialists(id,name,city) VALUES(16,'Ильяс','Астана'),(31,'Икрам','Астана'),(38,'Ксения','Караганда'),(40,'Ильяс','Астана'),(41,'Другой','Астана');
      UPDATE specialists SET trusted_reviews_total=19 WHERE id=41;
      UPDATE specialists SET trusted_reviews_total=20 WHERE id=40;
      CREATE TABLE wa_messages(id serial primary key, specialist_id int, status text,message_type text,sent_at timestamp,sending_started_at timestamp,created_at timestamp default now());
      ${seedLimits}; ${seedLimits};`);
    const db = drizzle(pool);
    const caps = async () =>
      (
        await pool.query(`SELECT value FROM app_config WHERE key LIKE 'review-weekly:%' ORDER BY key`)
      ).rows.map((r) => r.value);
    assert.deepEqual(await caps(), ['4', '5', '4']);
    const permitted = async (id: number, type = 'primary') =>
      (await db.execute(sql`SELECT ${withinSpecialistLimit(sql`${type}::text`, sql`${id}::int`)} AS ok`))
        .rows[0].ok;
    await pool.query(`INSERT INTO wa_messages(specialist_id,status,message_type,sent_at)
      SELECT 16,'sent','primary',now() AT TIME ZONE 'UTC' - n*interval '24 hours' FROM generate_series(1,4) n;
      INSERT INTO wa_messages(specialist_id,status,message_type,sent_at) VALUES
        (31,'sent','reminder',now() AT TIME ZONE 'UTC'),(38,'failed','primary',now()),(38,'sent','autoreply',now()),
        (38,'sent','primary',now() AT TIME ZONE 'UTC'-interval '169 hours'),(38,'skipped','primary',now()),
        (16,'queued','primary',NULL),(40,'queued','primary',NULL),(41,'queued','primary',NULL),(38,'queued','primary',NULL)`);
    assert.equal(await permitted(16), false);
    assert.equal(await permitted(16, 'reminder'), false);
    assert.equal(await permitted(16, 'visit_confirmation'), true);
    assert.equal(await permitted(16, 'autoreply'), true);
    assert.equal(await permitted(31), false);
    assert.equal(await permitted(38), true);
    const queue = await db
      .select({ id: waMessages.specialistId })
      .from(waMessages)
      .leftJoin(specialists, eq(specialists.id, waMessages.specialistId))
      .where(
        sql`status='queued' AND ${withinSpecialistLimit(waMessages.messageType, waMessages.specialistId)}`,
      )
      .orderBy(growthOrder(waMessages.messageType, specialists.trustedReviewsTotal), waMessages.id);
    assert.deepEqual(
      queue.map((r) => r.id),
      [41, 40, 38],
    );
    const claim = (id: number) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(602173145)`);
        return (
          await tx.execute(sql`UPDATE wa_messages wm SET status='sending',sending_started_at=now() WHERE id=${id} AND status='queued'
        AND ${withinSpecialistLimit(sql`wm.message_type`, sql`wm.specialist_id`)} RETURNING id`)
        ).rows.length;
      });
    const {rows: queued} = await pool.query(`SELECT specialist_id,id FROM wa_messages WHERE status='queued'`);
    const idFor = (master: number) => queued.find(x=>x.specialist_id===master).id;
    const {
      rows: [second],
    } = await pool.query(
      `INSERT INTO wa_messages(specialist_id,status,message_type) VALUES(38,'queued','primary') RETURNING id`,
    );
    assert.equal(await claim(idFor(16)), 0);
    assert.deepEqual((await Promise.all([claim(idFor(38)), claim(second.id)])).sort(), [0, 1]);
    await pool.query(
      `UPDATE app_config SET value='0' WHERE key='review-weekly:16';UPDATE app_config SET value='10' WHERE key='review-weekly:31';${seedLimits}`,
    );
    assert.deepEqual(await caps(), ['0', '10', '4']);
    assert.equal(await permitted(16), true);
    assert.equal(await permitted(31), true);
    const shifted = async (type: string, reviews: number) =>
      new Date(
        (
          await db.execute(
            sql`SELECT ${fairDeadline(sql.raw(`'${type}'`), sql.raw(String(reviews)), sql.raw("'2026-12-30 00:00:00'::timestamp"))} AS d`,
          )
        ).rows[0].d as string,
      ).getTime();
    const base = new Date('2026-12-30T00:00:00Z').getTime();
    const hour = 3600000;
    assert.equal(await shifted('primary', 0) - base, 0);
    assert.equal(await shifted('primary', 98) - base, 98 * hour);
    assert.equal(await shifted('primary', 500) - base, 100 * hour);
    assert.equal(await shifted('autoreply', 98) - base, 0);
  } finally {
    await pool.end();
    execFileSync('pg_ctl', ['-D', data, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    rmSync(dir, { recursive: true, force: true });
  }
});
