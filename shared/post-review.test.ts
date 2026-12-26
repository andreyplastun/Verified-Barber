import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogPath, postReviewActions } from './post-review';

test('rebooking is primary at five, secondary at four, hidden at lower scores and without a channel', () => {
  assert.deepEqual(postReviewActions(5,true), ['rebook','browse']);
  assert.deepEqual(postReviewActions(4,true), ['browse','rebook']);
  for (const rating of [1,2,3]) assert.deepEqual(postReviewActions(rating,true), ['browse']);
  assert.deepEqual(postReviewActions(5,false), ['browse']);
});
test('share and browse target public catalogs, not the private review URL', () => {
  for (const [city,slug] of [['Алматы','almaty'],['Астана','astana'],['Караганда','karaganda']]) {
    assert.equal(catalogPath(city,'barber'), `/barbers/${slug}`);
  }
  const url = new URL(catalogPath('Алматы','manicure'), 'https://example.org/review/name/1234?lang=kz');
  assert.equal(url.pathname,'/');
  assert.deepEqual(Object.fromEntries(url.searchParams), {city:'Алматы',category:'manicure'});
});
