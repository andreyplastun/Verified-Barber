const DAY = 86400000;
const gaps = [7, 14, 30];

function nextShow(last: number, count: number) {
  if (count <= gaps.length) return last + gaps[count - 1] * DAY;
  // Two calendar months in Almaty, clamped to the last day of the target month.
  const offset = 5 * 3600000;
  const date = new Date(last + offset);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + 2, 1);
  const end = new Date(date);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, end.getUTCDate()));
  return date.getTime() - offset;
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;
export function claimModalDue(store: Store, id: number, suggested: boolean, now: number, countVisit: boolean) {
  const key = `claim_modal_seen_${id}`;
  const saved = store.getItem(key);
  if (saved === '1') {
    // Older dismissals had no date. Start the first wait on the next visit.
    store.setItem(key, JSON.stringify({ count: 1, last: now }));
    return 0;
  }
  if (saved) {
    const { count, last } = JSON.parse(saved);
    if (!Number.isInteger(count) || count < 1 || count >= 5 || !Number.isFinite(last)) return 0;
    return now >= nextShow(last, count) ? count + 1 : 0;
  }
  const viewsKey = `claim_profile_views_${id}`;
  const views = (Number(store.getItem(viewsKey)) || 0) + Number(countVisit);
  if (countVisit) store.setItem(viewsKey, String(views));
  return suggested || views >= 10 ? 1 : 0;
}

export function recordClaimModal(store: Store, id: number, count: number, now: number) {
  store.setItem(`claim_modal_seen_${id}`, JSON.stringify({ count, last: now }));
}
