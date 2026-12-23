export const barberCities = [
  { slug: 'almaty', name: 'Алматы', where: 'в Алматы' },
  { slug: 'astana', name: 'Астана', where: 'в Астане' },
  { slug: 'karaganda', name: 'Караганда', where: 'в Караганде' },
] as const;

export type CityStats = {
  barbersCount: number;
  reviewsTotal: number;
  price: { median: number; p10: number; p90: number } | null;
};

export type CitySnapshot = CityStats & { barberIds: number[] };

export function cityCards<T extends { id: number }>(rows: T[], ids: number[]) {
  const listed = new Set(ids);
  return rows.filter(row => listed.has(row.id));
}

const plural = new Intl.PluralRules('ru');
export function cityNoun(count: number, noun: 'барбер' | 'отзыв') {
  const form = plural.select(count);
  return noun + (form === 'one' ? '' : form === 'few' ? 'а' : 'ов');
}

export function verifiedReviews(count: number) {
  return `${plural.select(count) === 'one' ? 'проверенный' : 'проверенных'} ${cityNoun(count, 'отзыв')}`;
}

export const formatAmount = (n: number) => n.toLocaleString('ru-RU').replace(/\s/g, ' ');

// Public feed fields only; never include activity weights or Altegio prices.
export type CityCard = Pick<import('./schema').Specialist,
  'id' | 'name' | 'city' | 'specialty' | 'bio' | 'imageUrl' | 'reviewCount' |
  'trustedRating' | 'trustedReviewsCount' | 'trustedReviewsTotal' | 'validReviewCount' | 'subcategory' |
  'district' | 'workLat' | 'workLng' | 'bookingUrl' | 'whatsapp' | 'instagram' |
  'baseServiceName' | 'baseServicePrice'> & { category: 'barber'; canBookInApp: boolean; lastReviewAt: string | null };
export type CityFeed = CitySnapshot & { cards: CityCard[]; districts: string[] };
