import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import express from 'express';
import { cityStats, installSeo, installNoIndex, type SeoSource } from './seo';
import { CityPrices, matchPrice, plainHaircut } from "./city-prices";
import { cityCards, cityNoun, verifiedReviews } from '../shared/barber-cities';

const index = readFileSync('client/index.html', 'utf8');
const example = {
  activitySum: 0, id: 1, name: 'Али "А" </script><script>$&', city: 'Алматы', status: 'active', isActive: true,
  category: 'barber', trustedRating: 4.86, trustedReviewsCount: 12, validReviewCount: 40, lastReviewAt: new Date(),
  baseServiceName: 'Стрижка & <бритьё>', baseServicePrice: 5000, modified: '2026-12-01',
  phone: '70000000000', whatsapp: '71111111111', email: 'test@example.org', reviews: [{ comment: 'PRIVATE', rating: 1 }],
};
const rows = [example, { ...example, id: 2, name: 'Б' }, { ...example, id: 3, name: 'В', activitySum: Math.exp(-1 / 45) },
  { ...example, id: 4, isActive: false }, { ...example, id: 5, status: 'pending' },
  { ...example, id: 6, city: 'Астана' }, { ...example, id: 7, city: 'Астана' },
  { ...example, id: 8, city: 'Астана', category: 'doctor' }, { ...example, id: 9, status: 'blocked' }];
async function fixture(t: TestContext, overrides: Partial<SeoSource> = {}) {
  const app = express();
  installNoIndex(app);
  installSeo(app, index, {
    profile: async id => rows.find(r => r.id === id), entries: async () => rows,
    profiles: async () => rows, ...overrides,
  });
  app.use((_req, res) => res.send(index));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return (path: string, ua = "Mozilla/5.0") => fetch(`http://127.0.0.1:${address.port}${path}`, { headers: {"User-Agent": ua} });
}
function schema(html: string) {
  const match = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s);
  assert.ok(match);
  assert.ok(!match[1].includes('<'));
  return JSON.parse(match[1]);
}

test('home alone serves exact SEO and Open Graph metadata without client JS', async t => {
  const get = await fixture(t);
  const title = 'Rateus: рейтинг специалистов в Казахстане. Барберы, парикмахеры, мастера';
  const description = 'Отзывы клиентов и рейтинг проверенных специалистов в Алматы, Астане и Караганде: барберы, парикмахеры и другие мастера. Выберите по отзывам и запишитесь онлайн.';
  const res = await get('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  const head = html.split('</head>')[0];
  assert.ok(head.includes(`<title>${title}</title>`));
  assert.ok(head.includes(`<meta name="description" content="${description}">`));
  assert.ok(head.includes(`<meta property="og:title" content="${title}">`));
  assert.ok(head.includes(`<meta property="og:description" content="${description}">`));
  assert.ok(head.includes('<link rel="canonical" href="https://rateus.kz/">'));
  assert.equal(await (await get('/?utm_source=test')).text(), html);
  for (const path of ['/barbers/almaty', '/specialist/1', '/for-masters']) {
    const other = await (await get(path)).text();
    assert.ok(!other.includes(title) && !other.includes(description), path);
  }
});

test('profile escapes text and attributes, keeps SPA and exposes trusted aggregate only', async t => {
  const get = await fixture(t);
  const res = await get('/specialist/1?name=QUERY_SECRET');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-robots-tag'), null);
  const html = await res.text();
  assert.ok(html.includes('<div id="root"><main><h1>Али &quot;А&quot; &lt;/script&gt;&lt;script&gt;$&amp;</h1>'));
  assert.ok(html.includes('Стрижка &amp; &lt;бритьё&gt;'));
  assert.ok(html.includes('rel="canonical" href="https://rateus.kz/specialist/1"'));
  assert.match(html, /<title>.*барбер, Алматы: рейтинг и отзывы \| Rateus<\/title>/);
  assert.match(html, /src="\/src\/main.tsx"/);
  assert.match(html, /href="\/book\/1"/);
  assert.doesNotMatch(html, /QUERY_SECRET|<script>|PRIVATE|70000000000|71111111111|test@example.org|whatsapp/i);
  const data = schema(html);
  assert.equal(data.name, example.name);
  assert.deepEqual(data.aggregateRating, { '@type': 'AggregateRating', ratingValue: 4.9, reviewCount: 12 });
  assert.ok(!('review' in data || 'reviews' in data || 'telephone' in data));
});

test('no fabricated rating; city is escaped', async t => {
  const get = await fixture(t, { profile: async () => ({ ...example, city: '<b>город', trustedReviewsCount: 0, trustedRating: 0 }) });
  const html = await (await get('/specialist/1')).text();
  assert.match(html, /&lt;b&gt;город/);
  assert.equal(schema(html).aggregateRating, undefined);
  assert.doesNotMatch(html, /Рейтинг: 0|Проверенных отзывов: 0/);
  assert.equal(html.split('Новый профиль, отзывов пока нет.').length - 1, 3);
});

test('robots repeats every restriction for wildcard and named crawlers', async t => {
  const get = await fixture(t);
  const res = await get('/robots.txt');
  assert.match(res.headers.get('content-type')!, /^text\/plain/);
  const text = await res.text();
  assert.ok(text.includes('Sitemap: https://rateus.kz/sitemap.xml'));
  for (const bot of ['*','OAI-SearchBot','ChatGPT-User','Claude-SearchBot','Claude-User','PerplexityBot','Googlebot','Bingbot']) {
    const group = text.split('\n\n').find(g => g.startsWith(`User-agent: ${bot}\nAllow: /\n`));
    assert.ok(group, bot);
    for (const path of ['/api/','/admin','/admin-dashboard','/login','/reset-password','/r/','/review/','/reviews','/visit-confirm/','/claim/','/book/','/specialist-dashboard','/specialist-onboarding']) {
      assert.ok(group.split('\n').includes(`Disallow: ${path}`));
    }
  }
});

test('robots closes model-training crawlers completely', async t => {
  const get = await fixture(t);
  const text = await (await get('/robots.txt')).text();
  for (const bot of ['GPTBot','ClaudeBot','anthropic-ai','Google-Extended','CCBot','Bytespider','Applebot-Extended']) {
    assert.ok(text.split('\n\n').includes(`User-agent: ${bot}\nDisallow: /`), bot);
  }
});

test('sitemap includes only public profiles and qualified cities; cold requests share one read', async t => {
  let calls = 0;
  const get = await fixture(t, { entries: async () => { calls++; return rows; } });
  const [res] = await Promise.all([get('/sitemap.xml'), get('/sitemap.xml')]);
  assert.equal(calls, 1);
  assert.match(res.headers.get('content-type')!, /^application\/xml/);
  const xml = await res.text();
  assert.deepEqual([...xml.matchAll(/<loc>https:\/\/rateus\.kz([^<]+)<\/loc>/g)].map(m => m[1]),
    ['/', '/for-masters', '/how-trust-works', '/barbers/almaty', ...[1,2,3,6,7,8].map(id => `/specialist/${id}`)]);
  assert.match(xml, /<lastmod>2026-12-01<\/lastmod>/);
});

test('city uses feed activity and stable tie break, with cached HTML and minimum 3 barbers', async t => {
  let calls = 0;
  const get = await fixture(t, { profiles: async () => { calls++; return rows; } });
  const html = await (await get('/barbers/almaty')).text();
  assert.equal(await (await get('/barbers/almaty?x=abc')).text(), html);
  assert.doesNotMatch(html, /<style>|<script>|PRIVATE/);
  assert.ok(html.includes('<html lang="ru">'));
  const heading = 'Лучшие барберы в Алматы: рейтинг и отзывы клиентов';
  assert.ok(html.includes(`<title>${heading} | Rateus</title>`));
  assert.ok(html.includes(`<meta property="og:title" content="${heading} | Rateus">`));
  assert.ok(html.includes('<link rel="canonical" href="https://rateus.kz/barbers/almaty">'));
  assert.ok(html.includes(`<div id="root"><main><h1>${heading}</h1><p>Рейтинг основан на отзывах`));
  assert.match(html, /<ol><li>.*Рейтинг: 4\.9 из 5\. Проверенных отзывов: 12\.[\s\S]*<\/ol><\/main><\/div>/);
  assert.ok(html.includes('src="/src/main.tsx"'));
  assert.deepEqual([...html.matchAll(/href="\/specialist\/(\d+)"/g)].map(m => +m[1]), [3,1,2]);
  const data = schema(html);
  assert.equal(data['@type'], 'ItemList');
  assert.equal(data.itemListElement[0].url, 'https://rateus.kz/specialist/3');
  for (const slug of ['astana', 'karaganda', 'unknown']) {
    const res = await get(`/barbers/${slug}`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
  }
  assert.equal(calls, 1);
});

test('180-day cutoff affects discovery only, keeps new profiles and applies before city minimum', async t => {
  const now = Date.UTC(2026, 11, 22);
  t.mock.method(Date, 'now', () => now);
  const cutoff = now - 180 * 86400000;
  const stale = { ...example, id: 10, lastReviewAt: new Date(cutoff - 1) };
  const fresh = { ...example, id: 11, lastReviewAt: new Date(cutoff) };
  const empty = { ...example, id: 12, trustedReviewsCount: 0, trustedRating: 0, validReviewCount: 0, lastReviewAt: null };
  const list = [stale, fresh, empty, { ...fresh, id: 13 },
    ...[stale, fresh, empty].map(s => ({ ...s, city: 'Астана', id: s.id + 10 }))];
  const get = await fixture(t, {
    profiles: async () => list, entries: async () => list,
    profile: async id => list.find(s => s.id === id),
  });
  const xml = await (await get('/sitemap.xml')).text();
  assert.doesNotMatch(xml, /specialist\/(10|20)</);
  assert.ok(xml.includes('/barbers/almaty'));
  assert.ok(!xml.includes('/barbers/astana'));
  const city = await (await get('/barbers/almaty')).text();
  assert.ok(!city.includes('/specialist/10'));
  assert.equal(schema(city).numberOfItems, 3);
  assert.ok(city.includes('Новый профиль, отзывов пока нет.'));
  assert.ok(!city.includes('Рейтинг: 0.0'));
  assert.deepEqual(await (await get('/api/barbers/almaty/stats')).json(), {
    barberIds: [11, 13, 12], barbersCount: 3, reviewsTotal: 24, price: null,
  });
  assert.ok(!city.includes('Цена мужской стрижки'));
  for (const id of [11, 12, 13]) {
    assert.ok(xml.includes(`/specialist/${id}<`));
    assert.ok(city.includes(`href="/specialist/${id}"`));
  }
  assert.equal((await get('/barbers/astana')).status, 404);
  const profile = await get('/specialist/10');
  assert.equal(profile.status, 200);
  assert.equal(profile.headers.get('x-robots-tag'), null);
  assert.equal(schema(await profile.text()).url, 'https://rateus.kz/specialist/10');
});

test('city prices require five plain haircuts and use a rounded median, not an average', () => {
  const haircut = (baseServicePrice: number, baseServiceName = 'Стрижка') =>
    ({ baseServiceName, baseServicePrice, trustedReviewsCount: 1 });
  const list = [haircut(6000), haircut(7000), haircut(8050), haircut(11000, ' мужская  СТРИЖКА '),
    ...['Борода', 'Стрижка бороды', 'Детская стрижка', 'Стрижка + борода', 'Камуфляж',
      'Базовая стрижка + борода', 'Стрижка мужская/женская', 'Д-е косы'].map(name => haircut(300, name)),
    haircut(0), haircut(-1)];
  assert.equal(cityStats(list).price, null);
  list.push(haircut(9000));
  assert.deepEqual(cityStats(list).price, { p10: 6000, p90: 11000, median: 8100 });
  assert.deepEqual(cityStats([...list, haircut(7900)]).price, { p10: 6000, p90: 11000, median: 8000 });
  assert.deepEqual([1, 2, 5, 11, 21].map(n => cityNoun(n, 'барбер')), ['барбер','барбера','барберов','барберов','барбер']);
  assert.deepEqual([1, 2, 5, 12].map(n => cityNoun(n, 'отзыв')), ['отзыв','отзыва','отзывов','отзывов']);
});

test('city HTML, descriptions and client share the same cached stats', async t => {
  let reads = 0;
  const get = await fixture(t, { profiles: async () => {
    reads++;
    return [6000, 7000, 8000, 9500, 11000].map((baseServicePrice, i) => ({
      ...example, id: i + 1, baseServiceName: 'Мужская стрижка', baseServicePrice,
    }));
  } });
  const html = await (await get('/barbers/almaty')).text();
  assert.ok(html.includes('В Алматы 5 барберов, всего 60 проверенных отзывов. Цена мужской стрижки по прайсам мастеров: медиана 8 000 ₸, от 6 000 до 11 000 ₸.'));
  for (const key of ['name="description"', 'property="og:description"']) {
    const text = html.split(`<meta ${key} content="`)[1].split('"')[0];
    assert.ok(text.includes('5 барберов') && text.includes('8 000 ₸') && text.includes('от 6 000 до 11 000 ₸') && text.length < 160);
  }
  assert.deepEqual(await (await get('/api/barbers/almaty/stats')).json(), {
    barberIds: [1, 2, 3, 4, 5], barbersCount: 5, reviewsTotal: 60, price: { median: 8000, p10: 6000, p90: 11000 },
  });
  assert.equal(reads, 1);
});

test('private routes are noindex, nofollow; public routes unaffected', async t => {
  const get = await fixture(t);
  for (const path of ['/api/test','/r/x','/review/x','/reviews','/visit-confirm/x','/claim/x','/book/1','/admin','/admin-dashboard','/login','/reset-password','/specialist-dashboard','/specialist-onboarding']) {
    assert.equal((await get(path)).headers.get('x-robots-tag'), 'noindex, nofollow', path);
  }
  for (const path of ['/', '/specialists', '/how-trust-works']) assert.equal((await get(path)).headers.get('x-robots-tag'), null);
});

test('hidden, pending, blocked, missing and invalid ids return unmodified SPA with 404 noindex', async t => {
  const get = await fixture(t);
  for (const id of [4,5,9,99,'abc']) {
    const res = await get(`/specialist/${id}`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    assert.equal(await res.text(), index);
  }
});

test('verified review labels use Russian one, few and many forms including teens', () => {
  for (const n of [1, 21, 751]) assert.equal(verifiedReviews(n), 'проверенный отзыв');
  for (const n of [2, 3, 4, 22, 104]) assert.equal(verifiedReviews(n), 'проверенных отзыва');
  for (const n of [0, 5, 11, 12, 13, 14, 115]) assert.equal(verifiedReviews(n), 'проверенных отзывов');
});

test('nearest-rank percentiles round to 100 and exclude outliers; only plain haircuts count', () => {
  const names = ['Стрижка мужская', 'классическая мужская стрижка', 'Стрижка (мужская)', 'Мужская стрижка.  ', 'Стрижка!'];
  const rows = [100, 6049, 7000, 8000, 8100, 9000, 9200, 10000, 11000, 11750, 25000].map((baseServicePrice, i) =>
    ({ baseServicePrice, baseServiceName: names[i % names.length], trustedReviewsCount: 1 }));
  for (const baseServiceName of ['ТОП-барбер стрижка', 'Мужская стрижка + укладка', 'Стрижка + камуфляж', 'Стрижка мужская + борода', 'Стрижка (детская)']) {
    rows.push({baseServicePrice: 50000, baseServiceName, trustedReviewsCount: 1});
  }
  assert.deepEqual(cityStats(rows).price, {p10: 6000, p90: 11800, median: 9000});
});

test('city snapshot drives the same cards and HTML including new profiles, without stale rows or 50-card truncation', async t => {
  const list = Array.from({length: 52}, (_, i) => ({ ...example, id: i + 1,
    lastReviewAt: i === 0 ? new Date(0) : i === 1 ? null : new Date(), trustedReviewsCount: i === 1 ? 0 : 10 }));
  const get = await fixture(t, { profiles: async () => list });
  const data = await (await get('/api/barbers/almaty/stats')).json();
  const cards = cityCards(list, data.barberIds);
  assert.equal(data.barbersCount, 51);
  assert.equal(cards.length, data.barbersCount);
  assert.equal(cards[0].id, 2);
  const html = await (await get('/barbers/almaty')).text();
  assert.deepEqual([...html.matchAll(/href="\/specialist\/(\d+)"/g)].map(m => +m[1]), data.barberIds);
});

const service = (priceMin: number, title = 'Мужская стрижка', priceMax = priceMin) => ({ title, priceMin, priceMax });

test('plain haircut whitelist rejects extras and conflicting price lists', () => {
  for (const name of ['Базовая стрижка.', ' МУЖСКАЯ  СТРИЖКА! ', 'Стрижка', 'Стрижка мужская',
    'Классическая мужская стрижка', 'Мужская классическая стрижка', 'Стрижка (мужская)']) assert.ok(plainHaircut(name));
  for (const title of ['Стрижка + борода', 'Стрижка и укладка', 'Комбо', 'Детская стрижка', 'Стрижка kids',
    'Стрижка женская', 'ТОП стрижка', 'Стрижка premium', 'Стрижка + камуфляж', 'Beard']) {
    assert.equal(matchPrice([service(9000, title)]), 'no-match');
  }
  assert.equal(matchPrice([]), 'no-match');
  assert.equal(matchPrice([service(9000), service(9000, 'Стрижка')]), 9000);
  assert.equal(matchPrice([service(9000), service(9500)]), 'ambiguous');
  assert.equal(matchPrice([service(9000, 'Стрижка', 9500)]), 'ambiguous');
});

test('background refresh never mutates profiles, limits concurrency, retries and retains last good value on failure', async () => {
  const prices = new CityPrices();
  const list = Array.from({ length: 7 }, (_, i) => Object.freeze({ altegioCompanyId: 1, altegioStaffId: i + 1,
    baseServiceName: i ? null : 'Базовая стрижка', baseServicePrice: i ? null : 6000 }));
  let active = 0, peak = 0, calls = 0;
  await prices.refresh(list, async (_, staff) => {
    assert.notEqual(staff, 1);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return [service(8000)];
  });
  assert.equal(peak, 3);
  assert.equal(prices.get({ ...list[1], baseServiceName: 'Стрижка', baseServicePrice: 5500 }), 5500);
  assert.equal(await prices.refresh(list, async (_, staff) => {
    if (staff === 2) { calls++; throw new Error('timeout'); }
    return staff === 3 ? [] : [service(9100)];
  }), 1);
  assert.equal(calls, 2);
  assert.deepEqual(list.map(row => prices.get(row)), [6000, 8000, null, 9100, 9100, 9100, 9100]);
});

test('Karaganda: manual-only during warmup, zero reviews included, stale excluded, same six cards and bot entries', {timeout: 5000}, async t => {
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const list = Array.from({length: 7}, (_, i) => Object.freeze({ ...example, city: 'Караганда', id: i + 1,
    lastReviewAt: i === 6 ? new Date(0) : i === 5 ? null : new Date(), trustedReviewsCount: i === 5 ? 0 : 1,
    altegioCompanyId: 10, altegioStaffId: i + 1, baseServiceName: i < 4 ? 'Стрижка' : null, baseServicePrice: i < 4 ? 8000 : null }));
  const calls: number[] = [];
  const get = await fixture(t, { profiles: async () => list, profile: async () => list[4], readServices: async (_, staff) => {
    calls.push(staff); await delayed; return [service(9000)];
  } });
  const stats = async () => (await get('/api/barbers/karaganda/stats')).json();
  assert.equal((await stats()).price, null);
  const path = '/barbers/karaganda';
  assert.doesNotMatch(await (await get(path)).text(), /по прайсам/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  const result = await stats();
  assert.deepEqual(calls.sort(), [5, 6]);
  assert.deepEqual(result.price, {median: 8000, p10: 8000, p90: 9000});
  assert.equal(result.reviewsTotal, 5);
  assert.equal(result.barbersCount, 6);
  assert.deepEqual(cityCards(list, result.barberIds).map(s => s.id), [1,2,3,4,5,6]);
  const html = await (await get(path)).text();
  assert.equal(schema(html).numberOfItems, 6);
  assert.match(html, /В Караганде 6 барберов, всего 5 проверенных отзывов\. Цена мужской стрижки по прайсам мастеров/);
  assert.ok(html.includes('Новый профиль, отзывов пока нет.'));
  assert.doesNotMatch(await (await get('/specialist/5')).text(), /Услуги и цены|9 000/);
});

test('one startup read serves all cities and cards; hourly refresh coalesces and keeps old snapshot on failure', async t => {
  let tick!: () => Promise<void>;
  t.mock.method(globalThis, 'setInterval', (fn: typeof tick, ms: number) => {
    assert.equal(ms, 3600000);
    tick = fn;
    return {unref() {}};
  });
  let reads = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const get = await fixture(t, { profiles: async () => {
    if (++reads === 2) { await gate; throw new Error('offline'); }
    return reads === 1 ? rows : [...rows, {...example, id: 24}];
  } });
  assert.equal(reads, 1);
  const request = () => get('/api/barbers/almaty/stats?cards=1').then(r => r.json());
  const start = await request();
  assert.deepEqual(start.cards.map((s: { id: number }) => s.id), start.barberIds);
  assert.doesNotMatch(JSON.stringify(start.cards), /activitySum|altegioStaffId|PRIVATE|email/);
  await Promise.all([get('/barbers/almaty'), get('/api/barbers/astana/stats'), get('/barbers/karaganda'), request()]);
  assert.equal(reads, 1);
  const slow = tick();
  assert.equal(tick(), slow);
  assert.equal(reads, 2);
  assert.deepEqual(await request(), start);
  release();
  await slow;
  assert.deepEqual(await request(), start);
  await tick();
  assert.equal((await request()).barbersCount, 4);
  assert.equal(reads, 3);
});

test('raw Drizzle timestamps, numeric strings, nullable fields and unavailable price lists do not break city rendering', async t => {
  const date = new Date();
  const list = rows.slice(0, 3).map((r, i) => ({ ...r, district: null, bio: null,
    lastReviewAt: [date.toISOString(), date, null][i], baseServiceName: null, baseServicePrice: null,
    trustedRating: i === 2 ? '0' : '4.86', trustedReviewsCount: i === 2 ? '0' : '12',
    validReviewCount: i === 2 ? '0' : '12', activitySum: '1.25', altegioStaffId: i ? null : 1, altegioCompanyId: 2,
  }));
  const get = await fixture(t, { profiles: async () => list as unknown as Awaited<ReturnType<SeoSource['profiles']>>,
    readServices: async () => { throw new Error('Altegio unavailable'); } });
  const stats = await (await get('/api/barbers/almaty/stats?cards=1')).json();
  assert.equal(stats.reviewsTotal, 24);
  assert.equal(stats.price, null);
  assert.deepEqual(stats.cards.map((c: {lastReviewAt: string | null}) => c.lastReviewAt), [date.toISOString(), date.toISOString(), null]);
  assert.match(await (await get('/barbers/almaty','Googlebot')).text(), /Новый профиль, отзывов пока нет/);
});

test('cold snapshot retries at 30/60/120/240/300 seconds then stops after success', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now: Date.now()});
  const log = t.mock.method(console, 'error', () => {});
  let reads = 0;
  const get = await fixture(t, { profiles: async () => {
    if (++reads < 7) throw Object.assign(new Error('pool offline'), { rows: ['PRIVATE'] });
    return rows;
  } });
  for (const seconds of [30,60,120,240,300,300]) {
    const before = reads;
    t.mock.timers.tick(seconds * 1000 - 1);
    assert.equal(reads, before);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, before + 1);
  }
  assert.equal(reads, 7);
  const msg = log.mock.calls[0].arguments.join(' ');
  assert.match(msg, /\[city-snapshot\] refresh failed Error: pool offline\n\s+at/);
  assert.doesNotMatch(msg, /PRIVATE/);
  t.mock.timers.tick(300_000);
  assert.equal(reads, 7);
  t.mock.timers.reset();
  assert.match(await (await get('/barbers/almaty')).text(), /ItemList/);
});

test('cold requests are throttled and coalesced; SPA for humans, retry for bots', async t => {
  let now = Date.now(), reads = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'error', () => {});
  const offline = async () => { throw new Error('offline'); };
  const get = await fixture(t, { profiles: async () => ++reads === 1 ? offline() : rows,
    profile: offline, entries: offline });
  for (const path of ['/barbers/almaty','/barbers/astana','/barbers/karaganda','/specialist/1','/sitemap.xml']) {
    const human = await get(path);
    assert.equal(human.status, 200);
    assert.equal(await human.text(), index);
    for (const bot of ['Googlebot/2.1','bingbot','GPTBot','OAI-SearchBot','ClaudeBot','Claude-SearchBot','PerplexityBot']) {
      const response = await get(path, bot);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('retry-after'), '60');
    }
  }
  assert.equal((await get('/api/barbers/almaty/stats?cards=1')).status, 503);
  assert.equal(reads, 1);
  now += 30_000;
  const [page, stats] = await Promise.all([get('/barbers/almaty'),get('/api/barbers/almaty/stats')]);
  assert.equal(reads, 2);
  assert.match(await page.text(), /ItemList/);
  assert.equal((await stats.json()).barbersCount, 3);
});

test('city totals use lifetime trust, captions only above 50 and JSON-LD uses window size', async t => {
  const list = [75, 50, 12].map((n,i) => ({ ...example, id:i+1, trustedReviewsCount:Math.min(n,50), trustedReviewsTotal:n }));
  const get = await fixture(t, { profiles: async () => list, profile: async id => list[id-1] });
  const stats = await (await get('/api/barbers/almaty/stats?cards=1')).json();
  assert.equal(stats.reviewsTotal,137);
  assert.equal(stats.cards.find((s: {id:number}) => s.id === 1).trustedReviewsTotal,75);
  const city = await (await get('/barbers/almaty')).text();
  const profile = await (await get('/specialist/1')).text();
  for (const html of [city,profile]) {
    assert.ok(html.includes('Рейтинг: 4.9 из 5 по последним 50 отзывам. Проверенных отзывов всего: 75.'));
  }
  assert.match(city,/всего 137 проверенных отзывов/);
  assert.deepEqual(schema(profile).aggregateRating, {'@type':'AggregateRating',ratingValue:4.9,reviewCount:50});
  for (const id of [2,3]) assert.doesNotMatch(await (await get(`/specialist/${id}`)).text(),/по последним/);
});
