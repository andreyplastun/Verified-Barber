import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { trafficStats } from './admin-traffic';

test('only app opens define unique browsers; split profile and booking traffic, filter robots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traffic-fixture-'));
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
    await pool.query(`CREATE TABLE specialists(id int,name text);
      INSERT INTO specialists VALUES(1,'Test');
      CREATE TABLE magic_links(id int,booking_id int,review_submitted_at timestamp);
      INSERT INTO magic_links VALUES (1,10,now()),(2,11,now());
      CREATE TABLE analytics_events(event_type text,anon_id text,user_agent text,metadata jsonb,specialist_id int,magic_link_id int,source text);
      INSERT INTO analytics_events VALUES
      ('app_open','a','Safari',NULL,NULL,NULL),('app_open','a','Safari',NULL,NULL,NULL),
      ('login_view','b','Safari',NULL,NULL,NULL),('app_open','bot','Googlebot',NULL,NULL,NULL),('app_open','lx','Mozilla/5.0 (X11; Linux x86_64) Chrome/143.0.7499.4',NULL,NULL,NULL),
      ('profile_view','c','Safari',NULL,1,NULL),('profile_view',NULL,'WhatsApp/2','{"trafficEntry":"website"}',1,NULL),
      ('profile_view','a','Safari','{"trafficEntry":"website"}',1,NULL),('profile_view',NULL,'Safari','{"trafficEntry":"review_link"}',1,NULL),
      ('booking_click',NULL,'Safari','{"trafficEntry":"review_link"}',1,NULL),('booking_click','a','Safari','{"trafficEntry":"website"}',1,NULL),
      ('magic_link_opened',NULL,'Safari',NULL,1,1),('magic_link_opened',NULL,'Googlebot',NULL,1,2);
      UPDATE analytics_events SET source=CASE WHEN anon_id='a' THEN 'whatsapp' ELSE 'booking_url' END WHERE event_type='booking_click';
      INSERT INTO analytics_events VALUES ('booking_click',NULL,'Googlebot',NULL,1,NULL,'booking_url'),
        ('booking_click',NULL,'Safari',NULL,1,NULL,'whatsapp');
      INSERT INTO analytics_events(event_type,user_agent) VALUES ('post_review_view','Safari'),
        ('post_review_view','Googlebot'),('post_review_browse','Safari'),('post_review_rebook','Safari'),
        ('post_review_share','Safari'),('post_review_install','Safari')`);
    const {
      rows: [r],
    } = await drizzle(pool).execute(trafficStats(sql`true`, sql`true`));
    assert.deepEqual(
      [
        r.app_opens,
        r.unique_visitors,
        r.views,
        r.clicks,
        r.wa_views,
        r.wa_clicks,
        r.wa_opens,
        r.wa_reviews,
        r.unknown_views,
      ].map(Number),
      [2, 1, 1, 1, 1, 1, 1, 1, 1],
    );
    assert.deepEqual([r.site_whatsapp,r.site_online,r.link_whatsapp,r.link_online,r.all_whatsapp,r.all_online].map(Number), [1,0,0,1,2,1]);
    assert.deepEqual([r.post_review_view, r.post_review_browse, r.post_review_rebook, r.post_review_share, r.post_review_install].map(Number), [1,1,1,1,1]);
    assert.deepEqual(r.top_profiles, [{ id: 1, name: 'Test', count: 3 }]);
    await pool.query(`TRUNCATE analytics_events;
      INSERT INTO specialists VALUES (2,'B'),(3,'C'),(4,'D');
      INSERT INTO analytics_events(event_type,specialist_id,anon_id)
        SELECT 'profile_view',id,'one-browser' FROM unnest(ARRAY[1,1,1,2,3,4]) AS id`);
    const {rows:[legacy]} = await drizzle(pool).execute(trafficStats(sql`true`,sql`true`));
    assert.equal(Number(legacy.unknown_views),6);
    assert.deepEqual((legacy.top_profiles as {count:number}[]).map(p=>p.count),[3,1,1,1]);
  } finally {
    await pool.end();
    execFileSync('pg_ctl', ['-D', data, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    rmSync(dir, { recursive: true, force: true });
  }
});
