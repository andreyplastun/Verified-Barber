import { postReviewEvents } from "../../../shared/post-review";
import { classifyEntry } from './clarity-entry';

// Capture the entry before auth or SPA navigation can change the URL.
const entryPath = typeof window === 'undefined' ? '/' : window.location.pathname;
const entry = classifyEntry(entryPath);
const isMagicLink = /^\/(?:r\/[^/]+|review\/[^/]+\/[^/]+)\/?$/.test(entryPath);
let allowed: boolean | undefined;
let opened = false;
const pending: Array<() => void> = [];

export function syncTrafficAuth(resolved: boolean, admin: boolean) {
  if (!resolved) { allowed = undefined; return; }
  allowed = !admin;
  try {
    if (admin) localStorage.setItem('rateus_internal_device', '1');
    if (localStorage.getItem('rateus_internal_device') === '1') allowed = false;
  } catch { /* Admin role still applies without storage. */ }
  if (!opened) {
    opened = true;
    if (allowed && entry === 'website' && !/^\/admin(?:\/|$)/.test(entryPath)) trackEvent('app_open');
  }
  const waiting = pending.splice(0);
  if (allowed) waiting.forEach(send => send());
}

type AnalyticsPayload = {
  specialistId?: number;
  bookingId?: number;
  magicLinkId?: number;
  sentAt?: string | null;
  value?: string;
  source?: string;
  metadata?: Record<string, unknown>;
};

// Persistent anonymous browser id — lets us count unique visitors without accounts.
export function getAnonId(): string | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    let id = localStorage.getItem("rateus_anon_id");
    if (!id) {
      id =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      localStorage.setItem("rateus_anon_id", id);
    }
    return id;
  } catch {
    return undefined;
  }
}

export function trackEvent(eventType: string, payload: AnalyticsPayload = {}) {
  const traffic = [...postReviewEvents,'app_open','profile_view','booking_click','magic_link_opened','review_screen_loaded'].includes(eventType);
  if (traffic && !allowed) {
    if (allowed === undefined && pending.length < 32) pending.push(() => trackEvent(eventType, payload));
    return;
  }
  try {
    fetch("/api/analytics/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventType,
        ...payload,
        source: payload.source || "web",
        trafficEntry: traffic && (entry === 'website' || isMagicLink) ? entry : undefined,
        anonId: traffic && entry === 'review_link' ? undefined : getAnonId(),
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : undefined,
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // analytics must never break UX
  }
}

export function trackProfileView(specialistId: number) {
  trackEvent("profile_view", { specialistId });
}
