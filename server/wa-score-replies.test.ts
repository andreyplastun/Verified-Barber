import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { handleScoreReply, listLowScores, scoreSchema, type LowAlert } from './wa-score-replies';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { claimDueCloudReply, replyWindowOpen, usesOutboundSlot } from './wa-cloud-reply-policy';
import { dispatchAutoReply, handleAutoReply, enqueueAutoReply } from './wa-autoreply';

test('quiet hours still apply to AssistBot, not to solicited Meta replies', () => {
  assert.equal(replyWindowOpen(false,'cloud'), true);
  assert.equal(replyWindowOpen(false,'assistbot'), false);
  assert.equal(replyWindowOpen(true,'assistbot'), true);
});

test('review replies through existing handler and queue, isolated PostgreSQL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'score-fixture-'));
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
    await pool.query(`CREATE TABLE bookings(id int primary key, specialist_id int,normalized_phone text,customer_phone text,has_review boolean,status text);
      CREATE TABLE reviews(booking_id int,specialist_id int,created_at timestamp default now());
      CREATE TABLE magic_links(booking_id int,review_submitted_at timestamp);
      CREATE TABLE specialists(id int,city text,service_location text,work_address text,booking_location_id int,altegio_company_id int,phone text,whatsapp text);
      INSERT INTO specialists VALUES(8,'Алматы','Центр',NULL);
      CREATE TABLE wa_opt_outs(phone text);
      CREATE TABLE wa_messages(id serial primary key,booking_id int,specialist_id int,customer_phone text,customer_name text,specialist_name text,
        review_link text,message_type text,status text default 'queued',message_text text,max_attempts int,dedupe_key text unique,
        sending_started_at timestamp,scheduled_at timestamp default now(),deadline timestamp,sent_at timestamp,created_at timestamp default now());
      CREATE TABLE app_config(key text primary key,value text);
      INSERT INTO app_config VALUES ('WA_SENDING_ENABLED','true'),('WA_DAILY_LIMIT','1');
      CREATE TABLE wa_autoreply_log(phone text primary key,last_sent_at timestamptz,lang text);
      ${scoreSchema} ${scoreSchema}`);
    const phone = '77000000001';
    for (const idType of ['serial', 'uuid default gen_random_uuid()']) {
      await pool.query(`DROP TABLE IF EXISTS analytics_events; CREATE TABLE analytics_events(id ${idType} primary key,
        event_type text,metadata jsonb,source text,booking_id int,specialist_id int)`);
      const reset = async () => {
        await pool.query(`TRUNCATE bookings,reviews,magic_links,wa_messages,wa_score_replies,analytics_events,wa_opt_outs RESTART IDENTITY;
          INSERT INTO bookings VALUES (42,8,'${phone}',NULL,false,'completed');
          INSERT INTO wa_messages(booking_id,specialist_id,customer_phone,customer_name,specialist_name,message_type,status,sent_at,message_text)
          VALUES(42,8,'${phone}','Иван Иванов','Денис','primary','sent',now()-interval '10 minutes','к барберу Денису');`);
      };
      let generic = 0,
        wakes = 0;
      const inbound = (text: string, enabled = true, received?: number, personalText = true) =>
        handleAutoReply({ text, phone, personalText, direction: 'incoming' }, enabled, {
          isSpecialist: async () => false,
          enqueue: async () => {
            generic++;
            return true;
          },
          score: (p, lang, on) =>
            handleScoreReply(
              pool,
              p,
              text,
              on,
              lang,
              (n) => n + 'у',
              () => {
                wakes++;
              },
              received,
            ),
        });
      const events = async () =>
        (await pool.query('SELECT metadata FROM analytics_events')).rows.map((r) => r.metadata);
      const sent: string[] = [];
      const alerts: LowAlert[] = [];
      const dispatch = async (notify = false) => {
        const {
          rows: [q],
        } = await pool.query(
          `UPDATE wa_messages SET status='sending',scheduled_at=now() WHERE message_type='autoreply' RETURNING id`,
        );
        assert.ok(q);
        return dispatchAutoReply(
          pool,
          q.id,
          phone,
          true,
          async (body) => {
            sent.push(body);
            return 'ok';
          },
          {
            requestId: 1,
            notify: async (alert) => {
              alerts.push(alert);
              return notify;
            },
          },
        );
      };
      await reset();
      await inbound('3/10', true, undefined, false);
      assert.equal((await events()).length, 0);
      await Promise.all([inbound('3/10'), inbound('3/10')]);
      assert.equal(wakes, 1);
      const queued = await pool.query(
        `SELECT scheduled_at-created_at BETWEEN interval '5 seconds' AND interval '20 seconds' AS delayed FROM wa_messages WHERE status='queued'`,
      );
      assert.deepEqual(queued.rows, [{ delayed: true }]);
      await Promise.all([dispatch(), dispatch()]);
      assert.equal(sent.length, 1);
      assert.match(sent[0], /^Иван, спасибо, что сказали честно/);
      assert.deepEqual(alerts, [{ barber: 'Денис', client: 'Иван', branch: 'Алматы, Центр', raw: '3/10' }]);
      assert.equal((await listLowScores(pool))[0].raw, '3/10');
      const metadata = await events();
      assert.equal(metadata.length, 3);
      assert.equal(metadata.filter((m) => m.skip_reason === 'already_replied').length, 1);
      for (const m of metadata.filter((m) => m.sent))
        assert.deepEqual(m, { class: 'low', parsed_score10: 3, sent: true, skip_reason: null });
      await reset();
      await inbound('👎');
      await dispatch(true);
      assert.deepEqual(await listLowScores(pool), []);
      assert.equal((await events()).length, 1);
      await reset();
      await inbound('10/100', false);
      await inbound('10/100');
      assert.deepEqual((await events()).map((m) => m.skip_reason).sort(), ['already_replied', 'flag_off']);
      await reset();
      await inbound('5');
      await pool.query('INSERT INTO reviews VALUES(42,8)');
      await dispatch();
      assert.equal((await events())[0].skip_reason, 'review_exists');
      await reset();
      await inbound('5');
      await pool.query(`INSERT INTO wa_opt_outs VALUES('+${phone}')`);
      await dispatch();
      assert.equal(sent.length, 2);
      for (const sql of [
        `UPDATE bookings SET has_review=true`,
        `INSERT INTO magic_links VALUES(42,now())`,
        `UPDATE wa_messages SET booking_id=0; INSERT INTO reviews VALUES(42,8)`,
      ]) {
        await reset();
        await pool.query(sql);
        await inbound('10/100');
        assert.deepEqual(await events(), [
          { class: 'low', parsed_score10: 1, sent: false, skip_reason: 'review_exists' },
        ]);
      }
      await reset();
      await inbound('100/10', true, Date.now() - 86400000);
      await pool.query(`UPDATE wa_messages SET sent_at=now()-interval '25 hours'`);
      await inbound('10/100');
      await pool.query('DELETE FROM wa_messages');
      await inbound('95');
      assert.equal((await events()).filter((m) => m.skip_reason === 'not_in_window').length, 3);
      assert.equal(generic, 0);
      await reset();
      await pool.query(`UPDATE wa_messages SET message_text='?lang=kz'`);
      await inbound('4/5');
      await dispatch();
      assert.match(sent.at(-1)!, /шынайы/);
      await reset();
      await inbound('100/10');
      await dispatch();
      assert.match(sent.at(-1)!, /Денису/);
      await reset();
      await inbound('ок');
      await dispatch();
      assert.match(sent.at(-1)!, /Спасибо, Иван!/);
      assert.equal(wakes, 7);

      // The only outbound slot is occupied by the primary. Neither type of
      // reply may consume a slot, even during a concurrent sending claim.
      await reset();
      const db = drizzle(pool);
      const claim = () => db.execute(claimDueCloudReply());
      const usage = async (provider:'cloud'|'assistbot') => Number((await db.execute(sql`
        SELECT count(*) AS used FROM wa_messages WHERE status IN ('sending','sent')
          AND ${usesOutboundSlot(sql`message_type`,provider)}`)).rows[0].used);
      assert.equal(await usage('cloud'),1);
      await inbound('4/5');
      assert.equal((await claim()).rows.length,0); // retain the randomized delay
      await pool.query(`UPDATE wa_messages SET scheduled_at=now() WHERE status='queued';
        INSERT INTO wa_messages(booking_id,specialist_id,message_type) VALUES(43,8,'primary');
        UPDATE app_config SET value='false' WHERE key='WA_SENDING_ENABLED'`);
      assert.equal((await claim()).rows.length,0);
      await pool.query(`UPDATE app_config SET value='true' WHERE key='WA_SENDING_ENABLED'`);
      const claims = await Promise.all([claim(),claim()]);
      assert.deepEqual(claims.flatMap(c=>c.rows),[{id:2}]);
      await dispatch();
      assert.equal(await usage('cloud'),1);
      const other='77000000002';
      await pool.query('TRUNCATE wa_autoreply_log');
      assert.equal(await enqueueAutoReply(pool,'+'+other,'ru'),true);
      const reply = (await claim()).rows[0];
      const result = await dispatchAutoReply(pool,Number(reply.id),other,replyWindowOpen(false,'cloud'),async ()=>'generic');
      assert.equal(result.providerId,'generic');
      assert.equal(await enqueueAutoReply(pool,'+'+other,'ru'),false);
      await pool.query(`UPDATE wa_messages SET status='sent',sent_at=now() WHERE status='sending'`);
      assert.equal(await usage('cloud'),1);
      assert.equal(await usage('assistbot'),3);
      assert.equal((await claim()).rows.length,0);
    }
  } finally {
    await pool.end();
    execFileSync('pg_ctl', ['-D', data, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    rmSync(dir, { recursive: true, force: true });
  }
});
