// Tally voucher <-> bank line matching.
// Passes run from surest to fuzziest; each pass only sees records that are still unmatched.
//   TB0  journals: a month's bank-charge / interest journal -> the bank lines it books
//   TB1  same amount + same direction + date window, ranked by party fit and date distance
//   TB2  one bank line = several vouchers of the same party (or the reverse)
//   TB3  same party + date window, small amount difference -> link + amount_mismatch
import { dayDiff, fmt, monthOf } from '../ingest/parsers.js';
import { nameScore } from './names.js';
import { chequeNo, extractRefs } from './refs.js';
import { EXCEPTION_PRIORITY } from './context.js';

export const WINDOW = { before: -5, after: 15 }; // bank date - voucher date, in days

// ---- date index: candidates are only looked up inside the date window, never by scanning everything ----
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function dayIndex(items) {
  const m = new Map();
  for (const x of items) {
    if (!x.date) continue;
    if (!m.has(x.date)) m.set(x.date, []);
    m.get(x.date).push(x);
  }
  return m;
}
/** Bank lines dated within the window around a voucher date. */
function banksNear(idx, vDate) {
  const out = [];
  for (let k = WINDOW.before; k <= WINDOW.after; k++) { const a = idx.get(addDays(vDate, k)); if (a) out.push(...a); }
  return out;
}
/** Vouchers whose window contains a bank date. */
function vouchersNear(idx, bDate) {
  const out = [];
  for (let k = -WINDOW.after; k <= -WINDOW.before; k++) { const a = idx.get(addDays(bDate, k)); if (a) out.push(...a); }
  return out;
}

const isOpen = (v) => v.bankLinks.length === 0 && !v.review;
const bankOpen = (b) => b.voucherLinks.length === 0 && !b.review;

/** 0..1: how sure are we that voucher v and bank line b are the same counter-party? */
export function partyFit(ctx, v, b) {
  const info = ctx.ledgerMap.get(v.ledger) ?? { kind: 'unknown' };
  const vc = chequeNo(v.narration);
  if (vc && b.parsed.cheque && vc === b.parsed.cheque) return 1;
  if (info.kind !== 'trade' && info.kind !== 'unknown') {
    if (b.cls === info.kind) return 1;
    if (b.parsed.name) return Math.min(0.6, nameScore(b.parsed.name, v.ledger));
    return 0.1;
  }
  let s = 0;
  if (b.parsed.name) {
    s = nameScore(b.parsed.name, v.ledger);
    const party = info.partyCode ? ctx.parties.get(info.partyCode) : null;
    if (party) s = Math.max(s, nameScore(b.parsed.name, party.name));
  }
  // The same invoice number quoted on both sides ("INV-2113" in the narration and the bank line).
  if (sharesInvoiceNumber(v, b)) s = Math.max(s, 0.9);
  return s;
}

function sharesInvoiceNumber(v, b) {
  const bankNums = new Set((String(b.description).toUpperCase().match(/\d{3,6}/g) ?? []));
  if (!bankNums.size) return false;
  return extractRefs(v.narration).some((r) => r.num && r.num.length >= 3 && bankNums.has(r.num));
}

const bucket = (x) => Math.round(x * 10) / 10;

function linkReason(v, b) {
  if (v.type === 'journal') {
    return b.cls === 'interest' ? 'Journal books this interest credit' : 'Journal books this bank entry';
  }
  return 'Same amount, party and date window';
}

/** TB0: journal vouchers that book one or many bank-originated lines. */
export function passJournals(ctx) {
  let n = 0;
  for (const v of ctx.vouchers) {
    if (v.type !== 'journal' || !isOpen(v)) continue;
    const info = ctx.ledgerMap.get(v.ledger) ?? {};
    const kind = info.kind;
    const pool = ctx.bankLines.filter((b) => bankOpen(b) && b.direction === v.direction
      && (b.cls === kind || (kind === 'bank_charges' && b.cls === 'bank_charges'))
      && monthOf(b.date) === monthOf(v.date));
    if (!pool.length) continue;
    const single = pool.filter((b) => b.amount === v.amount);
    if (single.length === 1) {
      ctx.addLink({ left: { source: 'tally', id: v.id }, right: { source: 'bank', id: single[0].id }, type: 'exact', confidence: 1,
        reason: kind === 'interest' ? 'Journal books this interest credit' : 'Journal books this bank entry', rule: 'TB0_JOURNAL_SINGLE', group: v.id });
      n++;
      continue;
    }
    const chosen = chooseSubsetForJournal(pool, v.amount);
    if (!chosen) continue;
    for (const b of chosen) {
      ctx.addLink({ left: { source: 'tally', id: v.id }, right: { source: 'bank', id: b.id }, type: 'fuzzy', confidence: 0.8,
        reason: kind === 'interest' ? 'Monthly journal books this interest credit' : 'Monthly journal books this bank charge', rule: 'TB0_JOURNAL_MONTH', group: v.id });
      n++;
    }
  }
  ctx.stat('TB0 journals', n);
}

/**
 * Pick the bank lines a monthly journal covers. Usually the journal = all charge lines of the month,
 * except one or two the accounts team missed. Prefer excluding as few lines as possible, and
 * prefer excluding "unusual" lines (descriptions unlike the bulk of the month's charges).
 */
function chooseSubsetForJournal(pool, target) {
  const total = pool.reduce((s, b) => s + b.amount, 0);
  if (total === target) return pool;
  const excess = total - target;
  if (excess < 0) return null;
  const pattern = (b) => b.description.replace(/\d+/g, '#');
  const freq = new Map();
  pool.forEach((b) => freq.set(pattern(b), (freq.get(pattern(b)) ?? 0) + 1));
  const ranked = [...pool].sort((a, b) => freq.get(pattern(a)) - freq.get(pattern(b)));
  for (const b of ranked) if (b.amount === excess) return pool.filter((x) => x !== b);
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      if (ranked[i].amount + ranked[j].amount === excess) return pool.filter((x) => x !== ranked[i] && x !== ranked[j]);
    }
  }
  return null;
}

/** TB1: exact amount, same direction, inside the date window. */
export function passExactAmount(ctx, vouchers, { minFit = 0.5 } = {}) {
  const byKey = new Map();
  for (const b of ctx.bankLines) {
    if (!bankOpen(b)) continue;
    const k = `${b.direction}:${b.amount}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(b);
  }
  const pairs = [];
  for (const v of vouchers) {
    if (!isOpen(v) || !v.date) continue;
    for (const b of byKey.get(`${v.direction}:${v.amount}`) ?? []) {
      const lag = dayDiff(v.date, b.date);
      if (lag < WINDOW.before || lag > WINDOW.after) continue;
      const fit = partyFit(ctx, v, b);
      if (fit < minFit) continue;
      pairs.push({ v, b, lag, fit, fb: bucket(fit) });
    }
  }
  pairs.sort((x, y) => y.fb - x.fb || Math.abs(x.lag) - Math.abs(y.lag) || (x.lag < 0) - (y.lag < 0)
    || x.v.date.localeCompare(y.v.date) || x.v.seq - y.v.seq || x.b.seq - y.b.seq);
  const taken = [];
  for (const p of pairs) {
    if (!isOpen(p.v) || !bankOpen(p.b)) continue;
    taken.push(p);
    p.v.bankLinks.push(p.b.id); // reserve; real link added after the ambiguity check
    p.b.voucherLinks.push(p.v.id);
  }
  for (const p of taken) {
    p.v.bankLinks.length = 0;
    p.b.voucherLinks.length = 0;
  }
  // Ambiguity: another, still unmatched bank line (or voucher) fits exactly as well.
  // Pairs are indexed by voucher and by bank line so this check stays linear.
  const byV = new Map();
  const byB = new Map();
  for (const q of pairs) {
    if (!byV.has(q.v)) byV.set(q.v, []);
    byV.get(q.v).push(q);
    if (!byB.has(q.b)) byB.set(q.b, []);
    byB.get(q.b).push(q);
  }
  const takenV = new Set(taken.map((t) => t.v));
  const takenB = new Set(taken.map((t) => t.b));
  let n = 0;
  for (const p of taken) {
    const same = (q) => q.fb === p.fb && Math.abs(q.lag) === Math.abs(p.lag);
    const rivals = byV.get(p.v).filter((q) => q.b !== p.b && same(q) && !takenB.has(q.b));
    const vRivals = byB.get(p.b).filter((q) => q.v !== p.v && same(q) && !takenV.has(q.v)
      && !(q.v.dupCandidateOf === p.v.id || p.v.dupCandidateOf === q.v.id));
    if (rivals.length || vRivals.length) {
      const note = rivals.length
        ? `${rivals.length + 1} bank lines fit equally (${[p.b, ...rivals.map((r) => r.b)].map((b) => b.id).join(', ')})`
        : `${vRivals.length + 1} vouchers fit this bank line equally (${[p.v, ...vRivals.map((r) => r.v)].map((v) => v.id).join(', ')})`;
      for (const q of [p, ...rivals, ...vRivals]) {
        ctx.addLink({ left: { source: 'tally', id: q.v.id }, right: { source: 'bank', id: q.b.id }, type: 'review', confidence: 0.5,
          reason: `Same amount and party, cannot tell which: ${note}`, rule: 'TB1_AMBIGUOUS', group: q.v.id });
        q.v.review = true;
        q.b.review = true;
      }
      ctx.flag('tally', p.v.id, 'needs_review', `Ambiguous bank match: ${note}`, EXCEPTION_PRIORITY.needs_review);
      continue;
    }
    if (!isOpen(p.v) || !bankOpen(p.b)) continue;
    const strong = p.fit >= 0.75;
    ctx.addLink({ left: { source: 'tally', id: p.v.id }, right: { source: 'bank', id: p.b.id },
      type: strong ? 'exact' : 'fuzzy', confidence: strong ? 1 : 0.7,
      reason: strong ? linkReason(p.v, p.b) : 'Same amount and date window; party name only partly matches',
      rule: strong ? 'TB1_EXACT' : 'TB1_WEAK_PARTY', group: p.v.id });
    n++;
  }
  ctx.stat('TB1 exact amount', n);
}

// Bank charges incl. 18% GST come in steps of Rs 5.90 (Rs 5 + GST); try up to Rs 118.
const CHARGE_STEPS = Array.from({ length: 20 }, (_, i) => (i + 1) * 590);

function subsetsSumming(items, target, maxSize = 4, tol = 0) {
  const results = [];
  const sorted = [...items].sort((a, b) => b.amount - a.amount);
  const rec = (start, chosen, sum) => {
    if (results.length > 5) return;
    if (chosen.length >= 2 && Math.abs(sum - target) <= tol) { results.push([...chosen]); return; }
    if (chosen.length === maxSize) return;
    for (let i = start; i < sorted.length; i++) {
      if (sum + sorted[i].amount > target + tol) continue;
      chosen.push(sorted[i]);
      rec(i + 1, chosen, sum + sorted[i].amount);
      chosen.pop();
    }
  };
  rec(0, [], 0);
  return results;
}

/** TB2: one bank line settles several vouchers (or one voucher is split over several bank lines). */
export function passSplit(ctx) {
  let n = 0;
  const vIdx = dayIndex(ctx.vouchers);
  const bIdx = dayIndex(ctx.bankLines);
  for (const b of ctx.bankLines) {
    if (!bankOpen(b) || !b.parsed.name || !b.date) continue;
    const cands = vouchersNear(vIdx, b.date).filter((v) => isOpen(v) && !v.dupCandidateOf && v.direction === b.direction && v.date
      && v.amount < b.amount && dayDiff(v.date, b.date) >= WINDOW.before && dayDiff(v.date, b.date) <= WINDOW.after
      && partyFit(ctx, v, b) >= 0.75);
    if (cands.length < 2) continue;
    let sets = subsetsSumming(cands, b.amount);
    let shortBy = 0;
    if (!sets.length && b.direction === 'in') {
      // The customer's bank may have deducted its charges from a combined credit.
      for (const charge of CHARGE_STEPS) {
        sets = subsetsSumming(cands, b.amount + charge);
        if (sets.length) { shortBy = charge; break; }
      }
    }
    if (sets.length !== 1) continue;
    const group = [...sets[0]].sort((x, y) => x.seq - y.seq);
    for (const v of group) {
      ctx.addLink({ left: { source: 'tally', id: v.id }, right: { source: 'bank', id: b.id }, type: 'fuzzy', confidence: 0.8,
        reason: 'One bank line for several vouchers', rule: shortBy ? 'TB2_MANY_VOUCHERS_LESS_CHARGES' : 'TB2_MANY_VOUCHERS', group: v.id });
      n++;
    }
    if (shortBy) {
      ctx.flag('tally', group[0].id, 'amount_mismatch',
        `Bank credit ${b.id} (${fmt(b.amount)}) is Rs ${fmt(shortBy)} less than vouchers ${group.map((v) => v.id).join(' + ')}: customer's bank deducted charges`,
        EXCEPTION_PRIORITY.amount_mismatch);
    }
  }
  for (const v of ctx.vouchers) {
    if (!isOpen(v) || v.type === 'journal' || !v.date) continue;
    const cands = banksNear(bIdx, v.date).filter((b) => bankOpen(b) && b.direction === v.direction && b.amount < v.amount
      && dayDiff(v.date, b.date) >= WINDOW.before && dayDiff(v.date, b.date) <= WINDOW.after && partyFit(ctx, v, b) >= 0.75);
    if (cands.length < 2) continue;
    const sets = subsetsSumming(cands, v.amount);
    if (sets.length !== 1) continue;
    for (const b of sets[0]) {
      ctx.addLink({ left: { source: 'tally', id: v.id }, right: { source: 'bank', id: b.id }, type: 'fuzzy', confidence: 0.8,
        reason: 'One voucher settled by several bank lines', rule: 'TB2_MANY_BANK_LINES', group: v.id });
      n++;
    }
  }
  ctx.stat('TB2 split payments', n);
}

const looksLikeAmountTypo = (a, b) => {
  const x = fmt(a).replace('.', '');
  const y = fmt(b).replace('.', '');
  if (x.length !== y.length) return false;
  const diff = [];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) diff.push(i);
  return diff.length === 1 || (diff.length === 2 && diff[1] === diff[0] + 1 && x[diff[0]] === y[diff[1]] && x[diff[1]] === y[diff[0]]);
};

/** TB3: same party and date window, amount differs slightly -> link and raise amount_mismatch. */
export function passAmountDiff(ctx) {
  let n = 0;
  const pairs = [];
  const bIdx = dayIndex(ctx.bankLines);
  for (const v of ctx.vouchers) {
    if (!isOpen(v) || v.type === 'journal' || !v.date || v.dupCandidateOf) continue;
    for (const b of banksNear(bIdx, v.date)) {
      if (!bankOpen(b) || b.direction !== v.direction) continue;
      const lag = dayDiff(v.date, b.date);
      if (lag < WINDOW.before || lag > WINDOW.after) continue;
      const diff = Math.abs(v.amount - b.amount);
      const typo = looksLikeAmountTypo(v.amount, b.amount);
      if (!(diff <= Math.max(1000, v.amount * 0.005) || typo)) continue;
      const fit = partyFit(ctx, v, b);
      if (fit < 0.75) continue;
      pairs.push({ v, b, lag, fit, diff, typo });
    }
  }
  pairs.sort((x, y) => y.fit - x.fit || x.diff - y.diff || Math.abs(x.lag) - Math.abs(y.lag));
  for (const p of pairs) {
    if (!isOpen(p.v) || !bankOpen(p.b)) continue;
    const rivals = pairs.filter((q) => q !== p && isOpen(q.v) && bankOpen(q.b) && (q.v === p.v || q.b === p.b)
      && bucket(q.fit) === bucket(p.fit) && q.diff === p.diff);
    if (rivals.length) continue; // leave ambiguous near-misses unmatched; they surface as exceptions
    ctx.addLink({ left: { source: 'tally', id: p.v.id }, right: { source: 'bank', id: p.b.id }, type: 'fuzzy', confidence: 0.8,
      reason: 'Same transaction, amounts differ (see exceptions)', rule: 'TB3_AMOUNT_DIFF', group: p.v.id });
    ctx.flag('tally', p.v.id, 'amount_mismatch', mismatchNote(p.v, p.b), EXCEPTION_PRIORITY.amount_mismatch);
    n++;
  }
  ctx.stat('TB3 amount differs', n);
}

function mismatchNote(v, b) {
  const d = v.amount - b.amount;
  const isChargeLike = d > 0 && d <= 11800 && d % 590 === 0;
  if (v.direction === 'in' && d > 0 && isChargeLike) {
    return `Bank credit is Rs ${fmt(d)} less than the voucher: customer's bank deducted charges`;
  }
  if (v.direction === 'in') return `Voucher says ${fmt(v.amount)}, bank received ${fmt(b.amount)}`;
  return `Voucher says ${fmt(v.amount)}, bank paid ${fmt(b.amount)}`;
}

/**
 * TB4: same amount and party, opposite direction: the voucher was keyed on the wrong side
 * (e.g. a payment entered as a Receipt). Linked, flagged for review, and the voucher is treated
 * as what the bank shows when matching it to SAP.
 */
export function passWrongSide(ctx) {
  let n = 0;
  const bIdx = dayIndex(ctx.bankLines);
  for (const v of ctx.vouchers) {
    if (!isOpen(v) || v.type === 'journal' || !v.date || v.dupCandidateOf) continue;
    const cands = banksNear(bIdx, v.date).filter((b) => bankOpen(b) && b.direction !== v.direction && b.amount === v.amount
      && dayDiff(v.date, b.date) >= WINDOW.before && dayDiff(v.date, b.date) <= WINDOW.after && partyFit(ctx, v, b) >= 0.75);
    if (cands.length !== 1) continue;
    const b = cands[0];
    ctx.addLink({ left: { source: 'tally', id: v.id }, right: { source: 'bank', id: b.id }, type: 'fuzzy', confidence: 0.6,
      reason: `Same amount and party, but Tally records it as a ${v.type} and the bank shows money ${b.direction}`, rule: 'TB4_WRONG_SIDE', group: v.id });
    v.effectiveType = b.direction === 'in' ? 'receipt' : 'payment';
    ctx.flag('tally', v.id, 'needs_review',
      `Entered as a ${v.type} (${v.direction === 'in' ? 'Debit' : 'Credit'}) but bank line ${b.id} shows money ${b.direction === 'in' ? 'received' : 'paid'}; correct the voucher type`,
      EXCEPTION_PRIORITY.needs_review);
    n++;
  }
  ctx.stat('TB4 wrong side', n);
}

/**
 * TB5: exact amount and date window, but the bank line carries no usable party name
 * (e.g. "NEFT/INV-2231 PART"). Accepted only when the pairing is unique on BOTH sides:
 * one voucher fits the line and one line fits the voucher. Otherwise it is left for a person.
 */
export function passUniqueAmount(ctx) {
  let n = 0;
  const vIdx = dayIndex(ctx.vouchers.filter((v) => isOpen(v) && v.date && !v.dupCandidateOf));
  const bIdx = dayIndex(ctx.bankLines.filter((b) => bankOpen(b) && b.date));
  for (const b of ctx.bankLines) {
    if (!bankOpen(b) || !b.date) continue;
    if (b.parsed.name && b.cls === 'party') continue; // named counter-party that did not fit: do not force
    const vs = vouchersNear(vIdx, b.date).filter((v) => isOpen(v) && v.direction === b.direction && v.amount === b.amount
      && dayDiff(v.date, b.date) >= WINDOW.before && dayDiff(v.date, b.date) <= WINDOW.after);
    if (vs.length !== 1) continue;
    const v = vs[0];
    const bs = banksNear(bIdx, v.date).filter((x) => bankOpen(x) && x.direction === v.direction && x.amount === v.amount
      && dayDiff(v.date, x.date) >= WINDOW.before && dayDiff(v.date, x.date) <= WINDOW.after);
    if (bs.length !== 1) continue;
    ctx.addLink({ left: { source: 'tally', id: v.id }, right: { source: 'bank', id: b.id }, type: 'fuzzy', confidence: 0.7,
      reason: 'Same amount and date window; bank line names no party', rule: 'TB5_UNIQUE_AMOUNT', group: v.id });
    n++;
  }
  ctx.stat('TB5 unique amount, no party name', n);
}
