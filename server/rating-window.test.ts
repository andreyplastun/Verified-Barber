import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { drizzle } from "drizzle-orm/node-postgres";
import { recomputeRatings, recomputeReviewCounts, runRatingWindowMigration } from './rating-window';
test('trusted window, weights, exclusions, deterministic ties and idempotent batched backfill', async () => {
  const dir = mkdtempSync(join(tmpdir(), "rating-fixture-"));
  const data = join(dir, "data"), sock = join(dir, "socket");
  mkdirSync(sock);
  execFileSync("initdb", ["-D", data, "-A", "trust", "--no-locale", "-U", "fixture"], {stdio:"ignore"});
  execFileSync("pg_ctl", ["-D", data, "-o", `-k ${sock} -c listen_addresses=''`, "-l", join(dir,"log"), "start","-w"], {stdio:"ignore"});
  const pool = new pg.Pool({host:sock,user:"fixture",database:"postgres"});
  try {
    const db = drizzle(pool);
    await pool.query(`CREATE TABLE app_config(key text PRIMARY KEY, value text);
      CREATE TABLE specialists(id int primary key, trusted_rating real, trusted_reviews_count int,
      trusted_reviews_total int default 0, review_count int, valid_review_count int, average_rating real);
      CREATE TABLE bookings(id int primary key, visit_trust_weight real, payment_status text, not_completed_at timestamp, specialist_id int, booking_source text, status text, normalized_phone text, customer_phone text);
      CREATE TABLE reviews(id int primary key,specialist_id int,booking_id int,rating int,created_at timestamp,
        is_finalized boolean default true,publish_review boolean default true,is_private boolean default false,is_rating_limited boolean default false);
      CREATE TABLE review_geodata(id int,review_id int,final_weight real,booking_id int,review_source text,repeat_weight real);
      INSERT INTO specialists VALUES(1,4,60),(2,5,2),(3,4,1);
      INSERT INTO bookings SELECT i,1,'paid',null FROM generate_series(1,68) i;
      INSERT INTO reviews(id,specialist_id,booking_id,rating,created_at)
        SELECT i,1,i,CASE WHEN i<=10 THEN 5 ELSE 3 END,now()-interval '1 day' FROM generate_series(1,60) i;
      INSERT INTO reviews(id,specialist_id,booking_id,rating,created_at)
        SELECT i,1,i,1,now() FROM generate_series(61,66) i;
      UPDATE reviews SET publish_review=false WHERE id=61;
      UPDATE reviews SET is_finalized=false WHERE id=62;
      UPDATE reviews SET is_rating_limited=true WHERE id=63;
      UPDATE bookings SET visit_trust_weight=0 WHERE id=64;
      INSERT INTO review_geodata VALUES(1,65,0),(2,67,0.5);
      UPDATE reviews SET created_at=now()+interval '1 day' WHERE id=66;
      INSERT INTO reviews VALUES(67,2,67,1,now(),true,false,true,false),(68,2,68,5,now(),true,true,false,false);
      UPDATE bookings SET visit_trust_weight=null WHERE id=67;
      UPDATE bookings SET visit_trust_weight=0.6 WHERE id=68;`);
    const read = async () => (await pool.query('SELECT trusted_rating, trusted_reviews_count, trusted_reviews_total, xmin FROM specialists ORDER BY id')).rows;
    const result = await db.execute(recomputeRatings());
    assert.equal(result.rows[0].changed_count, 3);
    const first = await read();
    assert.deepEqual(first.map(s => [s.trusted_reviews_count,s.trusted_reviews_total]), [[50,60],[2,2],[0,0]]);
    assert.equal(first[0].trusted_rating,3);
    assert.ok(Math.abs(first[1].trusted_rating - (0.525 + 5*0.6)/(0.525+0.6)) < 1e-6);
    assert.equal(first[2].trusted_rating,0);
    assert.deepEqual((await db.execute(recomputeRatings())).rows, []);
    assert.deepEqual(await read(),first);
    await pool.query(`UPDATE reviews SET publish_review=false WHERE id=60;
      UPDATE reviews SET created_at=now()-interval '2 days' WHERE id=59`);
    await db.execute(recomputeReviewCounts(1));
    await db.execute(recomputeRatings(1));
    const next = await read();
    assert.equal(next[0].trusted_rating,3.08);
    assert.equal(next[0].trusted_reviews_total,59);
    assert.deepEqual(next.slice(1),first.slice(1));

    const errors: string[] = [];
    const log = { log() {}, error(prefix: string, stack: string) { errors.push(prefix + ' ' + stack); } };
    const ddl = 'ALTER TABLE specialists ADD COLUMN IF NOT EXISTS trusted_reviews_total integer NOT NULL DEFAULT 0';
    await pool.query('ALTER TABLE specialists DROP COLUMN trusted_reviews_total');
    await runRatingWindowMigration(db, 'ALTER TABLE missing_table ADD COLUMN test int', log);
    assert.equal(errors.length, 1);
    await pool.query('UPDATE specialists SET trusted_rating = 0 WHERE id=1');
    await db.execute(recomputeRatings(1));
    assert.equal((await pool.query('SELECT trusted_rating FROM specialists WHERE id=1')).rows[0].trusted_rating, 3.08);

    // Only 90–179-day Altegio repeats qualify. The migration and marker must
    // roll back with the rating update if that update fails.
    await pool.query(`INSERT INTO specialists(id,trusted_rating,trusted_reviews_count) VALUES(4,5,0);
      INSERT INTO bookings(id,specialist_id,booking_source,status,normalized_phone)
      SELECT i,4,'altegio','completed', CASE WHEN i<110 THEN '+7700000000' ELSE '8700000000' END||(i%10)
      FROM generate_series(100,115) i WHERE i%10 <= 5;
      INSERT INTO reviews(id,specialist_id,booking_id,rating,created_at)
      SELECT i,4,i,CASE WHEN i>=110 THEN 3 ELSE 5 END,
        now() - CASE WHEN i>=110 THEN interval '1 day' WHEN i=101 THEN interval '90 days' ELSE interval '91 days' END
      FROM generate_series(100,115) i WHERE i%10 <= 5;
      INSERT INTO review_geodata SELECT i,i,0,i,'altegio',0 FROM generate_series(110,115) i;
      UPDATE bookings SET booking_source='specialist_manual' WHERE id=112;
      UPDATE reviews SET is_rating_limited=true WHERE id=113;
      UPDATE bookings SET visit_trust_weight=0 WHERE id=114;
      UPDATE bookings SET specialist_id=5 WHERE id=115`);
    await pool.query('ALTER TABLE specialists RENAME COLUMN trusted_reviews_count TO offline_count');
    await runRatingWindowMigration(db, ddl, log);
    assert.equal(errors.length, 2);
    assert.match(errors[1], /^\[rating-window\] startup recompute failed .*\n/s);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_config')).rows[0].n, 0);
    await pool.query('ALTER TABLE specialists RENAME COLUMN offline_count TO trusted_reviews_count');
    await runRatingWindowMigration(db, ddl, log);
    assert.equal(errors.length, 2);
    assert.deepEqual((await pool.query('SELECT id FROM review_geodata WHERE repeat_weight=1 AND final_weight=1')).rows, [{id:110}]);
    assert.equal((await read())[3].trusted_reviews_total, 7);
    await runRatingWindowMigration(db, ddl, log);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM app_config')).rows[0].n, 1);
    assert.equal((await read())[0].trusted_reviews_total, 59);
  } finally {
    await pool.end();
    execFileSync('pg_ctl',['-D',data,'stop','-m','immediate'],{stdio:'ignore'});
    rmSync(dir,{recursive:true,force:true});
  }
});
