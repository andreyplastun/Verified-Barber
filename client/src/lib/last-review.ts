const STALE_AFTER_MS = 180 * 86400000;

export const staleReviewStatus = {
  label: 'Давно нет новых отзывов',
  tooltip: 'Последний проверенный отзыв оставлен более полугода назад. Рейтинг может не отражать текущее качество услуг.',
  formed: false,
};

export function hasStaleReviews(value: string | null, now = Date.now()) {
  return !!value && now - Date.parse(value) > STALE_AFTER_MS;
}
