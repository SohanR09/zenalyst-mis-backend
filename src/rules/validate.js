// Checks a compiled rule set before anything is applied: every field and operator must exist, every
// regular expression must compile, ids must be unique. The errors go back to the LLM for a retry,
// and anything still wrong is reported, never run.

import { CONDITION_OPS, VALUE_KINDS, TRANSFORMS, compileRegex, KNOWN_FIELDS } from './operators.js';

const NO_VALUE_OPS = new Set(['is_empty', 'not_empty', 'is_true', 'is_false']);
const LIST_VALUE_OPS = new Set(['in', 'not_in', 'contains_any', 'contains_all', 'not_contains_any']);

/** Fill in missing sections so the rest of the code can rely on the shape. */
export function normalizeRuleSet(rs) {
  const section = (s) => ({ rules: Array.isArray(s?.rules) ? s.rules : [], default: s?.default ?? null });
  return {
    version: rs?.version ?? 1,
    category: section(rs?.category),
    reference: section(rs?.reference),
    flags: Array.isArray(rs?.flags) ? rs.flags : [],
    ambiguities: Array.isArray(rs?.ambiguities) ? rs.ambiguities : [],
    unsupported: Array.isArray(rs?.unsupported) ? rs.unsupported : [],
  };
}

function checkCondition(c, where, errors) {
  if (c == null || c === true) return;
  if (typeof c !== 'object') { errors.push(`${where}: condition must be an object`); return; }
  if (c.all || c.any) {
    const list = c.all ?? c.any;
    if (!Array.isArray(list) || !list.length) errors.push(`${where}: "all"/"any" needs a non-empty list`);
    else list.forEach((x, i) => checkCondition(x, `${where}.${c.all ? 'all' : 'any'}[${i}]`, errors));
    return;
  }
  if (c.not) { checkCondition(c.not, `${where}.not`, errors); return; }
  if (!KNOWN_FIELDS.includes(c.field)) errors.push(`${where}: unknown field "${c.field}"`);
  if (!(c.op in CONDITION_OPS)) { errors.push(`${where}: unknown operator "${c.op}"`); return; }
  if (!NO_VALUE_OPS.has(c.op) && c.value === undefined) errors.push(`${where}: operator "${c.op}" needs a value`);
  if (LIST_VALUE_OPS.has(c.op) && !Array.isArray(c.value)) errors.push(`${where}: operator "${c.op}" needs a list value`);
  const blankWord = (x) => x === '' || (typeof x === 'string' && /^(empty|blank|null|none)$/i.test(x.trim()));
  if (['eq', 'ne', 'in', 'not_in'].includes(c.op) && (Array.isArray(c.value) ? c.value.some(blankWord) : blankWord(c.value))) {
    errors.push(`${where}: compares ${c.field} with ${JSON.stringify(c.value)}; a blank field is tested with "is_empty" / "not_empty", never by comparing it to a word`);
  }
  if (c.op === 'between' && !(Array.isArray(c.value) && c.value.length === 2)) errors.push(`${where}: "between" needs [low, high]`);
  if (c.op === 'matches') {
    try { compileRegex(String(c.value)); } catch (e) { errors.push(`${where}: bad regular expression ${JSON.stringify(c.value)} (${e.message})`); }
  }
}

function checkValue(v, where, errors) {
  if (v == null) { errors.push(`${where}: missing value`); return; }
  if (typeof v !== 'object') return; // a bare string is treated as a constant
  const kind = VALUE_KINDS.find((k) => k in v);
  if (!kind) { errors.push(`${where}: value must use one of ${VALUE_KINDS.join(', ')}`); return; }
  if (v.transform && (!Array.isArray(v.transform) || v.transform.some((t) => !TRANSFORMS.includes(t)))) errors.push(`${where}: transform must be a list of ${TRANSFORMS.join(', ')}`);
  if (kind === 'field' && !KNOWN_FIELDS.includes(v.field)) errors.push(`${where}: unknown field "${v.field}"`);
  if (kind === 'list') {
    if (!KNOWN_FIELDS.includes(v.list?.field)) errors.push(`${where}: list has unknown field "${v.list?.field}"`);
    if (v.list?.only_in && !KNOWN_FIELDS.includes(v.list.only_in)) errors.push(`${where}: list.only_in has unknown field "${v.list.only_in}"`);
  }
  if (kind === 'extract') {
    if (!KNOWN_FIELDS.includes(v.extract?.field)) errors.push(`${where}: extract has unknown field "${v.extract?.field}"`);
    try { compileRegex(String(v.extract?.pattern)); } catch (e) { errors.push(`${where}: bad regular expression in extract (${e.message})`); }
  }
  if (kind === 'match_party_reference' && v.match_party_reference?.numbers_from && !KNOWN_FIELDS.includes(v.match_party_reference.numbers_from)) {
    errors.push(`${where}: match_party_reference has unknown field "${v.match_party_reference.numbers_from}"`);
  }
  if (kind === 'match_party_reference' && v.match_party_reference?.multiple && !['blank', 'first', 'join'].includes(v.match_party_reference.multiple)) {
    errors.push(`${where}: match_party_reference "multiple" must be blank, first or join`);
  }
  if (kind === 'map' && !KNOWN_FIELDS.includes(v.map?.field)) errors.push(`${where}: map has unknown field "${v.map?.field}"`);
  if (kind === 'map' && v.map?.default != null && typeof v.map.default === 'object') checkValue(v.map.default, `${where}.map.default`, errors);
  if (kind === 'map' && v.map?.cases && Object.values(v.map.cases).some((x) => x != null && typeof x === 'object')) errors.push(`${where}: map cases must be plain text values`);
  if (kind === 'template') {
    for (const [, f] of String(v.template).matchAll(/\{(\w+)\}/g)) if (!KNOWN_FIELDS.includes(f)) errors.push(`${where}: template uses unknown field "${f}"`);
  }
  if (kind === 'first_of') {
    if (!Array.isArray(v.first_of) || !v.first_of.length) errors.push(`${where}: first_of needs a non-empty list`);
    else v.first_of.forEach((x, i) => checkValue(x, `${where}.first_of[${i}]`, errors));
  }
}

/** Returns a list of errors; empty means the rule set can be applied. */
export function validateRuleSet(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return ['The rule set must be a JSON object'];
  const rs = normalizeRuleSet(raw);
  const ids = new Set();
  const seeId = (id, where) => {
    if (!id) errors.push(`${where}: missing id`);
    else if (ids.has(id)) errors.push(`${where}: duplicate id "${id}"`);
    ids.add(id);
  };
  for (const name of ['category', 'reference']) {
    rs[name].rules.forEach((r, i) => {
      const where = `${name}.rules[${i}]${r?.id ? ` (${r.id})` : ''}`;
      seeId(r?.id, where);
      checkCondition(r?.when, `${where}.when`, errors);
      checkValue(r?.value, `${where}.value`, errors);
      if (r?.otherwise != null && typeof r.otherwise !== 'boolean') errors.push(`${where}: "otherwise" must be true or false`);
    });
    if (rs[name].default != null) checkValue(rs[name].default.value ?? rs[name].default, `${name}.default`, errors);
  }
  rs.flags.forEach((f, i) => {
    const where = `flags[${i}]${f?.id ? ` (${f.id})` : ''}`;
    seeId(f?.id, where);
    if (!f?.flag || typeof f.flag !== 'string') errors.push(`${where}: missing flag name`);
    checkCondition(f?.when, `${where}.when`, errors);
  });
  return errors;
}
