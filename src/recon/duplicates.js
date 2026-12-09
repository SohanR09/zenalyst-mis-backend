// Duplicate detection.
// Tally: the same payment keyed twice (same ledger, direction, amount, and the same narration or
//        reference, a few days apart). Confirmed only if the bank shows the money moved once.
// SAP:   the same bill posted twice (same party, amounts, and a reference that is the same bill
//        written another way, e.g. "HEH/752/26-27" and "HEH-752").
import { dayDiff } from '../ingest/parsers.js';
import { extractRefs, refParts } from './refs.js';

const DUP_WINDOW_DAYS = 10;

/** Mark the later copy of each suspected Tally duplicate with v.dupCandidateOf = earlier.id */
export function findTallyDuplicateCandidates(ctx) {
  const groups = new Map();
  for (const v of ctx.vouchers) {
    if (v.type === 'journal' || !v.date) continue;
    const k = `${v.ledger}|${v.direction}|${v.amount}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(v);
  }
  let n = 0;
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);
    for (let i = 1; i < g.length; i++) {
      for (let j = 0; j < i; j++) {
        const [a, b] = [g[j], g[i]];
        if (a.dupCandidateOf) continue;
        if (dayDiff(a.date, b.date) > DUP_WINDOW_DAYS) continue;
        const sameText = a.narration.trim().toLowerCase() === b.narration.trim().toLowerCase();
        const ra = extractRefs(a.narration).map((r) => r.key).sort().join();
        const rb = extractRefs(b.narration).map((r) => r.key).sort().join();
        if (sameText || (ra && ra === rb)) { b.dupCandidateOf = a.id; n++; break; }
      }
    }
  }
  return n;
}

/** After bank matching: a later copy that found no bank line while its twin did is a duplicate. */
export function confirmTallyDuplicates(ctx) {
  const confirmed = [];
  for (const v of ctx.vouchers) {
    if (!v.dupCandidateOf) continue;
    const twin = ctx.voucherById.get(v.dupCandidateOf);
    if (v.bankLinks.length === 0 && twin.bankLinks.length > 0) {
      v.duplicateOf = twin.id;
      confirmed.push(v);
    } else if (v.bankLinks.length === 0 && twin.bankLinks.length === 0) {
      v.duplicateOf = twin.id; // neither cleared yet; the second entry is still a duplicate in the books
      confirmed.push(v);
    }
  }
  return confirmed;
}

/** SAP invoices posted twice. Marks inv.duplicateOf on the later document. */
export function findSapDuplicates(ctx) {
  const groups = new Map();
  for (const inv of ctx.invoices) {
    const k = `${inv.partyCode}|${inv.docType}|${inv.net}|${inv.gross}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(inv);
  }
  const found = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => (a.postingDate ?? '').localeCompare(b.postingDate ?? '') || a.seq - b.seq);
    for (let i = 1; i < g.length; i++) {
      const pi = refParts(g[i].reference);
      for (let j = 0; j < i; j++) {
        const pj = refParts(g[j].reference);
        const sameBill = (pi.prefix && pi.prefix === pj.prefix && pi.num === pj.num)
          || String(g[i].reference).toUpperCase() === String(g[j].reference).toUpperCase();
        if (sameBill) { g[i].duplicateOf = g[j].id; found.push(g[i]); break; }
      }
    }
  }
  return found;
}
