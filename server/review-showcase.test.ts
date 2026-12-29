import test from "node:test";
import assert from "node:assert/strict";
import { limitReviewReads, pageReviews, resetReviewReadLimiter, PUBLIC_REVIEWS_PAGE } from "./review-showcase";

const list = Array.from({ length: 45 }, (_, i) => ({ id: i + 1 }));

test("anonymous visitors and clients get at most one page of 20, newest first as stored", () => {
  for (const viewer of [null, "client"] as const) {
    const first = pageReviews(list, {}, viewer);
    assert.equal(first.items.length, PUBLIC_REVIEWS_PAGE);
    assert.equal(first.total, 45);
    assert.equal(first.items[0].id, 1);
  }
});

test("limit can only lower the page size; offset walks through the list", () => {
  assert.equal(pageReviews(list, { limit: "500" }, null).items.length, 20);
  assert.equal(pageReviews(list, { limit: "5" }, null).items.length, 5);
  assert.equal(pageReviews(list, { limit: "0" }, null).items.length, 1);
  assert.equal(pageReviews(list, { limit: "-3", offset: "abc" }, null).items.length, 20);
  const last = pageReviews(list, { limit: "20", offset: "40" }, null);
  assert.deepEqual(last.items.map(r => r.id), [41, 42, 43, 44, 45]);
  assert.equal(pageReviews(list, { offset: "100" }, null).items.length, 0);
});

test("admins and specialists keep the full list for dashboards", () => {
  for (const viewer of ["admin", "specialist"] as const) {
    assert.equal(pageReviews(list, { limit: "5" }, viewer).items.length, 45);
  }
});

test("limiter allows 30 requests a minute per IP and then answers 429 with Retry-After", () => {
  resetReviewReadLimiter();
  const run = (ip: string) => {
    let status = 200; let nexted = false; const headers: Record<string, string> = {};
    const res: any = {
      set: (k: string, v: string) => { headers[k] = v; return res; },
      status: (c: number) => { status = c; return res; },
      json: () => res,
    };
    limitReviewReads({ headers: { "x-forwarded-for": ip }, socket: {} } as any, res, () => { nexted = true; });
    return { status, nexted, headers };
  };
  for (let i = 0; i < 30; i++) assert.equal(run("1.1.1.1").nexted, true);
  const blocked = run("1.1.1.1");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.headers["Retry-After"], "60");
  assert.equal(run("2.2.2.2").nexted, true);
  resetReviewReadLimiter();
});
