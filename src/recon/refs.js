// Reference extraction from free text (Tally narrations, bank descriptions)
// and normalisation of SAP references so they can be compared.

/** Canonical key for a SAP reference: "SBC/897/26-27" -> "SBC/897/26-27", "INV-2113" -> "INV-2113". */
export function refKey(ref) {
  if (!ref) return null;
  const s = String(ref).toUpperCase().replace(/\s+/g, '');
  const inv = s.match(/^INV[-/.#:]?(?:NO\.?)?(\d{2,6})$/);
  if (inv) return `INV-${inv[1]}`;
  return s;
}

/** Split a vendor bill reference into its parts: SBC/897/26-27 -> {prefix:'SBC', num:'897', year:'26-27'} */
export function refParts(ref) {
  const s = String(ref ?? '').toUpperCase().replace(/\s+/g, '');
  let m = s.match(/^INV-?(\d+)$/);
  if (m) return { prefix: 'INV', num: m[1], year: null };
  m = s.match(/^([A-Z]{2,6})[/-](\d{1,6})(?:[/-](\d{2}-\d{2}))?$/);
  if (m) return { prefix: m[1], num: m[2], year: m[3] ?? null };
  return { prefix: null, num: null, year: null };
}

const VENDOR_REF_RE = /\b([A-Z]{2,6})\s*[/-]\s*(\d{1,6})(?:\s*\/\s*(\d{2}-\d{2}))?/g;
const INV_RE = /\bINV(?:OICE)?[\s.\-:#/]*(?:NO\.?\s*)?(\d{3,6})((?:\s*(?:,|&|AND)\s*\d{3,6})*)/gi;

/**
 * Find every invoice / bill reference written in a narration.
 * Returns [{key, prefix, num, year, text}], where `key` is comparable with refKey().
 */
export function extractRefs(text) {
  const s = String(text ?? '');
  const out = [];
  const seen = new Set();
  const push = (r) => { if (!seen.has(r.key)) { seen.add(r.key); out.push(r); } };
  for (const m of s.toUpperCase().matchAll(INV_RE)) {
    push({ key: `INV-${m[1]}`, prefix: 'INV', num: m[1], year: null, text: m[0].trim() });
    if (m[2]) {
      for (const n of m[2].match(/\d{3,6}/g) ?? []) push({ key: `INV-${n}`, prefix: 'INV', num: n, year: null, text: n });
    }
  }
  for (const m of s.toUpperCase().matchAll(VENDOR_REF_RE)) {
    if (m[1] === 'INV' || m[1] === 'CHQ' || m[1] === 'NEFT' || m[1] === 'RTGS') continue;
    const key = m[3] ? `${m[1]}/${m[2]}/${m[3]}` : `${m[1]}-${m[2]}`;
    push({ key, prefix: m[1], num: m[2], year: m[3] ?? null, text: m[0] });
    // "HEH-752" style refs are also tried in slash form against SAP
  }
  return out;
}

export const isPartPayment = (text) => /\bpart(?:ial)?\b|\bpart\s*pay|\binstal?ment\b|\bbalance\b/i.test(String(text ?? ''));

export function chequeNo(text) {
  const m = String(text ?? '').match(/ch(?:q|eque)\.?\s*(?:no\.?)?\s*(\d{4,8})/i);
  return m ? m[1] : null;
}
