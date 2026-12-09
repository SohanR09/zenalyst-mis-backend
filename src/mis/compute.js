// Monthly MIS figures, following the brief's definitions exactly.
import { monthOf, monthEnd } from '../ingest/parsers.js';
import { expectedCash, STANDARD_RATES_BP, TOLERANCE_PER_INVOICE } from '../recon/tds.js';

const r2 = (paise) => Math.round(paise) / 100;

/**
 * "Fully received / fully paid" = the invoice's whole amount, net of TDS, is covered by Tally
 * vouchers dated on or before month end. The TDS rate is the one found when the invoice was
 * matched (or the party's usual rate).
 */
export function isSettledBy(ctx, inv, endDate) {
  const cash = inv.allocs.filter((a) => a.date <= endDate).reduce((s, a) => s + a.cash, 0);
  if (cash <= 0) return false;
  const learned = ctx.partyRates?.get(inv.partyCode);
  const rates = inv.rateBp != null ? [inv.rateBp] : learned?.size ? [...learned] : STANDARD_RATES_BP;
  return rates.some((bp) => cash >= expectedCash(inv, bp) - TOLERANCE_PER_INVOICE);
}

export function computeMis(ctx, months) {
  const result = {};
  const bankSorted = [...ctx.bankLines].filter((b) => b.date).sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);
  let lastBalance = null;
  for (const month of months) {
    const end = monthEnd(month);
    const inMonth = (d) => monthOf(d) === month;

    const sales = ctx.invoices.filter((i) => i.docType === 'sales' && inMonth(i.postingDate));
    const purchases = ctx.invoices.filter((i) => i.docType === 'purchase' && inMonth(i.postingDate));
    const revenue = sales.reduce((s, i) => s + i.net, 0);
    const expenses = purchases.reduce((s, i) => s + i.net, 0);

    const bank = bankSorted.filter((b) => inMonth(b.date));
    const credits = bank.filter((b) => b.direction === 'in').reduce((s, b) => s + b.amount, 0);
    const debits = bank.filter((b) => b.direction === 'out').reduce((s, b) => s + b.amount, 0);
    if (bank.length) lastBalance = bank[bank.length - 1].balance;

    const open = (type) => ctx.invoices
      .filter((i) => i.docType === type && i.postingDate && i.postingDate <= end && !isSettledBy(ctx, i, end));
    const receivables = open('sales').reduce((s, i) => s + i.gross, 0);
    const payables = open('purchase').reduce((s, i) => s + i.gross, 0);

    const byVendor = new Map();
    for (const i of purchases) {
      const key = i.partyCode ?? i.partyName;
      const cur = byVendor.get(key) ?? { vendor: i.partyName, net: 0 };
      cur.net += i.net;
      byVendor.set(key, cur);
    }
    const top5 = [...byVendor.values()].sort((a, b) => b.net - a.net || a.vendor.localeCompare(b.vendor)).slice(0, 5)
      .map((x) => ({ vendor: x.vendor, net_amount: r2(x.net) }));

    // A bank line is reconciled when it has a confirmed (non-review) link to a voucher dated by month end.
    const unreconciled = bank.filter((b) => !b.voucherLinks.some((vid) => (ctx.voucherById.get(vid)?.date ?? '9999') <= end));

    result[month] = {
      revenue: r2(revenue),
      expenses: r2(expenses),
      net_cash_flow: r2(credits - debits),
      closing_bank_balance: lastBalance == null ? null : r2(lastBalance),
      receivables_outstanding: r2(receivables),
      payables_outstanding: r2(payables),
      top_5_vendors: top5,
      unreconciled_count: unreconciled.length,
      unreconciled_amount: r2(unreconciled.reduce((s, b) => s + b.amount, 0)),
    };
  }
  return result;
}

/** Cash applied to an invoice and the date it became fully settled (null while open). */
export function invoiceSettlement(ctx, inv) {
  const dates = [...new Set(inv.allocs.map((a) => a.date))].sort();
  const settledOn = dates.find((d) => isSettledBy(ctx, inv, d)) ?? null;
  const learned = ctx.partyRates?.get(inv.partyCode);
  const bp = inv.rateBp ?? (learned?.size ? [...learned][0] : null);
  return {
    bp,
    cash: inv.allocs.reduce((s, a) => s + a.cash, 0),
    expected: bp == null ? null : expectedCash(inv, bp),
    settledOn,
  };
}
