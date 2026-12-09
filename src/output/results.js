// Turns a reconciliation context into the scored output rows, and filters them by month
// using the answer key's conventions (see README).
import { monthOf } from '../ingest/parsers.js';

const dateOf = (ctx, ref) => {
  if (ref.source === 'sap') return ctx.invoiceById.get(ref.id)?.postingDate;
  if (ref.source === 'tally') return ctx.voucherById.get(ref.id)?.date;
  return ctx.bankById.get(ref.id)?.date;
};

/** All links as output rows, with stable match ids (one per Tally voucher / payment). */
export function buildMatchRows(ctx) {
  const groupOrder = new Map();
  const sorted = [...ctx.links].sort((a, b) => {
    const va = ctx.voucherById.get(a.group);
    const vb = ctx.voucherById.get(b.group);
    return (va?.date ?? '').localeCompare(vb?.date ?? '') || (va?.seq ?? 0) - (vb?.seq ?? 0)
      || (a.left.source === 'sap' ? 0 : 1) - (b.left.source === 'sap' ? 0 : 1);
  });
  for (const l of sorted) if (!groupOrder.has(l.group)) groupOrder.set(l.group, groupOrder.size + 1);
  return sorted.map((l) => {
    const tally = l.left.source === 'tally' ? l.left : l.right;
    const other = l.left.source === 'tally' ? l.right : l.left;
    return {
      match_id: `M${String(groupOrder.get(l.group)).padStart(5, '0')}`,
      left_source: other.source === 'sap' ? 'sap' : 'tally',
      left_id: other.source === 'sap' ? other.id : tally.id,
      right_source: other.source === 'sap' ? 'tally' : 'bank',
      right_id: other.source === 'sap' ? tally.id : other.id,
      match_type: l.type,
      confidence: l.confidence,
      reason: l.reason,
      rule: l.rule,
      amount: l.amount,
      tally_date: dateOf(ctx, tally),
      other_date: dateOf(ctx, other),
    };
  });
}

/**
 * Month filter, per the README:
 *  - SAP->Tally links whose Tally voucher is dated in the month
 *  - Tally->bank links where the voucher OR the bank line is dated in the month
 */
export function matchesForMonth(rows, month) {
  return rows.filter((r) => (r.left_source === 'sap'
    ? monthOf(r.tally_date) === month
    : monthOf(r.tally_date) === month || monthOf(r.other_date) === month));
}

export function buildExceptionRows(ctx) {
  const out = [];
  for (const e of ctx.exceptions.values()) {
    out.push({ source: e.source, record_id: e.recordId, exception_type: e.type, note: e.note, record_date: dateOf(ctx, { source: e.source, id: e.recordId }) });
  }
  const order = { sap: 0, tally: 1, bank: 2 };
  return out.sort((a, b) => (a.record_date ?? '').localeCompare(b.record_date ?? '') || order[a.source] - order[b.source] || a.record_id.localeCompare(b.record_id));
}

/** An exception belongs to the month its record is dated in. */
export const exceptionsForMonth = (rows, month) => rows.filter((r) => monthOf(r.record_date) === month);

export function monthsInData(ctx) {
  const set = new Set();
  for (const v of ctx.vouchers) if (v.date) set.add(monthOf(v.date));
  for (const b of ctx.bankLines) if (b.date) set.add(monthOf(b.date));
  for (const i of ctx.invoices) if (i.postingDate) set.add(monthOf(i.postingDate));
  // Report only months the bank statement covers (pre-period SAP invoices are opening items).
  const bankMonths = new Set(ctx.bankLines.map((b) => monthOf(b.date)).filter(Boolean));
  return [...set].filter((m) => bankMonths.has(m)).sort();
}
