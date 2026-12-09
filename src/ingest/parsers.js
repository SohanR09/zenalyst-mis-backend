// Low-level value parsers shared by every source.
// Amounts are kept as integer paise (1 rupee = 100 paise) everywhere inside the
// engine, so equality checks are exact and never suffer from float drift.

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const pad = (n) => String(n).padStart(2, '0');

function isValidYmd(y, m, d) {
  if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Parse any date format seen in the pack into ISO "YYYY-MM-DD".
 * Supported: 21.05.2026 (SAP), 4-Jul-26 / 04-Jul-2026 (Tally), 2026-07-14 (Tally, sometimes),
 * 04/07/2026 (bank, day first), 04-07-2026. Numeric forms are read day-first (Indian convention).
 * Returns null when the value cannot be parsed.
 */
export function parseDate(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  let m;
  // ISO: 2026-07-14 (optionally with a time part)
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/))) {
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    return isValidYmd(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  // 4-Jul-26, 04 Jul 2026, 4/Jul/26
  if ((m = s.match(/^(\d{1,2})[-\s/.]([A-Za-z]{3,4})[-\s/.,]*(\d{2}|\d{4})$/))) {
    const mo = MONTHS[m[2].toLowerCase()];
    let y = +m[3];
    if (y < 100) y += 2000;
    const d = +m[1];
    return mo && isValidYmd(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  // 21.05.2026, 04/07/2026, 04-07-2026, 4/7/26 (day first)
  if ((m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/))) {
    let [d, mo, y] = [+m[1], +m[2], +m[3]];
    if (y < 100) y += 2000;
    if (isValidYmd(y, mo, d)) return `${y}-${pad(mo)}-${pad(d)}`;
    // Fall back to month-first only when day-first is impossible (e.g. 07/25/2026)
    if (isValidYmd(y, d, mo)) return `${y}-${pad(d)}-${pad(mo)}`;
    return null;
  }
  return null;
}

/**
 * Parse an amount into integer paise. Handles Indian grouping ("16,11,944.26"),
 * currency symbols, spaces, "Dr/Cr" suffixes and accounting negatives "(1,234.00)".
 * Blank -> null.
 */
export function parseAmountPaise(value) {
  if (value == null) return null;
  let s = String(value).trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/₹|rs\.?|inr|\s|,/gi, '').replace(/(dr|cr)$/i, '');
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [intPart, frac = ''] = s.split('.');
  const paise = Number(intPart) * 100 + Math.round(Number(`0.${frac || '0'}`) * 100);
  return negative ? -paise : paise;
}

export const paiseToRupees = (p) => (p == null ? null : Math.round(p) / 100);

/** Format paise as a plain 2-decimal string, e.g. 105686.66 */
export const fmt = (p) => (p / 100).toFixed(2);

/** Whole days between two ISO dates (b - a). */
export function dayDiff(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

export const monthOf = (iso) => (iso ? iso.slice(0, 7) : null);

/** Last calendar day of a "YYYY-MM" month as ISO date. */
export function monthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 0));
  return `${y}-${pad(m)}-${pad(d.getUTCDate())}`;
}
