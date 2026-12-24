export const ALTEGIO_REPEAT_DAYS = 90;
export const MANUAL_REPEAT_DAYS = 180;
export function repeatDays(source?: string | null) {
  return source === 'altegio' ? ALTEGIO_REPEAT_DAYS : MANUAL_REPEAT_DAYS;
}

// Same phone key for invitations, weighting and historical comparisons (bookings b).
export const bookingPhoneSql = `regexp_replace(regexp_replace(coalesce(nullif(b.normalized_phone,''),b.customer_phone), '[^0-9]', '', 'g'), '^8([0-9]{10})$', '7\\1')`;

export function repeatSuppression(lastReviewAt: Date | null, now: number, source?: string | null) {
  const days = repeatDays(source);
  return lastReviewAt && now - lastReviewAt.getTime() < days * 86400_000 ? `skip_${days}d` : null;
}

/** Unanswered invitations retain their independent 30/180-day limits. */
export function reviewAttemptSuppression(stats: {
  attemptCount: number; lastAttemptAt: Date | null; lastReviewAt: Date | null;
}, now = Date.now(), source?: string | null): string | null {
  const recent = repeatSuppression(stats.lastReviewAt, now, source);
  if (recent) return recent;
  if (stats.lastAttemptAt && (!stats.lastReviewAt || stats.lastReviewAt <= stats.lastAttemptAt)) {
    const age = (now - stats.lastAttemptAt.getTime()) / 86400_000;
    if (stats.attemptCount === 1 && age < 30) return 'skip_30d';
    if (stats.attemptCount >= 2 && age < 180) return 'skip_180d';
  }
  return null;
}

export function reviewClientEligibility(lastReviewAt: Date | null, ignoredCount: number, now = Date.now(), source?: string | null) {
  if (!lastReviewAt) return { eligible: true, reason: 'FIRST_VISIT' };
  if (repeatSuppression(lastReviewAt, now, source)) return { eligible: false, reason: `<${repeatDays(source)}_DAYS` };
  if (ignoredCount >= 2) return { eligible: false, reason: 'IGNORED' };
  return { eligible: true, reason: 'OK' };
}
