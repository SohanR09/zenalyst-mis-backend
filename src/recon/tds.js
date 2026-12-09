// TDS (tax deducted at source) helpers.
// Cash that moves = gross invoice amount - TDS, where TDS = rate x NET amount,
// rounded to the whole rupee (Indian TDS is deposited in whole rupees).
// Rates are in basis points: 10 = 0.1% (194Q goods), 100 = 1% (194C individual contractor),
// 200 = 2% (194C company contractor, and what customers deduct), 1000 = 10% (194J professional).

export const STANDARD_RATES_BP = [10, 100, 200, 1000, 0, 500, 75, 20, 5];

export function tdsPaise(netPaise, bp) {
  return Math.round((netPaise * bp) / 10000 / 100) * 100;
}

export function expectedCash(inv, bp) {
  return inv.gross - tdsPaise(inv.net, bp);
}

/** Rupee rounding of TDS can differ (round/floor/ceil), so allow 1 rupee per invoice. */
export const TOLERANCE_PER_INVOICE = 100;

export const describeRate = (bp) => `${bp / 100}%`;

/** TDS rates that make `cash` equal the cash due on `invoices`, given cash already received. */
export function ratesThatFit(invoices, cash, candidatesBp, alreadyPaid = () => 0) {
  const tol = TOLERANCE_PER_INVOICE * invoices.length;
  const fits = [];
  for (const bp of candidatesBp) {
    const due = invoices.reduce((s, inv) => s + expectedCash(inv, bp) - alreadyPaid(inv), 0);
    const diff = Math.abs(due - cash);
    if (diff <= tol) fits.push({ bp, diff });
  }
  return fits.sort((a, b) => a.diff - b.diff);
}
