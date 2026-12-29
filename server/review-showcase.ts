import type { NextFunction, Request, Response } from "express";

// Public reviews are a showcase: enough to choose a specialist, not a bulk export.
export const PUBLIC_REVIEWS_PAGE = 20;
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 30;
const MAX_TRACKED_IPS = 10_000;

const hits = new Map<string, number[]>();

function clientIp(req: Request): string {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
}

/** In-memory limiter: 30 review-list requests per IP per minute. */
export function limitReviewReads(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  const ip = clientIp(req);
  const recent = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > MAX_TRACKED_IPS) hits.clear();
  if (recent.length > MAX_REQUESTS_PER_WINDOW) {
    res.set("Retry-After", "60");
    return res.status(429).json({ message: "Слишком много запросов. Подождите минуту" });
  }
  next();
}

export function resetReviewReadLimiter() {
  hits.clear();
}

type Viewer = "admin" | "specialist" | "client" | null;

/**
 * Anonymous visitors and clients get pages of PUBLIC_REVIEWS_PAGE reviews
 * (`limit` may only lower it). Admins and specialists keep the full list for
 * dashboards. The total is always returned in X-Total-Count.
 */
export function pageReviews<T>(all: T[], query: Request["query"], viewer: Viewer): { items: T[]; total: number } {
  const total = all.length;
  if (viewer === "admin" || viewer === "specialist") return { items: all, total };
  const asInt = (v: unknown, fallback: number) => {
    const n = Number.parseInt(String(v ?? ""), 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const limit = Math.min(Math.max(asInt(query.limit, PUBLIC_REVIEWS_PAGE), 1), PUBLIC_REVIEWS_PAGE);
  const offset = asInt(query.offset, 0);
  return { items: all.slice(offset, offset + limit), total };
}
