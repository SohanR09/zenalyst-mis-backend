// The rule language the LLM compiles plain-English rules into, and the code that evaluates it.
// A small, closed set of operations: the LLM can only combine these, never write code, so a compiled
// rule set is safe to run, easy for a person to read, and gives the same result every time.
//
// Condition:  {"all":[C,…]} | {"any":[C,…]} | {"not":C} | {"field":F,"op":OP,"value":V}
// Value:      {"const":"Materials"}
//             {"field":F, "pick":"first|last|join", "join":";"}
//             {"list":{"field":F,"only_in":F2,"sort":true,"join":";"}}
//             {"extract":{"field":F,"pattern":"regex","group":1}}
//             {"match_party_reference":{"numbers_from":F,"multiple":"blank|first|join"}}
//             {"map":{"field":F,"cases":{"a":"X"},"default":"Y"}}
//             {"template":"{party_id}/{month}"}
//             {"first_of":[Value,…]}
//   any Value may add "transform":["upper"|"lower"|"trim"|"title"]

import { FIELDS } from './fields.js';

export const CONDITION_OPS = {
  eq: 'equals (text: ignoring case; list: any item equals)',
  ne: 'not equal',
  in: 'value is one of a list (list field: any item is in it)',
  not_in: 'value is none of a list',
  contains: 'text contains the value (ignoring case); list contains the value',
  contains_any: 'text contains any of the listed words/phrases (ignoring case)',
  contains_all: 'text contains all of the listed words/phrases',
  not_contains_any: 'text contains none of the listed words/phrases',
  starts_with: 'text starts with the value (ignoring case); value may be a list of prefixes',
  ends_with: 'text ends with the value (ignoring case); value may be a list',
  matches: 'text matches the regular expression (JavaScript syntax, ignoring case)',
  gt: 'greater than (numbers; dates compare as YYYY-MM-DD)', gte: 'greater or equal', lt: 'less than', lte: 'less or equal',
  between: 'value is [low, high], both inclusive',
  is_empty: 'field is empty (no value needed)',
  not_empty: 'field has a value (no value needed)',
  multiple_of: 'number is a whole multiple of the value',
  is_true: 'boolean field is true (no value needed)',
  is_false: 'boolean field is false (no value needed)',
};

export const VALUE_KINDS = ['const', 'field', 'list', 'extract', 'match_party_reference', 'map', 'template', 'first_of'];
export const TRANSFORMS = ['upper', 'lower', 'trim', 'title'];

const regexCache = new Map();
export function compileRegex(pattern) {
  if (!regexCache.has(pattern)) regexCache.set(pattern, new RegExp(pattern, 'i'));
  return regexCache.get(pattern);
}

const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);
const asText = (v) => (Array.isArray(v) ? v.join(' ') : v == null ? '' : String(v));
const lc = (v) => asText(v).toLowerCase();
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const listOf = (v) => (Array.isArray(v) ? v : [v]);

function compare(a, b) {
  if (isDate(a) || isDate(b)) return String(a).localeCompare(String(b));
  const x = Number(a);
  const y = Number(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  return x - y;
}

/** Evaluate a condition against a record view. */
export function test(cond, rec) {
  if (!cond || cond === true) return true;
  if (cond.all) return cond.all.every((c) => test(c, rec));
  if (cond.any) return cond.any.some((c) => test(c, rec));
  if (cond.not) return !test(cond.not, rec);
  const v = rec[cond.field];
  const want = cond.value;
  switch (cond.op) {
    case 'eq': return Array.isArray(v) ? v.some((x) => lc(x) === lc(want)) : typeof want === 'number' ? Number(v) === want : lc(v) === lc(want);
    case 'ne': return !test({ ...cond, op: 'eq' }, rec);
    case 'in': return listOf(want).some((w) => test({ field: cond.field, op: 'eq', value: w }, rec));
    case 'not_in': return !test({ ...cond, op: 'in' }, rec);
    case 'contains': return Array.isArray(v) ? v.some((x) => lc(x) === lc(want)) : lc(v).includes(lc(want));
    case 'contains_any': return listOf(want).some((w) => lc(v).includes(lc(w)));
    case 'contains_all': return listOf(want).every((w) => lc(v).includes(lc(w)));
    case 'not_contains_any': return !listOf(want).some((w) => lc(v).includes(lc(w)));
    case 'starts_with': return listOf(want).some((w) => lc(v).startsWith(lc(w)));
    case 'ends_with': return listOf(want).some((w) => lc(v).endsWith(lc(w)));
    case 'matches': return compileRegex(want).test(asText(v));
    case 'gt': return !isEmpty(v) && compare(v, want) > 0;
    case 'gte': return !isEmpty(v) && compare(v, want) >= 0;
    case 'lt': return !isEmpty(v) && compare(v, want) < 0;
    case 'lte': return !isEmpty(v) && compare(v, want) <= 0;
    case 'between': return !isEmpty(v) && compare(v, want[0]) >= 0 && compare(v, want[1]) <= 0;
    case 'is_empty': return isEmpty(v);
    case 'not_empty': return !isEmpty(v);
    case 'multiple_of': return !isEmpty(v) && Number(want) > 0 && Math.round(Number(v) * 100) % Math.round(Number(want) * 100) === 0;
    case 'is_true': return v === true;
    case 'is_false': return v === false;
    default: throw new Error(`Unknown operator ${cond.op}`);
  }
}

function applyTransforms(value, transforms) {
  if (value == null || !transforms?.length) return value;
  let s = String(value);
  for (const t of transforms) {
    if (t === 'upper') s = s.toUpperCase();
    else if (t === 'lower') s = s.toLowerCase();
    else if (t === 'trim') s = s.trim();
    else if (t === 'title') s = s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return s;
}

/**
 * Evaluate a value expression. Returns {value, note}; note explains a blank or a doubtful result
 * (for example two bills with the same number) so it can be reported instead of guessed.
 */
export function evaluate(expr, rec) {
  if (expr == null) return { value: null };
  if (typeof expr !== 'object') return { value: String(expr) };
  let out;
  if ('const' in expr) out = { value: expr.const == null ? null : String(expr.const) };
  else if ('field' in expr) {
    const v = rec[expr.field];
    if (Array.isArray(v)) {
      const pick = expr.pick ?? 'first';
      out = { value: v.length ? (pick === 'join' ? v.join(expr.join ?? ';') : pick === 'last' ? v[v.length - 1] : v[0]) : null };
      if (v.length > 1 && pick === 'first') out.note = `${v.length} values in ${expr.field}; used the first`;
    } else out = { value: isEmpty(v) ? null : String(v) };
  } else if (expr.list) {
    // A list field, optionally kept only where it also appears in another list field, sorted and joined.
    const { field, only_in: onlyIn, sort = false, join = ';' } = expr.list;
    let items = Array.isArray(rec[field]) ? rec[field] : isEmpty(rec[field]) ? [] : [String(rec[field])];
    if (onlyIn) {
      const allowed = new Set((Array.isArray(rec[onlyIn]) ? rec[onlyIn] : [rec[onlyIn]]).map((x) => lc(x)));
      items = items.filter((x) => allowed.has(lc(x)));
    }
    items = [...new Set(items)];
    if (sort) items = items.slice().sort();
    out = { value: items.length ? items.join(join) : null };
  } else if (expr.extract) {
    const { field, pattern, group = 1 } = expr.extract;
    const m = asText(rec[field]).match(compileRegex(pattern));
    out = { value: m ? (m[group] ?? m[0]) : null };
  } else if (expr.match_party_reference) {
    out = matchPartyReference(rec, expr.match_party_reference);
  } else if (expr.map) {
    const { field, cases = {}, default: dflt = null } = expr.map;
    const key = Object.keys(cases).find((k) => lc(k) === lc(rec[field]));
    if (key != null) out = { value: String(cases[key]) };
    else if (dflt != null && typeof dflt === 'object') out = evaluate(dflt, rec); // default may be another value expression
    else out = { value: dflt == null ? null : String(dflt) };
  } else if (expr.template != null) {
    let missing = false;
    const s = String(expr.template).replace(/\{(\w+)\}/g, (_, f) => {
      const v = rec[f];
      if (isEmpty(v)) missing = true;
      return asText(v);
    });
    out = { value: missing ? null : s, note: missing ? 'template field empty' : undefined };
  } else if (expr.first_of) {
    const notes = [];
    out = { value: null };
    for (const e of expr.first_of) {
      const r = evaluate(e, rec);
      if (r.note) notes.push(r.note);
      if (!isEmpty(r.value)) { out = r; break; }
    }
    if (isEmpty(out.value) && notes.length) out.note = notes.join('; ');
  } else {
    throw new Error(`Unknown value expression: ${JSON.stringify(expr).slice(0, 80)}`);
  }
  return { ...out, value: applyTransforms(out.value, expr.transform) };
}

/**
 * "The remitter wrote only the bill number": find the one SAP reference of this record's party whose
 * number part equals a number written on the record. Two bills with that number -> blank + note.
 */
function matchPartyReference(rec, { numbers_from: field = 'trailing_numbers', multiple = 'blank' }) {
  const nums = [...new Set((Array.isArray(rec[field]) ? rec[field] : asText(rec[field]).match(/\d+/g) ?? [])
    .map((n) => String(Number(n))))];
  if (!nums.length) return { value: null };
  if (!rec.party_references?.length) return { value: null, note: 'party unknown, so the bill number cannot be resolved' };
  // GPS/636/26-27 -> 636 ; INV-2113 -> 2113 (the year part is never the bill number)
  const numberOf = (ref) => { const p = String(ref).match(/\d+/); return p ? String(Number(p[0])) : null; };
  const resolved = [];
  for (const n of nums) {
    const hits = [...new Set(rec.party_references.filter((r) => numberOf(r) === n))];
    if (hits.length > 1) return { value: null, note: `bill number ${n} fits ${hits.length} bills of the party (${hits.join(', ')})` };
    if (hits.length === 1) resolved.push(hits[0]);
  }
  if (!resolved.length) return { value: null, note: `no bill of party ${rec.party_id} has number ${nums.join(' or ')}` };
  if (resolved.length === 1) return { value: resolved[0] };
  if (multiple === 'first') return { value: resolved[0], note: `${resolved.length} bills quoted; used the first` };
  if (multiple === 'join') return { value: resolved.join(';') };
  return { value: null, note: `the line quotes ${resolved.length} bills (${resolved.join(', ')})` };
}

export const KNOWN_FIELDS = Object.keys(FIELDS);
