// Bank reconciliation statement: must tie out every month, and its pieces must be classified sensibly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAndRun } from '../src/pipeline.js';
import { buildBrs } from '../src/mis/brs.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasData = fs.existsSync(path.join(root, 'data', 'bank_statement.csv'));

test('BRS ties out for every month in the data pack', { skip: !hasData && 'data pack not present' }, () => {
  const { result } = loadAndRun(path.join(root, 'data'));
  assert.ok(result.brs, 'BRS computed');
  for (const m of result.months) {
    const s = result.brs[m];
    assert.equal(s.status, 'ok', m);
    assert.equal(s.check_ok, true, `${m}: unexplained ${s.unexplained}`);
    // book + items = bank, to the paisa
    assert.equal(Math.round((s.book_balance + s.items_total) * 100), Math.round(s.bank_balance * 100), m);
    // bank side agrees with the statement's own running balance and with mis_summary
    assert.equal(s.bank_balance, s.statement_balance, m);
    assert.equal(s.bank_balance, result.mis[m].closing_bank_balance, m);
    // each item is one of the three categories and carries at least one record
    for (const i of s.items) {
      assert.ok(['books_not_bank', 'bank_not_books', 'amount_difference'].includes(i.category));
      assert.ok(i.voucher_ids.length + i.bank_ids.length > 0);
    }
  }
});

const v = (id, date, direction, rupees) => ({ id, date, direction, amount: rupees * 100, type: 'payment', ledger: id, narration: '', seq: 0 });
const b = (id, date, direction, rupees) => ({ id, date, direction, amount: rupees * 100, description: id, balance: null, seq: 0 });
const opening = { asOf: '2026-07-01', bank: 1000_00, tally: 1000_00 };

test('BRS classifies timing, unmatched and amount differences', () => {
  const s = buildBrs({
    month: '2026-07',
    opening,
    vouchers: [
      v('PMT-1', '2026-07-30', 'out', 100), // cleared by the bank in August -> timing
      v('PMT-2', '2026-07-10', 'out', 50), //  never in the bank -> not matched
      v('RCT-1', '2026-07-12', 'in', 200), //  bank credited 1.50 less -> amount difference
    ],
    bankLines: [
      b('T1', '2026-08-02', 'out', 100),
      b('T2', '2026-07-12', 'in', 198.5),
      b('T3', '2026-07-20', 'out', 5), // bank charge, not in books
    ],
    links: [{ voucherId: 'PMT-1', bankId: 'T1' }, { voucherId: 'RCT-1', bankId: 'T2' }],
  });
  assert.equal(s.book_balance, 1050);
  assert.equal(s.bank_balance, 1193.5);
  assert.equal(s.check_ok, true);
  const by = (id) => s.items.find((i) => i.voucher_ids.includes(id) || i.bank_ids.includes(id));
  assert.deepEqual([by('PMT-1').category, by('PMT-1').kind, by('PMT-1').adjustment, by('PMT-1').cleared_on], ['books_not_bank', 'timing', 100, '2026-08-02']);
  assert.deepEqual([by('PMT-2').category, by('PMT-2').adjustment], ['books_not_bank', 50]);
  assert.deepEqual([by('RCT-1').category, by('RCT-1').adjustment], ['amount_difference', -1.5]);
  assert.deepEqual([by('T3').category, by('T3').adjustment], ['bank_not_books', -5]);
});

test('BRS without opening balances falls back to the first statement line, and says so', () => {
  const s = buildBrs({
    month: '2026-07', opening: null, links: [],
    vouchers: [],
    bankLines: [{ ...b('T1', '2026-07-03', 'in', 10), balance: 1010_00 }],
  });
  assert.equal(s.status, 'ok');
  assert.equal(s.opening.source, 'derived');
  assert.equal(s.opening.bank, 1000);
  assert.ok(s.warnings.length >= 1);
});

test('BRS with no opening balances and no running balance reports it instead of guessing', () => {
  const s = buildBrs({ month: '2026-07', opening: null, links: [], vouchers: [], bankLines: [b('T1', '2026-07-03', 'in', 10)] });
  assert.equal(s.status, 'no_opening');
});
