// Bank reconciliation statement (BRS): explains, item by item, why the book balance (Tally bank
// ledger) differs from the bank statement balance on a month end.
//
//   book balance  = Tally opening + receipts - payments, vouchers dated as_of .. month end
//   bank balance  = bank opening  + credits  - debits,   lines dated    as_of .. month end
//   book balance + sum(item adjustments) = bank balance            (the check line)
//
// Items come from the Tally <-> bank links the engine already made. Linked records form groups
// (a voucher with its bank line(s), a journal with the month's charge lines, ...). For each group,
// the part of it dated after month end is a timing item; a group whose two sides do not add up to
// the same amount is an amount difference; records with no link at all are "not matched" items.
// The split is exact, so the statement always ties out; anything left over is shown, never hidden.
//
// Pure function: the CLI calls it with the in-memory engine result, the API with rows read from
// the database. All amounts are integer paise inside; rupees with 2 decimals on the way out.

import { monthEnd } from '../ingest/parsers.js';

const r2 = (paise) => Math.round(paise) / 100;
const inr = (paise) => `₹${(Math.abs(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (rec) => (rec.direction === 'in' ? rec.amount : -rec.amount);

export const BRS_CATEGORIES = {
  books_not_bank: 'In books, not yet in bank',
  bank_not_books: 'In bank, not yet in books',
  amount_difference: 'Amount differs between books and bank',
};

/** Opening balances: the file's values, or (bank side only) the first statement line's running balance. */
export function resolveOpening(opening, bankLines) {
  const warnings = [];
  let { bank = null, tally = null, asOf = null } = opening ?? {};
  let source = 'file';
  if (bank == null || tally == null) {
    const first = [...bankLines].filter((b) => b.date && b.balance != null)
      .sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq)[0];
    if (bank == null && first) {
      bank = first.balance - signed(first);
      asOf = asOf ?? first.date;
      source = 'derived';
      warnings.push('Bank opening balance worked out from the first statement line (no opening_balances.json loaded).');
    }
    if (tally == null && bank != null) {
      tally = bank;
      source = 'derived';
      warnings.push('Tally opening balance assumed equal to the bank opening balance (no opening_balances.json loaded).');
    }
  }
  if (bank == null || tally == null) return null;
  return { bank, tally, asOf, source, warnings };
}

/** Union-find over voucher / bank ids joined by links. */
function groupRecords(vouchers, bankLines, links) {
  const parent = new Map();
  const find = (k) => {
    let p = parent.get(k) ?? k;
    if (p !== k) { p = find(p); parent.set(k, p); }
    return p;
  };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const vIds = new Set(vouchers.map((v) => v.id));
  const bIds = new Set(bankLines.map((b) => b.id));
  const review = new Set();
  for (const l of links) {
    if (!vIds.has(l.voucherId) || !bIds.has(l.bankId)) continue;
    union(`t:${l.voucherId}`, `b:${l.bankId}`);
    if (l.review) { review.add(`t:${l.voucherId}`); review.add(`b:${l.bankId}`); }
  }
  const groups = new Map();
  const add = (key, rec, side) => {
    const root = find(key);
    if (!groups.has(root)) groups.set(root, { vouchers: [], bank: [], review: false });
    const g = groups.get(root);
    g[side].push(rec);
    if (review.has(key)) g.review = true;
  };
  for (const v of vouchers) add(`t:${v.id}`, v, 'vouchers');
  for (const b of bankLines) add(`b:${b.id}`, b, 'bank');
  return [...groups.values()];
}

const describe = (recs) => {
  const v = recs.vouchers[0];
  const b = recs.bank[0];
  if (v) return [v.ledger, v.narration].filter(Boolean).join(' · ') || v.type || '';
  return b?.description ?? '';
};

/**
 * Build the statement for one month.
 * input: { month, vouchers, bankLines, links:[{voucherId, bankId, review}], exceptions: Map('source:id' -> type), opening }
 */
export function buildBrs({ month, vouchers, bankLines, links, exceptions = new Map(), opening }) {
  const asOfDate = monthEnd(month);
  const open = resolveOpening(opening, bankLines);
  if (!open) {
    return { month, as_of: asOfDate, status: 'no_opening', message: 'Opening balances are not loaded. Add opening_balances.json to the data folder and run again.' };
  }
  const from = open.asOf ?? '0000-01-01';
  const inPeriod = (r) => r.date && r.date >= from;
  const V = vouchers.filter(inPeriod);
  const B = bankLines.filter(inPeriod);
  const upTo = (r) => r.date <= asOfDate;

  const bookBalance = open.tally + V.filter(upTo).reduce((s, v) => s + signed(v), 0);
  const bankBalance = open.bank + B.filter(upTo).reduce((s, b) => s + signed(b), 0);

  const items = [];
  for (const g of groupRecords(V, B, links)) {
    const vIn = g.vouchers.filter(upTo);
    const bIn = g.bank.filter(upTo);
    if (!vIn.length && !bIn.length) continue; // nothing of this group by month end
    const sum = (rs) => rs.reduce((s, r) => s + signed(r), 0);
    const bookIn = sum(vIn);
    const bankIn = sum(bIn);
    const diff = bankIn - bookIn; // what the book balance needs to reach the bank balance
    if (diff === 0) continue;

    const bankAfter = sum(g.bank) - bankIn;
    const exc = [...g.vouchers.map((v) => exceptions.get(`tally:${v.id}`)), ...g.bank.map((b) => exceptions.get(`bank:${b.id}`))].find(Boolean) ?? null;
    const base = {
      voucher_ids: g.vouchers.map((v) => v.id),
      bank_ids: g.bank.map((b) => b.id),
      exception_type: exc,
      review: g.review,
    };
    const dateOf = (rs) => rs.map((r) => r.date).sort()[0] ?? null;
    const lastAfter = (rs) => rs.filter((r) => !upTo(r)).map((r) => r.date).sort().pop() ?? null;

    // Unlinked records.
    if (!g.bank.length) {
      items.push({ ...base, category: 'books_not_bank', kind: 'not_matched', date: dateOf(vIn), cleared_on: null,
        adjustment: diff, description: describe(g),
        note: exc === 'duplicate' ? 'Duplicate entry in the books' : 'Recorded in the books; no bank line for it yet' });
      continue;
    }
    if (!g.vouchers.length) {
      items.push({ ...base, category: 'bank_not_books', kind: 'not_matched', date: dateOf(bIn), cleared_on: null,
        adjustment: diff, description: describe(g), note: 'On the bank statement; not recorded in Tally' });
      continue;
    }

    // Linked groups: permanent amount difference (both sides present by month end) + timing remainder.
    const amountPart = vIn.length && bIn.length ? sum(g.bank) - sum(g.vouchers) : 0;
    const timing = diff - amountPart;
    if (amountPart !== 0) {
      items.push({ ...base, category: 'amount_difference', kind: 'amount', date: dateOf([...vIn, ...bIn]), cleared_on: null,
        adjustment: amountPart, description: describe(g),
        note: Math.sign(sum(g.vouchers)) !== Math.sign(sum(g.bank))
          ? `Wrong side: ${sum(g.vouchers) > 0 ? 'receipt' : 'payment'} of ${inr(sum(g.vouchers))} in books, ${sum(g.bank) > 0 ? 'credit' : 'debit'} of ${inr(sum(g.bank))} at the bank`
          : `Books ${inr(sum(g.vouchers))} vs bank ${inr(sum(g.bank))}` });
    }
    if (timing !== 0) {
      const booksAhead = vIn.length && (bankAfter !== 0 || !bIn.length);
      items.push({ ...base,
        category: booksAhead ? 'books_not_bank' : 'bank_not_books', kind: 'timing',
        date: dateOf(booksAhead ? vIn : bIn),
        cleared_on: lastAfter(booksAhead ? g.bank : g.vouchers),
        adjustment: timing, description: describe(g),
        note: booksAhead
          ? (bookIn < 0 ? 'Payment recorded in books, cleared by the bank after month end' : 'Receipt recorded in books, credited by the bank after month end')
          : 'On the bank statement by month end, recorded in Tally after it' });
    }
  }

  const order = { books_not_bank: 0, bank_not_books: 1, amount_difference: 2 };
  items.sort((a, b) => order[a.category] - order[b.category] || (a.date ?? '').localeCompare(b.date ?? '') || a.adjustment - b.adjustment);

  const itemsTotal = items.reduce((s, i) => s + i.adjustment, 0);
  const unexplained = bankBalance - (bookBalance + itemsTotal);

  // Cross-check against the statement's own running balance on the last line by month end.
  const warnings = [...open.warnings];
  const lastLine = [...B].filter(upTo).sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq).pop();
  const statementBalance = lastLine?.balance ?? null;
  if (statementBalance != null && statementBalance !== bankBalance) {
    warnings.push(`The statement's running balance on ${lastLine.date} is ${inr(statementBalance)}, but opening + movements give ${inr(bankBalance)}.`);
  }

  const groups = Object.entries(BRS_CATEGORIES).map(([key, label]) => {
    const list = items.filter((i) => i.category === key);
    return {
      category: key, label, count: list.length,
      total: r2(list.reduce((s, i) => s + i.adjustment, 0)),
      add: r2(list.filter((i) => i.adjustment > 0).reduce((s, i) => s + i.adjustment, 0)),
      less: r2(-list.filter((i) => i.adjustment < 0).reduce((s, i) => s + i.adjustment, 0)),
    };
  });

  return {
    month,
    as_of: asOfDate,
    status: 'ok',
    opening: { as_of: open.asOf, tally: r2(open.tally), bank: r2(open.bank), source: open.source },
    book_balance: r2(bookBalance),
    bank_balance: r2(bankBalance),
    statement_balance: statementBalance == null ? null : r2(statementBalance),
    difference: r2(bankBalance - bookBalance),
    items_total: r2(itemsTotal),
    unexplained: r2(unexplained),
    check_ok: unexplained === 0,
    groups,
    items: items.map((i) => ({ ...i, adjustment: r2(i.adjustment) })),
    warnings,
  };
}

/** Shape the in-memory engine context for buildBrs. */
export function brsInputFromCtx(ctx, opening) {
  const links = [];
  for (const l of ctx.links) {
    const t = l.left.source === 'tally' ? l.left : l.right.source === 'tally' ? l.right : null;
    const b = l.left.source === 'bank' ? l.left : l.right.source === 'bank' ? l.right : null;
    if (t && b) links.push({ voucherId: t.id, bankId: b.id, review: l.type === 'review' });
  }
  const exceptions = new Map([...ctx.exceptions.values()].map((e) => [`${e.source}:${e.recordId}`, e.type]));
  return {
    vouchers: ctx.vouchers.filter((v) => v.date).map((v) => ({ id: v.id, date: v.date, direction: v.direction, amount: v.amount, type: v.type, ledger: v.ledger, narration: v.narration, seq: v.seq })),
    bankLines: ctx.bankLines.filter((b) => b.date).map((b) => ({ id: b.id, date: b.date, direction: b.direction, amount: b.amount, description: b.description, balance: b.balance, seq: b.seq })),
    links,
    exceptions,
    opening,
  };
}

/** One statement per month, keyed "YYYY-MM" like mis_summary.json. */
export function computeBrsAll(ctx, months, opening) {
  const input = brsInputFromCtx(ctx, opening);
  return Object.fromEntries(months.map((m) => [m, buildBrs({ month: m, ...input })]));
}

export const BRS_CSV_COLUMNS = ['category', 'kind', 'date', 'cleared_on', 'voucher_ids', 'bank_ids', 'description', 'note', 'exception_type', 'adjustment'];

/** Flat CSV: opening line, items, closing line and the check. */
export function brsCsvRows(s) {
  if (s.status !== 'ok') return [{ category: 'error', note: s.message }];
  const rows = [{ category: 'book_balance', date: s.as_of, description: 'Balance as per books (Tally)', adjustment: s.book_balance.toFixed(2) }];
  for (const i of s.items) {
    rows.push({ ...i, voucher_ids: i.voucher_ids.join(' '), bank_ids: i.bank_ids.join(' '), adjustment: i.adjustment.toFixed(2), exception_type: i.exception_type ?? '' });
  }
  rows.push({ category: 'bank_balance', date: s.as_of, description: 'Balance as per bank statement', adjustment: s.bank_balance.toFixed(2) });
  rows.push({ category: 'unexplained', description: s.check_ok ? 'Difference fully explained' : 'Not explained by the items above', adjustment: s.unexplained.toFixed(2) });
  return rows;
}
