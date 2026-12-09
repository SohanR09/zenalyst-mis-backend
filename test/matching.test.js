import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nameScore, parseBankDescription, looksLikeTypo } from '../src/recon/names.js';
import { extractRefs, refKey } from '../src/recon/refs.js';
import { expectedCash, tdsPaise } from '../src/recon/tds.js';

test('party names written differently score high against the SAP name', () => {
  assert.ok(nameScore('Balaji Cements (Sri)', 'Sri Balaji Cements Pvt Ltd') >= 0.9);
  assert.ok(nameScore('Kaveri RMC Pvt Ltd', 'Kaveri Ready Mix Concrete Pvt Ltd') >= 0.8); // initials
  assert.ok(nameScore('Saikrupa Earth Works', 'Sai Krupa Earthworks') >= 0.9); // joined words
  assert.ok(nameScore('TUNGABHADRA BUILDERS L', 'Tungabhadra Builders LLP') >= 0.9); // truncated
  assert.ok(nameScore('DECCAN PAI', 'Deccan Paints & Coatings') > nameScore('DECCAN PAI', 'Deccan Logistics Parks Pvt Ltd'));
  assert.ok(nameScore('Balaji Cements (Sri)', 'Sri Lakshmi Sand & Aggregates') < 0.4);
});

test('bank descriptions give the counter-party and trailing references', () => {
  const p = parseBankDescription('RTGS CR-KARB0626117-KANCHI EDUCATIONAL SOC INV-2113');
  assert.equal(p.name, 'KANCHI EDUCATIONAL SOC');
  assert.deepEqual(p.refTokens, ['INV-2113']);
  assert.equal(parseBankDescription('CHQ PAID-000341-SAI KRUPA EARTHWORKS').cheque, '000341');
  assert.equal(parseBankDescription('RTGS CHGS INCL GST 89356459').name, null);
});

test('references in narrations', () => {
  assert.deepEqual(extractRefs('Recd from X against Inv 2137, 3125, TDS deducted').map((r) => r.key), ['INV-2137', 'INV-3125']);
  assert.deepEqual(extractRefs('Being payment to Y against bill no SBC/897/26-27').map((r) => r.key), ['SBC/897/26-27']);
  assert.equal(refKey('INV-2113'), 'INV-2113');
  assert.ok(looksLikeTypo('1222', '2122')); // adjacent digits swapped
  assert.ok(!looksLikeTypo('1234', '4321'));
  assert.ok(looksLikeTypo('2133', '2132'));
  assert.ok(looksLikeTypo('3105', '2105'));
});

test('TDS is a rate on the NET amount, rounded to the rupee', () => {
  // Worked example 1: 2% of 13,89,607 = 27,792
  assert.equal(tdsPaise(138960700, 200), 2779200);
  assert.equal(expectedCash({ gross: 163973626, net: 138960700 }, 200), 161194426);
  // Worked example 3: 0.1% of 1,90,814.34 = 191
  assert.equal(expectedCash({ gross: 24424236, net: 19081434 }, 10), 24405136);
});
