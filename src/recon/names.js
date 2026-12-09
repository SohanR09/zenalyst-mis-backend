// Party-name matching across the three systems.
// The same party is written differently in each file, e.g.
//   SAP:   "Kaveri Ready Mix Concrete Pvt Ltd"
//   Tally: "Kaveri RMC Pvt Ltd"
//   Bank:  "KAVERI READY MIX CONCR" (truncated by the remitting bank)
// nameScore() returns 0..1: how well a short/abbreviated name fits a full name.

const STOPWORDS = new Set([
  'PVT', 'PRIVATE', 'LTD', 'LIMITED', 'LLP', 'P', 'THE', 'M', 'S', 'MS', 'AND', 'CO', 'COMPANY', 'INC', 'OF',
]);

export function cleanName(s) {
  return String(s ?? '')
    .toUpperCase()
    .replace(/&/g, ' AND ')
    .replace(/\(P\)/g, ' PVT ')
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function nameTokens(s) {
  return cleanName(s).split(' ').filter((t) => t && !STOPWORDS.has(t) && !/\d/.test(t));
}

const squash = (tokens) => tokens.join('');

function tokenMatches(q, target, i) {
  const t = target[i];
  if (q === t) return 1;
  if (q.length >= 3 && t.startsWith(q)) return 0.9; // abbreviation / truncation: DEV -> DEVELOPERS
  if (t.length >= 4 && q.startsWith(t)) return 0.85; // SANITARYWARE vs SANITARY
  // Shared stem: PAINTERS vs PAINTING, LABS vs LABORATORIES
  let k = 0;
  while (k < q.length && k < t.length && q[k] === t[k]) k++;
  if (k >= 3 && k >= 0.6 * Math.min(q.length, t.length)) return 0.75;
  return 0;
}

function matchAt(q, target) {
  let best = 0;
  for (let i = 0; i < target.length; i++) {
    best = Math.max(best, tokenMatches(q, target, i));
    // Initials of consecutive tokens: RMC = Ready Mix Concrete, OA = Owners Association
    if (q.length >= 2 && q.length <= 4 && i + q.length <= target.length) {
      const initials = target.slice(i, i + q.length).map((x) => x[0]).join('');
      if (initials === q) best = Math.max(best, 0.9);
    }
    // Joined words: SAIKRUPA = SAI + KRUPA, ROADLINES = ROAD + LINES
    for (let n = 2; n <= 3 && i + n <= target.length; n++) {
      const joined = target.slice(i, i + n).join('');
      if (joined === q) best = Math.max(best, 1);
      else if (q.length >= 5 && joined.startsWith(q)) best = Math.max(best, 0.85);
    }
    if (best === 1) break;
  }
  return best;
}

/**
 * How well does `query` (a Tally ledger or a bank-description name) describe `full`
 * (usually the SAP master name)? 1 = certain, 0 = unrelated.
 */
// nameScore is called for every voucher/bank-line candidate pair, but there are only a few hundred
// distinct name pairs, so results are memoised.
const scoreCache = new Map();
export function nameScore(query, full) {
  const key = `${query}\u0000${full}`;
  let v = scoreCache.get(key);
  if (v === undefined) {
    if (scoreCache.size > 200000) scoreCache.clear();
    v = computeNameScore(query, full);
    scoreCache.set(key, v);
  }
  return v;
}

function computeNameScore(query, full) {
  let q = nameTokens(query);
  // A bank cuts names at a fixed width, which can leave a stub such as "AN" (AND), "L" (LLP), "LT" (LTD).
  if (q.length > 1) {
    const last = q[q.length - 1];
    if (last.length <= 3 && [...STOPWORDS].some((w) => w.length > last.length && w.startsWith(last))) q = q.slice(0, -1);
  }
  const t = nameTokens(full);
  if (!q.length || !t.length) return 0;
  const sq = squash(q);
  const st = squash(t);
  if (sq === st) return 1;
  // Bank descriptions are cut at a fixed width, so a prefix of the full name is a strong signal.
  if (sq.length >= 8 && st.startsWith(sq)) return 0.97;
  let sum = 0;
  q.forEach((tok) => { sum += matchAt(tok, t); });
  let score = sum / q.length;
  // Penalise when the query only covers a small part of a long target name
  // (stops "DECCAN" alone matching every Deccan company equally well).
  const coverage = Math.min(1, sq.length / Math.max(1, st.length));
  score *= 0.8 + 0.2 * Math.min(1, coverage * 1.6);
  // The first token carries the identity of most Indian business names.
  if (matchAt(q[0], t) === 0) score *= 0.6;
  if (sq.length >= 6 && st.includes(sq)) score = Math.max(score, 0.9);
  return Math.round(score * 1000) / 1000;
}

/**
 * Pull the counter-party name out of a bank description:
 *  "RTGS CR-KARB0626117-KANCHI EDUCATIONAL SOC INV-2113" -> "KANCHI EDUCATIONAL SOC"
 *  "CHQ PAID-000341-SAI KRUPA EARTHWORKS"                -> "SAI KRUPA EARTHWORKS"
 * Also returns the trailing tokens (invoice / bill numbers) the remitter added.
 */
export function parseBankDescription(desc) {
  const d = String(desc ?? '').toUpperCase().trim();
  let m = d.match(/^(NEFT|RTGS|IMPS|UPI|FT|TRF)\s*(CR|DR)?\s*-\s*([A-Z]{4}0[A-Z0-9]{6})?\s*-?\s*(.*)$/);
  let mode = null;
  let rest = null;
  if (m) { mode = m[1]; rest = m[4]; } else if ((m = d.match(/^(CHQ PAID|CHQ DEP|CLG CR|CLG DR|CHQ)\s*-\s*(\d+)\s*-\s*(.*)$/))) {
    mode = 'CHQ'; rest = m[3];
  }
  if (rest == null) return { mode: null, name: null, refTokens: [], cheque: null };
  const tokens = rest.split(/\s+/).filter(Boolean);
  const nameParts = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    const tk = tokens[i];
    if (/\d/.test(tk) || /^(INV|BILL|REF|PART|AGAINST|TOWARDS)$/.test(tk.replace(/[^A-Z]/g, ''))) break;
    nameParts.push(tk);
  }
  const chequeMatch = d.match(/^(?:CHQ PAID|CLG CR|CLG DR|CHQ DEP)\s*-\s*(\d+)/);
  return {
    mode,
    name: nameParts.join(' ') || null,
    refTokens: tokens.slice(i),
    cheque: chequeMatch ? chequeMatch[1] : null,
  };
}

/** Damerau-style "is this a likely typo of that" test for short reference numbers. */
export function looksLikeTypo(a, b) {
  if (!a || !b || a === b) return a === b;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return true; // one wrong digit
    if (diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]) return true; // swap
    return false;
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true; // one extra digit
  return false;
}
