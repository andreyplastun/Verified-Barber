import { barberCities } from './barber-cities';

export const postReviewEvents = [
  'post_review_view', 'post_review_rebook', 'post_review_browse', 'post_review_share', 'post_review_install',
] as const;

export function postReviewActions(rating: number, canBook: boolean) {
  if (!canBook || rating < 4) return ['browse'] as const;
  return rating === 5 ? ['rebook', 'browse'] as const : ['browse', 'rebook'] as const;
}

// Only public filters may go in the shared URL, never the review token or visit ID.
export function catalogPath(city: string, category: string) {
  const match = barberCities.find(c => c.name === city);
  if (category === 'barber' && match) return `/barbers/${match.slug}`;
  const params = new URLSearchParams();
  if (city) params.set('city', city);
  if (category) params.set('category', category);
  return params.size ? `/?${params}` : '/';
}
