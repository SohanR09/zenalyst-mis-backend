import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDate, parseAmountPaise, dayDiff, monthEnd } from '../src/ingest/parsers.js';

test('parses every date format in the pack to ISO', () => {
  assert.equal(parseDate('21.05.2026'), '2026-05-21'); // SAP
  assert.equal(parseDate('4-Jul-26'), '2026-07-04'); // Tally
  assert.equal(parseDate('2026-07-14'), '2026-07-14'); // Tally, sometimes
  assert.equal(parseDate('04/07/2026'), '2026-07-04'); // bank, day first
  assert.equal(parseDate('31-Sept-26'), null); // invalid day
  assert.equal(parseDate(''), null);
});

test('parses Indian-grouped amounts into exact paise', () => {
  assert.equal(parseAmountPaise('16,11,944.26'), 161194426);
  assert.equal(parseAmountPaise('1611944.26'), 161194426);
  assert.equal(parseAmountPaise('₹ 2,44,051.36'), 24405136);
  assert.equal(parseAmountPaise('(1,000.00)'), -100000);
  assert.equal(parseAmountPaise(''), null);
  assert.equal(parseAmountPaise('0.1'), 10);
});

test('date helpers', () => {
  assert.equal(dayDiff('2026-07-02', '2026-07-03'), 1);
  assert.equal(monthEnd('2026-09'), '2026-09-30');
  assert.equal(monthEnd('2026-02'), '2026-02-28');
});
