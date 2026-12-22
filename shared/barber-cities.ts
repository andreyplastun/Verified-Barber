export const barberCities = [
  { slug: 'almaty', name: 'Алматы', where: 'в Алматы' },
  { slug: 'astana', name: 'Астана', where: 'в Астане' },
  { slug: 'karaganda', name: 'Караганда', where: 'в Караганде' },
] as const;

export type CityStats = {
  barbersCount: number;
  reviewsTotal: number;
  price: { median: number; min: number; max: number } | null;
};

const plural = new Intl.PluralRules('ru');
export function cityNoun(count: number, noun: 'барбер' | 'отзыв') {
  const form = plural.select(count);
  return noun + (form === 'one' ? '' : form === 'few' ? 'а' : 'ов');
}

export const formatAmount = (n: number) => n.toLocaleString('ru-RU').replace(/\s/g, ' ');
