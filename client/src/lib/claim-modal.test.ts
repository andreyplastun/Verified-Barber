import test from 'node:test';
import assert from 'node:assert/strict';
import { claimModalDue, recordClaimModal } from './claim-modal';
function storage() {
  const values = new Map<string,string>();
  return { getItem: (k:string) => values.get(k) ?? null, setItem: (k:string,v:string) => {values.set(k,v);} };
}
const day = 86400000;
test('first prompt by IP signal or tenth visit, repeats from actual display only', () => {
  const s = storage();
  let now = Date.UTC(2026, 0, 1);
  assert.equal(claimModalDue(s, 2, true, now, true), 1);
  for (let n = 1; n <= 10; n++) assert.equal(claimModalDue(s, 1, false, now, true), Number(n === 10));
  recordClaimModal(s, 1, 1, now);
  let count = 1;
  for (const gap of [7,14,30]) {
    now += gap * day;
    assert.equal(claimModalDue(s, 1, true, now-1, true), 0);
    assert.equal(claimModalDue(s, 1, false, now, true), ++count);
    now += 2 * day;
    recordClaimModal(s, 1, count, now);
  }
  const last = Date.parse('2026-12-31T15:00:00+05:00');
  recordClaimModal(s, 1, 4, last);
  const due = Date.parse('2027-02-28T15:00:00+05:00');
  assert.equal(claimModalDue(s, 1, true, due-1, true), 0);
  assert.equal(claimModalDue(s, 1, false, due, true), 5);
  recordClaimModal(s, 1, 5, due);
  assert.equal(claimModalDue(s, 1, true, due+365*day, true), 0);
});
test('old dismissal starts a seven-day wait, not an immediate popup', () => {
  const s = storage(); s.setItem('claim_modal_seen_1','1');
  assert.equal(claimModalDue(s,1,true,0,true),0);
  assert.equal(claimModalDue(s,1,false,7*day,true),2);
});
