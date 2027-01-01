import test from "node:test";
import assert from "node:assert/strict";
import { segmentFor } from "./specialistReminders";

const base: any = {
  id: 1,
  owner_user_id: "u1",
  image_url: "https://x/y.jpg",
  base_service_price: 100,
  base_service_name: "Стрижка",
  phone: "77011234567",
  booking_count: 1,
  uncompleted_count: 0,
  trusted_reviews_total: 0,
  from_salon: false,
};

test("профиль готов, отзывов нет → no_reviews", () => {
  assert.equal(segmentFor(base)?.type, "no_reviews");
});
test("есть отзывы или барбер из салона → молчим", () => {
  assert.equal(segmentFor({ ...base, trusted_reviews_total: 1 }), null);
  assert.equal(segmentFor({ ...base, from_salon: true }), null);
});
test("незавершённые визиты важнее", () => {
  assert.equal(segmentFor({ ...base, uncompleted_count: 2 })?.type, "uncompleted_visits");
});
