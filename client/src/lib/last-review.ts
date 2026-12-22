const months = ['янв.', 'февр.', 'март', 'апр.', 'май', 'июнь', 'июль', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];
const calendar = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Almaty', month: 'numeric', year: 'numeric',
});

export function lastReviewLabel(value: string | null, view: 'feed' | 'profile', now = Date.now()) {
  if (!value) return null;
  const date = Date.parse(value);
  if (!Number.isFinite(date) || (view === 'feed' && now - date <= 90 * 86400000)) return null;
  const parts = calendar.formatToParts(date);
  const month = Number(parts.find(p => p.type === 'month')?.value);
  const year = parts.find(p => p.type === 'year')?.value;
  const prefix = view === 'feed' ? 'Последний отзыв:' : '· последний —';
  return `${prefix} ${months[month - 1]} ${year}`;
}
