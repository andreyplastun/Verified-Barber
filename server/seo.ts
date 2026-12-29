import { RATING_WINDOW, ratingCaption } from '../shared/rating-window';
import type { Express, Response } from 'express';
import { sql } from 'drizzle-orm';
import { categoryLabels } from '../shared/schema';
import { barberCities as cities, cityNoun, verifiedReviews, formatAmount, type CityStats, type CitySnapshot, type CityCard } from '../shared/barber-cities';
import { SPECIALIST_CITIES } from './master-access/service';
import { HALF_LIFE_TAU_DAYS, LOOKBACK_DAYS, trustedReviews, latestTrustedSql, rankCityFeed } from './feed-ranking';

import { CityPrices, type PriceSource, type ReadServices } from './city-prices';

export const STALE_AFTER_DAYS = 180;
type ReviewDate = { lastReviewAt: Date | string | null };
function searchEligible({ lastReviewAt }: ReviewDate) {
  return lastReviewAt == null || new Date(lastReviewAt).getTime() >= Date.now() - STALE_AFTER_DAYS * 86400000;
}

const origin = 'https://rateus.kz';
// Search and user-triggered agents may read the public showcase and send people to Rateus.
const bots = ['*', 'OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User',
  'PerplexityBot', 'Googlebot', 'Bingbot'];
// Crawlers that collect data to train models are closed entirely.
export const trainingBots = ['GPTBot', 'ClaudeBot', 'anthropic-ai', 'Google-Extended', 'CCBot',
  'Bytespider', 'Applebot-Extended', 'Meta-ExternalAgent', 'cohere-ai', 'Diffbot'];
const closed = ['/api/', '/admin', '/admin-dashboard', '/login', '/reset-password', '/r/',
  '/review/', '/reviews', '/visit-confirm/', '/claim/', '/book/', '/specialist-dashboard', '/specialist-onboarding'];
// Named agents do not inherit the wildcard group's restrictions.
export const robots = [
  ...bots.map(bot => [`User-agent: ${bot}`, 'Allow: /', ...closed.map(path => `Disallow: ${path}`)].join('\n')),
  ...trainingBots.map(bot => `User-agent: ${bot}\nDisallow: /`),
].join('\n\n') + `\n\nSitemap: ${origin}/sitemap.xml\n`;

export function installNoIndex(app: Express) {
  app.use((req, res, next) => {
    const path = req.path.toLowerCase();
    if (closed.some(prefix => path.startsWith(prefix) || `${path}/` === prefix)) {
      res.set('X-Robots-Tag', 'noindex, nofollow');
    }
    next();
  });
}

type City = typeof cities[number];
type Listing = { id: number; city: string; category: string; status: string; isActive: boolean };
type Profile = Listing & { name: string; trustedRating: number; trustedReviewsCount: number; trustedReviewsTotal?: number; validReviewCount: number };
type Detail = Profile & { baseServiceName: string | null; baseServicePrice: number | null };
type Entry = Listing & ReviewDate & { modified: string | null };
type CityRow = Detail & ReviewDate & PriceSource & { activitySum: number } &
  Partial<Omit<CityCard, keyof Detail | 'lastReviewAt'>>;
export type SeoSource = {
  profile(id: number): Promise<Detail | undefined>;
  entries(): Promise<Entry[]>;
  profiles(): Promise<CityRow[]>;
  readServices?: ReadServices;
};
export function publicProfile(s: Pick<Listing, 'status' | 'isActive'>) {
  return s.status === 'active' && s.isActive === true;
}

// Only project fields needed for each document. No API calls or lazy review finalization.
export function seoSource(db: typeof import('./db').db): SeoSource {
  const listing = sql`s.id, s.city, s.category, s.status, s.is_active AS "isActive"`;
  const profile = sql`${listing}, s.name, s.trusted_rating AS "trustedRating",
    s.trusted_reviews_count AS "trustedReviewsCount", s.trusted_reviews_total AS "trustedReviewsTotal", s.valid_review_count AS "validReviewCount"`;
  const visible = sql`s.status = 'active' AND s.is_active`;
  return {
    async profile(id) {
      const result = await db.execute<Detail>(sql`SELECT ${profile}, s.base_service_name AS "baseServiceName",
        s.base_service_price AS "baseServicePrice" FROM specialists s WHERE s.id = ${id} AND ${visible}`);
      return result.rows[0];
    },
    async entries() {
      return (await db.execute<Entry>(sql`SELECT ${listing}, t."lastReviewAt",
        to_char(greatest(s.work_location_updated_at, s.booking_linked_at, r.latest), 'YYYY-MM-DD') AS modified
        FROM specialists s LEFT JOIN (
          SELECT specialist_id, max(created_at) AS latest FROM reviews
          WHERE is_finalized AND publish_review AND NOT is_private GROUP BY specialist_id
        ) r ON r.specialist_id = s.id
        LEFT JOIN (${latestTrustedSql()}) t ON t.specialist_id = s.id
        WHERE ${visible} ORDER BY s.id`)).rows;
    },
    async readServices(company, staff) {
      const { fetchBookableServices } = await import('./altegio');
      return fetchBookableServices(company, staff);
    },
    async profiles() {
      // One grouped pass for the selected barbers, not a row per review.
      const result = await db.execute<CityRow>(sql`
        WITH candidates AS (
          SELECT s.id FROM specialists s WHERE ${visible} AND s.category = 'barber'
          AND s.city IN (${sql.join(SPECIALIST_CITIES.map(c => sql`${c}`), sql`, `)})
        ), activity AS (
          SELECT r.specialist_id, max(r.created_at) AS latest,
            sum(exp(-((extract(epoch FROM (now() - r.created_at)) / 86400.0)::float8)
              / ${HALF_LIFE_TAU_DAYS}::float8)) FILTER (
                WHERE r.created_at >= now() - ${LOOKBACK_DAYS} * interval '24 hours') AS weight
          ${trustedReviews} AND r.specialist_id IN (SELECT id FROM candidates)
          GROUP BY r.specialist_id
        )
        SELECT s.id, s.city, s.name, s.trusted_rating AS "trustedRating",
          s.trusted_reviews_count AS "trustedReviewsCount", s.trusted_reviews_total AS "trustedReviewsTotal", s.valid_review_count AS "validReviewCount",
          a.latest AS "lastReviewAt", coalesce(a.weight, 0) AS "activitySum",
          s.altegio_company_id AS "altegioCompanyId", s.altegio_staff_id AS "altegioStaffId",
          s.base_service_name AS "baseServiceName", s.base_service_price AS "baseServicePrice",
          s.specialty, s.bio, s.image_url AS "imageUrl", s.review_count AS "reviewCount",
          s.subcategory, s.district, s.work_lat AS "workLat", s.work_lng AS "workLng",
          s.booking_url AS "bookingUrl", s.instagram,
          (s.booking_location_id > 0 AND s.booking_staff_id > 0) IS TRUE AS "canBookInApp",
          coalesce(nullif(trim(s.whatsapp), ''), s.phone) AS whatsapp
        FROM candidates c JOIN specialists s ON s.id = c.id
        LEFT JOIN activity a ON a.specialist_id = c.id
        WHERE a.latest IS NULL OR a.latest >= now() - ${STALE_AFTER_DAYS} * interval '24 hours'`);
      return result.rows.map(row => ({ ...row, category: 'barber', status: 'active', isActive: true }));
    },
  };
}

function esc(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function barbers<T extends Listing>(rows: T[], city: City) {
  return rows.filter(s => s.city === city.name && s.category === 'barber' && publicProfile(s));
}
function sitemap(rows: Entry[]) {
  const url = (path: string, date?: string | null) => `<url><loc>${origin}${esc(path)}</loc>${date ? `<lastmod>${esc(date)}</lastmod>` : ''}</url>`;
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    url('/'), url('/for-masters'), url('/how-trust-works'),
    ...cities.filter(c => barbers(rows, c).length >= 3).map(c => url(`/barbers/${c.slug}`)),
    ...rows.filter(publicProfile).map(s => url(`/specialist/${s.id}`, s.modified)), '</urlset>'].join('\n');
}
export function homeHtml(index: string) {
  const title = 'Rateus: рейтинг специалистов в Казахстане. Барберы, парикмахеры, мастера';
  const description = 'Отзывы клиентов и рейтинг проверенных специалистов в Алматы, Астане и Караганде: барберы, парикмахеры и другие мастера. Выберите по отзывам и запишитесь онлайн.';
  return index.replace('</head>', () => `<title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}">
    <link rel="canonical" href="${origin}/">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:url" content="${origin}/">
    <meta property="og:type" content="website">
  </head>`);
}
function head(title: string, description: string, path: string, schema: object) {
  const canonical = origin + path;
  const json = JSON.stringify({ '@context': 'https://schema.org', ...schema }).replaceAll('<', '\\u003c');
  return `<title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}">
    <link rel="canonical" href="${esc(canonical)}">
    <meta property="og:type" content="${'itemListElement' in schema ? 'website' : 'profile'}">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:url" content="${esc(canonical)}">
    <meta property="og:site_name" content="Rateus">
    <script type="application/ld+json">${json}</script>`;
}
function rating(s: Profile) {
  if (s.trustedReviewsCount === 0) return 'Новый профиль, отзывов пока нет.';
  if (s.trustedReviewsTotal && s.trustedReviewsTotal > RATING_WINDOW) {
    return `Рейтинг: ${s.trustedRating.toFixed(1)} из 5 ${ratingCaption}. Проверенных отзывов всего: ${s.trustedReviewsTotal}.`;
  }
  return `Рейтинг: ${s.trustedRating.toFixed(1)} из 5. Проверенных отзывов: ${s.trustedReviewsCount}.`;
}
export function profileHtml(index: string, s: Detail) {
  const path = `/specialist/${s.id}`;
  const job = categoryLabels[s.category]?.toLowerCase() || 'специалист';
  const title = `${s.name} — ${job}, ${s.city}: рейтинг и отзывы | Rateus`;
  const description = `${s.name}, ${s.city}. ${rating(s)} Посмотрите профиль мастера и выберите время для записи.`;
  const meta = head(title, description, path, {
    '@type': 'Person', name: s.name, jobTitle: job, url: origin + path,
    ...(s.trustedReviewsCount > 0 && s.trustedRating > 0 && { aggregateRating: {
      '@type': 'AggregateRating', ratingValue: Number(s.trustedRating.toFixed(1)), reviewCount: s.trustedReviewsCount,
    } }),
  });
  const service = s.baseServiceName && s.baseServicePrice
    ? `<h2>Услуги и цены</h2><p>${esc(s.baseServiceName)} — ${s.baseServicePrice.toLocaleString('ru-RU')} ₸</p>` : '';
  const body = `<main><h1>${esc(s.name)}</h1><p>${esc(job)}, ${esc(s.city)}</p><p>${rating(s)}</p>${service}
    <a href="/book/${s.id}">Записаться</a></main>`;
  return spaHtml(index, meta, body);
}

// Both profiles and city feeds keep their readable HTML until React mounts.
function spaHtml(index: string, meta: string, body: string) {
  return index.replace('<html lang="en">', '<html lang="ru">')
    .replace('</head>', () => `${meta}</head>`)
    .replace('<div id="root"></div>', () => `<div id="root">${body}</div>`);
}

export function cityStats(list: (PriceSource & { trustedReviewsCount: number; trustedReviewsTotal?: number })[], cache = new CityPrices()): CityStats {
  const prices: number[] = [];
  let reviewsTotal = 0;
  for (const s of list) {
    reviewsTotal += s.trustedReviewsTotal ?? s.trustedReviewsCount;
    const price = cache.get(s);
    if (price !== null) prices.push(price);
  }
  prices.sort((a, b) => a - b);
  const n = prices.length;
  if (n < 5) return { barbersCount: list.length, reviewsTotal, price: null };
  const middle = Math.floor(n / 2);
  const median = n % 2 ? prices[middle] : (prices[middle - 1] + prices[middle]) / 2;
  const percentile = (p: number) => Math.round(prices[Math.ceil(n * p / 100) - 1] / 100) * 100;
  return { barbersCount: list.length, reviewsTotal, price: {
    median: Math.round(median / 100) * 100, p10: percentile(10), p90: percentile(90),
  } };
}

function cityHtml(index: string, city: City, profiles: Profile[], stats: CityStats) {
  const heading = `Лучшие барберы ${city.where}: рейтинг и отзывы клиентов`;
  const intro = 'Рейтинг основан на отзывах после проверенных визитов. Сравните оценки и откройте профиль барбера, чтобы записаться.';
  const { barbersCount, reviewsTotal, price } = stats;
  const counts = `${city.where[0].toUpperCase()}${city.where.slice(1)} ${barbersCount} ${cityNoun(barbersCount, 'барбер')}, всего ${reviewsTotal} ${verifiedReviews(reviewsTotal)}.`;
  const range = price && `от ${formatAmount(price.p10)} до ${formatAmount(price.p90)} ₸`;
  const sentence = counts + (price ? ` Цена мужской стрижки по прайсам мастеров: медиана ${formatAmount(price.median)} ₸, ${range}.` : '');
  const description = counts + (price ? ` Мужская стрижка: ${range}, медиана ${formatAmount(price.median)} ₸.` : '') + ' Сравните рейтинги и запишитесь онлайн.';
  const meta = head(`${heading} | Rateus`, description, `/barbers/${city.slug}`, {
    '@type': 'ItemList', name: heading, numberOfItems: profiles.length,
    itemListElement: profiles.map((s, i) => ({ '@type': 'ListItem', position: i + 1, name: s.name, url: `${origin}/specialist/${s.id}` })),
  });
  const items = profiles.map(s => `<li><a href="/specialist/${s.id}">${esc(s.name)}</a><br>${rating(s)}</li>`).join('\n');
  return spaHtml(index, meta, `<main><h1>${esc(heading)}</h1><p>${intro}</p><p>${esc(sentence)}</p><ol>${items}</ol></main>`);
}

// Coalesce simultaneous cold requests; never cache a failed read.
function cached<T>(ttl: number, load: () => Promise<T>) {
  let until = 0, value: Promise<T> | undefined;
  return () => {
    if (!value || Date.now() >= until) {
      until = Date.now() + ttl;
      value = load().catch(error => { value = undefined; throw error; });
    }
    return value;
  };
}
const HOUR = 60 * 60 * 1000;

// Drizzle's raw node-postgres queries return timestamp columns as text,
// even when the db.execute<T> type parameter declares a Date.
function normalizeCityRow(row: CityRow) {
  return {
    ...row,
    lastReviewAt: row.lastReviewAt == null ? null : new Date(row.lastReviewAt),
    activitySum: Number(row.activitySum ?? 0),
    trustedRating: Number(row.trustedRating ?? 0),
    trustedReviewsTotal: Number(row.trustedReviewsTotal ?? row.trustedReviewsCount ?? 0),
    trustedReviewsCount: Number(row.trustedReviewsCount ?? 0),
    validReviewCount: Number(row.validReviewCount ?? 0),
    reviewCount: Number(row.reviewCount ?? 0),
    baseServicePrice: row.baseServicePrice == null ? null : Number(row.baseServicePrice),
  };
}
type NormalizedRow = ReturnType<typeof normalizeCityRow>;

function publicCard(s: NormalizedRow): CityCard {
  return {
    id: s.id, name: s.name, city: s.city, category: 'barber', specialty: s.specialty ?? '',
    bio: s.bio ?? '', imageUrl: s.imageUrl ?? '', reviewCount: s.reviewCount ?? 0,
    trustedRating: s.trustedRating, trustedReviewsCount: s.trustedReviewsCount, trustedReviewsTotal: s.trustedReviewsTotal,
    validReviewCount: s.validReviewCount, lastReviewAt: s.lastReviewAt?.toISOString() ?? null,
    subcategory: s.subcategory ?? null, district: s.district ?? null,
    workLat: s.workLat ?? null, workLng: s.workLng ?? null,
    baseServiceName: s.baseServiceName, baseServicePrice: s.baseServicePrice,
    canBookInApp: !!(s.canBookInApp || (s.altegioCompanyId && s.altegioStaffId)),
    bookingUrl: s.bookingUrl ?? null, whatsapp: s.whatsapp ?? null, instagram: s.instagram ?? null,
  };
}

export function installCityStats(app: Express, source: SeoSource, index?: string) {
  const prices = new CityPrices();
  type Page = { stats: CitySnapshot; cards: CityCard[]; districts: string[]; html?: string };
  let snapshot: Map<string, Page> | undefined;
  let listed: NormalizedRow[] = [];
  function render(rows: NormalizedRow[]) {
    const result = new Map<string, Page>();
    const districts = [...new Set(rows.flatMap(row => row.district ? [row.district] : []))];
    for (const city of cities) {
      const list = barbers(rows, city);
      if (list.length < 3) continue;
      const stats = { ...cityStats(list, prices), barberIds: list.map(s => s.id) };
      result.set(city.slug, { stats, cards: list.map(publicCard), districts,
        html: index && cityHtml(index, city, list, stats) });
    }
    return result;
  }

  // The daily price job never reads Postgres or blocks the hourly snapshot.
  let priceJobStarted = false;
  async function refreshPrices(read: ReadServices) {
    try {
      const failures = await prices.refresh(listed, read);
      snapshot = render(listed);
      if (failures) console.warn(`[city-prices] ${failures} price lists unavailable`);
    } catch {
      console.warn('[city-prices] Refresh failed; retaining previous prices');
    } finally {
      setTimeout(() => void refreshPrices(read), 24 * HOUR).unref();
    }
  }

  // Only a cold cache can trigger extra reads. All callers share one attempt.
  const retryMin = 30_000;
  let delay = retryMin, lastAttempt = -Infinity;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  function refresh() {
    if (pending) return pending;
    if (!snapshot && Date.now() - lastAttempt < retryMin) return;
    clearTimeout(retry);
    lastAttempt = Date.now();
    pending = (async () => {
      const rows = (await source.profiles()).map(normalizeCityRow);
      const ranked = rankCityFeed(rows.filter(s => publicProfile(s) && searchEligible(s)));
      const next = render(ranked);
      const ids = new Set([...next.values()].flatMap(page => page.stats.barberIds));
      listed = ranked.filter(row => ids.has(row.id));
      snapshot = next;
      if (source.readServices && !priceJobStarted) {
        priceJobStarted = true;
        void refreshPrices(source.readServices);
      }
    })().catch((failure: unknown) => {
      // Avoid dumping driver fields (query, params, rows) into the logs.
      const cause = failure instanceof Error && failure.cause instanceof Error ? failure.cause : failure;
      const error = cause instanceof Error ? cause.stack ?? cause.message : 'Unknown refresh error';
      console.error('[city-snapshot] refresh failed', error);
      if (!snapshot) {
        retry = setTimeout(refresh, delay);
        retry.unref();
        delay = Math.min(delay * 2, 300_000);
      }
    }).finally(() => { pending = undefined; });
    return pending;
  }
  void refresh();
  setInterval(refresh, HOUR).unref();
  const pages = async () => {
    if (!snapshot) await refresh();
    if (!snapshot) throw new Error('City snapshot unavailable');
    return snapshot;
  };
  app.get('/api/barbers/:city/stats', async (req, res) => {
    if (!cities.some(c => c.slug === req.params.city)) return res.status(404).json(null);
    try {
      const page = (await pages()).get(req.params.city);
      if (page && req.query.cards === '1') {
        return res.json({ ...page.stats, cards: page.cards, districts: page.districts });
      }
      res.json(page?.stats ?? null);
    } catch { res.status(503).json(null); }
  });
  return pages;
}
export function installSeo(app: Express, index: string, source: SeoSource) {
  const home = homeHtml(index);
  app.get('/', (_req, res) => res.type('html').send(home));
  const xml = cached(3600000, async () => sitemap((await source.entries()).filter(searchEligible)));
  const pages = installCityStats(app, source, index);
  const missing = (res: Response) => res.status(404).set('X-Robots-Tag', 'noindex').type('html').send(index);
  const unavailable = (res: Response) => {
    res.vary('User-Agent').set('Cache-Control', 'no-store');
    const ua = res.req.get('user-agent')?.toLowerCase() ?? '';
    const crawler = [...bots.slice(1), ...trainingBots].some(bot => ua.includes(bot.toLowerCase())) ||
      /perplexity-user|google-inspectiontool|googleother|applebot|yandexbot|duckduckbot|baiduspider|facebookexternalhit|twitterbot/i.test(ua);
    if (!crawler) return res.status(200).type('html').send(index);
    return res.status(503).set('Retry-After', '60').type('text').send('Сервис временно недоступен');
  };
  app.get('/robots.txt', (_req, res) => res.type('text/plain').send(robots));
  app.get('/sitemap.xml', async (_req, res) => {
    try { res.type('application/xml').send(await xml()); } catch { unavailable(res); }
  });
  app.get('/specialist/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!/^[1-9]\d*$/.test(req.params.id) || id > 2147483647) return missing(res);
    try {
      const s = await source.profile(id);
      if (!s || !publicProfile(s)) return missing(res);
      res.type('html').send(profileHtml(index, s));
    } catch { unavailable(res); }
  });
  app.get('/barbers/:city', async (req, res) => {
    if (!cities.some(c => c.slug === req.params.city)) return missing(res);
    try {
      const html = (await pages()).get(req.params.city)?.html;
      if (!html) return missing(res);
      res.type('html').send(html);
    } catch { unavailable(res); }
  });
}
