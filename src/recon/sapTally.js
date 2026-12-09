// SAP invoice <-> Tally voucher matching.
//   ST1  reference in narration resolves to an invoice of the SAME party, and the amount fits
//        (gross - TDS, for one or several referenced invoices, or a part payment)
//   ST2  party + amount net of TDS -> one open invoice
//   ST3  party + amount net of TDS -> a combination of 2-4 open invoices
//   ST4  part payments: the balance of a part-paid invoice, or a first part with a typo'd reference
// Vouchers are processed in date order so part payments are applied in the order they happened.
import { STANDARD_RATES_BP, expectedCash, ratesThatFit, TOLERANCE_PER_INVOICE } from './tds.js';
import { extractRefs, isPartPayment, refKey, refParts } from './refs.js';
import { looksLikeTypo } from './names.js';
import { EXCEPTION_PRIORITY } from './context.js';

// A voucher keyed on the wrong side (e.g. a payment entered as a Receipt) is matched by what the bank
// shows: v.effectiveType is set by the Tally<->bank pass when the directions disagree.
const docTypeFor = (v) => {
  const t = v.effectiveType ?? v.type;
  return t === 'receipt' ? 'sales' : t === 'payment' ? 'purchase' : null;
};
const cashPaid = (inv) => inv.allocs.reduce((s, a) => s + a.cash, 0);

/**
 * Cash amounts to try for a voucher: its own amount, plus what the bank actually moved when the
 * voucher was linked to a bank line with a different amount (a typo in Tally, or bank charges).
 */
function cashAmounts(ctx, v) {
  const out = [v.amount];
  if (v.bankLinks.length === 1) {
    const b = ctx.bankById.get(v.bankLinks[0]);
    if (b && b.amount !== v.amount && b.voucherLinks.length === 1) out.push(b.amount);
  }
  return out;
}

function partyRates(ctx, code) {
  const learned = ctx.partyRates.get(code);
  return learned && learned.size ? [...learned] : null;
}

function learnRate(ctx, code, bp) {
  if (!ctx.partyRates.has(code)) ctx.partyRates.set(code, new Set());
  ctx.partyRates.get(code).add(bp);
}

/** Cash still due on an invoice at a given TDS rate. */
const remaining = (inv, bp) => expectedCash(inv, bp) - cashPaid(inv);
const rateOf = (ctx, inv) => inv.rateBp ?? partyRates(ctx, inv.partyCode)?.[0] ?? null;

function openInvoices(ctx, v) {
  const info = ctx.ledgerMap.get(v.ledger);
  const docType = docTypeFor(v);
  if (!info?.partyCode || !docType) return [];
  return (ctx.invoicesByParty.get(info.partyCode) ?? []).filter((inv) => inv.docType === docType
    && inv.postingDate && inv.postingDate <= v.date && !isSettled(ctx, inv));
}

function isSettled(ctx, inv) {
  if (!inv.allocs.length) return false;
  const bp = rateOf(ctx, inv);
  if (bp == null) return false;
  return remaining(inv, bp) <= TOLERANCE_PER_INVOICE;
}

function link(ctx, v, inv, { exact, reason, rule, cash, bp }) {
  if (bp != null) { inv.rateBp = bp; learnRate(ctx, inv.partyCode, bp); }
  ctx.addLink({
    left: { source: 'sap', id: inv.id }, right: { source: 'tally', id: v.id },
    type: exact ? 'exact' : 'fuzzy', confidence: exact ? 1 : 0.85,
    reason, rule, amount: cash, group: v.id,
  });
}

const eligible = (v) => (v.type === 'receipt' || v.type === 'payment') && !v.duplicateOf && v.sapLinks.length === 0 && !v.sapReview;

function candidateRates(ctx, code) {
  const learned = partyRates(ctx, code);
  return learned ? [...learned, ...STANDARD_RATES_BP.filter((r) => !learned.includes(r))] : STANDARD_RATES_BP;
}

/** ST1: references quoted in the narration. */
export function passReference(ctx) {
  let n = 0;
  for (const v of ctx.vouchersByDate) {
    if (!eligible(v)) continue;
    const info = ctx.ledgerMap.get(v.ledger);
    if (!info?.partyCode) continue;
    const refs = extractRefs(v.narration);
    if (!refs.length) continue;
    const docType = docTypeFor(v);
    const resolved = [];
    for (const r of refs) {
      for (const inv of ctx.invoicesByRef.get(r.key) ?? []) {
        if (inv.partyCode === info.partyCode && inv.docType === docType && inv.postingDate <= v.date && !resolved.includes(inv)) resolved.push(inv);
      }
    }
    if (!resolved.length) continue;
    const open = resolved.filter((inv) => !isSettled(ctx, inv));
    if (open.length !== resolved.length) continue;
    const part = isPartPayment(v.narration);
    const rates = candidateRates(ctx, info.partyCode);

    // (a) the voucher clears every referenced invoice (fresh, or the balance of a part-paid one).
    //     If the voucher amount was mistyped (bank paid a different amount), the bank amount is tried too.
    let fits = [];
    for (const amt of cashAmounts(ctx, v)) {
      fits = ratesThatFit(open, amt, rates, cashPaid);
      if (fits.length) break;
    }
    if (fits.length) {
      const bp = fits[0].bp;
      const wasPart = open.some((inv) => inv.allocs.length);
      for (const inv of open) {
        link(ctx, v, inv, { exact: true, rule: 'ST1_REFERENCE', bp, cash: remaining(inv, bp),
          reason: `Reference ${inv.reference} in narration${wasPart ? '; part payment' : ''}` });
        n++;
      }
      continue;
    }
    // (b) a part payment against one referenced invoice
    if (open.length === 1 && part) {
      const inv = open[0];
      const bp = rateOf(ctx, inv) ?? 200;
      // If the amount exactly clears ANOTHER part-paid invoice of the party, the reference is a typo; leave it to ST4.
      const clearsOther = openInvoices(ctx, v).some((o) => o !== inv && o.allocs.length && Math.abs(remaining(o, rateOf(ctx, o) ?? bp) - v.amount) <= TOLERANCE_PER_INVOICE);
      if (!clearsOther && v.amount < remaining(inv, bp) - TOLERANCE_PER_INVOICE) {
        link(ctx, v, inv, { exact: true, rule: 'ST1_REFERENCE_PART', bp: inv.rateBp ?? partyRates(ctx, inv.partyCode)?.[0] ?? null, cash: v.amount,
          reason: `Reference ${inv.reference} in narration; part payment` });
        n++;
      }
    }
  }
  ctx.stat('ST1 reference', n);
  return n;
}

function refSimilarity(v, inv) {
  const refs = extractRefs(v.narration);
  const p = refParts(inv.reference);
  let best = 0;
  for (const r of refs) {
    if (p.prefix && r.prefix !== p.prefix) continue;
    if (r.num === p.num) best = Math.max(best, 0.9);
    else if (looksLikeTypo(r.num, p.num)) best = Math.max(best, 0.7);
  }
  return best;
}

function pickUnique(ctx, v, options, describe) {
  if (options.length === 1) return options[0];
  if (!options.length) return null;
  // Tie-break on a partly-correct reference in the narration (e.g. "Inv 1222" for INV-2122).
  const scored = options.map((o) => ({ o, s: Math.max(...o.invoices.map((inv) => refSimilarity(v, inv))) }))
    .sort((a, b) => b.s - a.s);
  if (scored[0].s > 0 && scored[0].s > scored[1].s) return scored[0].o;
  // Genuinely ambiguous: record review links, never guess.
  const ids = new Set();
  for (const o of options) for (const inv of o.invoices) ids.add(inv);
  for (const inv of ids) {
    ctx.addLink({ left: { source: 'sap', id: inv.id }, right: { source: 'tally', id: v.id }, type: 'review', confidence: 0.5,
      reason: `Several invoices fit this ${describe}; needs a person to choose`, rule: 'ST_AMBIGUOUS', group: v.id });
  }
  v.sapReview = true;
  ctx.flag('tally', v.id, 'needs_review', `Voucher amount fits ${options.length} different invoice sets of the same party: ${[...ids].map((i) => i.reference).join(', ')}`, EXCEPTION_PRIORITY.needs_review);
  return null;
}

// The combination search is the only part of the engine that can grow exponentially, so it is bounded:
// at most the MAX_COMBO_POOL most recent open invoices of the party, branch-and-bound pruning, and a
// hard step budget per voucher. A voucher that hits the budget simply stays unmatched (and is flagged).
const MAX_COMBO_POOL = 80;
const COMBO_STEP_BUDGET = 100000;

/**
 * Subsets of 2..maxSize items whose cash adds up to target (+-1 rupee per invoice).
 * Items are sorted largest first, so the search can stop as soon as even the largest
 * remaining items can no longer reach the target.
 */
export function findCombinations(itemsIn, target, maxSize = 4, maxResults = 6) {
  const items = itemsIn.filter((x) => x.cash > 0 && x.cash <= target + TOLERANCE_PER_INVOICE).sort((a, b) => b.cash - a.cash);
  const prefix = [0];
  for (const x of items) prefix.push(prefix[prefix.length - 1] + x.cash);
  const maxAdd = (i, slots) => prefix[Math.min(items.length, i + slots)] - prefix[i];
  const tol = TOLERANCE_PER_INVOICE * maxSize;
  const results = [];
  let steps = 0;
  const chosen = [];
  const rec = (start, sum) => {
    if (results.length >= maxResults || ++steps > COMBO_STEP_BUDGET) return;
    if (chosen.length >= 2 && Math.abs(sum - target) <= TOLERANCE_PER_INVOICE * chosen.length) { results.push([...chosen]); return; }
    const slots = maxSize - chosen.length;
    if (!slots) return;
    for (let i = start; i < items.length; i++) {
      if (sum + maxAdd(i, slots) < target - tol) break; // even the biggest remaining items fall short
      if (sum + items[i].cash > target + tol) continue; // too big; smaller items come later
      chosen.push(items[i]);
      rec(i + 1, sum + items[i].cash);
      chosen.pop();
    }
  };
  rec(0, 0);
  return results;
}

/** ST2 + ST3: party and amount net of TDS -> one invoice, else a combination of invoices. */
export function passAmount(ctx, { maxCombo = 4 } = {}) {
  let n = 0;
  for (const v of ctx.vouchersByDate) {
    if (!eligible(v)) continue;
    const info = ctx.ledgerMap.get(v.ledger);
    if (!info?.partyCode) continue;
    const open = openInvoices(ctx, v).filter((inv) => inv.allocs.length === 0);
    if (!open.length) continue;
    const rates = partyRates(ctx, info.partyCode) ?? STANDARD_RATES_BP;
    // single invoice
    const singles = [];
    for (const inv of open) {
      for (const amt of cashAmounts(ctx, v)) {
        const fits = ratesThatFit([inv], amt, rates);
        if (fits.length) { singles.push({ invoices: [inv], bp: fits[0].bp }); break; }
      }
    }
    let choice = singles.length ? pickUnique(ctx, v, singles, 'payment') : null;
    if (!choice && !singles.length && !v.sapReview) {
      // combination of invoices, all at one TDS rate
      const combos = [];
      const pool = [...open].sort((a, b) => b.postingDate.localeCompare(a.postingDate)).slice(0, MAX_COMBO_POOL);
      for (const bp of rates) {
        const items = pool.map((inv) => ({ inv, cash: expectedCash(inv, bp) }));
        for (const found of findCombinations(items, v.amount, maxCombo)) combos.push({ invoices: found.map((c) => c.inv), bp });
        if (combos.length > 6) break;
      }
      choice = combos.length ? pickUnique(ctx, v, combos, 'combined payment') : null;
    }
    if (!choice) continue;
    for (const inv of choice.invoices) {
      link(ctx, v, inv, { exact: false, rule: choice.invoices.length > 1 ? 'ST3_COMBINATION' : 'ST2_AMOUNT', bp: choice.bp,
        cash: expectedCash(inv, choice.bp), reason: 'Party, amount (net of TDS) and date' });
      n++;
    }
  }
  ctx.stat('ST2/ST3 party + amount', n);
  return n;
}

/** ST4: part payments without a usable reference. */
export function passPartPayments(ctx) {
  let n = 0;
  for (const v of ctx.vouchersByDate) {
    if (!eligible(v)) continue;
    const info = ctx.ledgerMap.get(v.ledger);
    if (!info?.partyCode) continue;
    const open = openInvoices(ctx, v);
    // (a) clears the balance of an invoice that already received a part payment
    const balances = open.filter((inv) => inv.allocs.length).filter((inv) => {
      const bp = rateOf(ctx, inv);
      return bp != null && Math.abs(remaining(inv, bp) - v.amount) <= TOLERANCE_PER_INVOICE;
    });
    if (balances.length) {
      const choice = pickUnique(ctx, v, balances.map((inv) => ({ invoices: [inv] })), 'balance payment');
      if (choice) {
        const inv = choice.invoices[0];
        link(ctx, v, inv, { exact: false, rule: 'ST4_BALANCE', bp: rateOf(ctx, inv), cash: v.amount,
          reason: 'Party, amount (net of TDS) and date; part payment' });
        n++;
      }
      continue;
    }
    // (b) a first part payment whose reference is mistyped: the narration says "part", and the
    //     reference is a one-digit typo / transposition of exactly one open invoice.
    if (!isPartPayment(v.narration)) continue;
    const fresh = open.filter((inv) => {
      const bp = rateOf(ctx, inv) ?? 200;
      return remaining(inv, bp) > v.amount + TOLERANCE_PER_INVOICE;
    });
    const similar = fresh.map((inv) => ({ inv, s: refSimilarity(v, inv) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    if (similar.length === 1 || (similar.length > 1 && similar[0].s > similar[1].s)) {
      const inv = similar[0].inv;
      link(ctx, v, inv, { exact: false, rule: 'ST4_FIRST_PART', bp: inv.rateBp ?? partyRates(ctx, inv.partyCode)?.[0] ?? null, cash: v.amount,
        reason: 'Party, amount (net of TDS) and date; part payment' });
      n++;
    }
  }
  ctx.stat('ST4 part payments', n);
  return n;
}

/**
 * ST5: an invoice paid in two parts where neither part quotes a usable reference
 * ("towards RA bill (part payment)"). Two vouchers of the same party that together clear exactly
 * one open invoice are linked to it. A part payment that still cannot be placed is sent for review.
 */
const ROUND_SHARES = [0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.8];

export function passPartPairs(ctx, { final = false } = {}) {
  let n = 0;
  const pending = ctx.vouchersByDate.filter((v) => eligible(v) && v.partyCode && isPartPayment(v.narration));
  for (const v1 of pending) {
    if (!eligible(v1)) continue;
    const open = openInvoices(ctx, v1).filter((inv) => inv.allocs.length === 0);
    const later = ctx.vouchersByDate.filter((v2) => v2 !== v1 && eligible(v2) && v2.partyCode === v1.partyCode
      && docTypeFor(v2) === docTypeFor(v1) && v2.date >= v1.date);
    const options = [];
    for (const inv of open) {
      const bp = rateOf(ctx, inv) ?? 200;
      const due = expectedCash(inv, bp);
      for (const v2 of later) {
        if (Math.abs(v1.amount + v2.amount - due) <= TOLERANCE_PER_INVOICE && inv.postingDate <= v2.date) options.push({ inv, v2, bp });
      }
    }
    if (options.length === 1) {
      const { inv, v2, bp } = options[0];
      link(ctx, v1, inv, { exact: false, rule: 'ST5_PART_PAIR', bp, cash: v1.amount, reason: 'Party, amount (net of TDS) and date; part payment' });
      link(ctx, v2, inv, { exact: false, rule: 'ST5_PART_PAIR', bp, cash: v2.amount, reason: 'Party, amount (net of TDS) and date; part payment' });
      n += 2;
    }
  }
  if (final) {
    // Whatever part payments are left: list the invoices they could belong to, for a person to pick.
    for (const v of ctx.vouchersByDate) {
      if (!eligible(v) || !v.partyCode || !isPartPayment(v.narration)) continue;
      const cands = openInvoices(ctx, v).filter((inv) => remaining(inv, rateOf(ctx, inv) ?? 200) > v.amount + TOLERANCE_PER_INVOICE);
      if (!cands.length) continue;
      if (cands.length === 1) {
        link(ctx, v, cands[0], { exact: false, rule: 'ST5_ONLY_OPEN_INVOICE', bp: rateOf(ctx, cands[0]), cash: v.amount,
          reason: 'Party, amount (net of TDS) and date; part payment' });
        n++;
        continue;
      }
      // Customers usually pay a round share of the bill first (half, 60%, 70% ... rounded to Rs 100).
      // If exactly one open invoice explains the amount that way, use it.
      const roundShare = cands.filter((inv) => {
        const due = remaining(inv, rateOf(ctx, inv) ?? 200);
        return ROUND_SHARES.some((f) => Math.round((due * f) / 10000) * 10000 === v.amount);
      });
      if (roundShare.length === 1) {
        link(ctx, v, roundShare[0], { exact: false, rule: 'ST5_ROUND_SHARE', bp: rateOf(ctx, roundShare[0]), cash: v.amount,
          reason: 'Party, amount (net of TDS) and date; part payment' });
        n++;
        continue;
      }
      for (const inv of cands) {
        ctx.addLink({ left: { source: 'sap', id: inv.id }, right: { source: 'tally', id: v.id }, type: 'review', confidence: 0.3,
          reason: 'Part payment without a usable reference; could belong to this invoice', rule: 'ST5_PART_UNPLACED', group: v.id });
      }
      v.sapReview = true;
      ctx.flag('tally', v.id, 'needs_review', `Part payment of ${(v.amount / 100).toFixed(2)} quotes no usable invoice reference; ${cands.length} open invoices of this party could take it`, EXCEPTION_PRIORITY.needs_review);
    }
  }
  ctx.stat(final ? 'ST5 part pairs (final)' : 'ST5 part pairs', n);
  return n;
}

export function indexInvoices(ctx) {
  ctx.invoicesByRef = new Map();
  ctx.invoicesByParty = new Map();
  for (const inv of ctx.invoices) {
    const k = refKey(inv.reference);
    if (k) {
      if (!ctx.invoicesByRef.has(k)) ctx.invoicesByRef.set(k, []);
      ctx.invoicesByRef.get(k).push(inv);
    }
    if (!ctx.invoicesByParty.has(inv.partyCode)) ctx.invoicesByParty.set(inv.partyCode, []);
    ctx.invoicesByParty.get(inv.partyCode).push(inv);
  }
  ctx.partyRates = new Map();
  ctx.vouchersByDate = [...ctx.vouchers].filter((v) => v.date).sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);
}
