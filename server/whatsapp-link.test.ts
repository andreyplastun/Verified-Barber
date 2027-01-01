import test from "node:test";
import assert from "node:assert/strict";
import { whatsappDigits } from "../shared/whatsapp-link";

test("whatsapp link digits are international for Kazakh numbers", () => {
  assert.equal(whatsappDigits("87081785514"), "77081785514");
  assert.equal(whatsappDigits("8 (708) 178-55-14"), "77081785514");
  assert.equal(whatsappDigits("+7 708 178 55 14"), "77081785514");
  assert.equal(whatsappDigits("77081785514"), "77081785514");
  assert.equal(whatsappDigits("7081785514"), "77081785514");
  assert.equal(whatsappDigits("+998901234567"), "998901234567");
  assert.equal(whatsappDigits(null), "");
});
