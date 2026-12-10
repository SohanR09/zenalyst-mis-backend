// Applies a validated rule set to every record view. Plain code, no LLM: the same rules and the same
// data always give the same standard records.
//
// category / reference: rules are tried in order; the first one whose condition holds and that gives a
//   value wins. A rule marked "otherwise": true is a catch-all and is only tried when nothing before it won. If a LATER rule also holds and gives a DIFFERENT value, the two rules overlap: the record
//   keeps the first value (the order the rules file implies) and the overlap is reported as a conflict.
// flags: every rule whose condition holds adds its flag; flags are sorted and joined with ";".
// Every value records the id of the rule that produced it (rule_trace).

import crypto from 'node:crypto';
import { test, evaluate } from './operators.js';
import { normalizeRuleSet } from './validate.js';

export const STANDARD_COLUMNS = ['source', 'source_id', 'txn_date', 'party_id', 'direction', 'amount', 'category', 'reference', 'flags'];

const MAX_EXAMPLES = 5;

/** Hash of a standard row and where its values came from: equal hash = nothing to rewrite. */
export function rowHash(row) {
  return crypto.createHash('sha1').update(JSON.stringify([STANDARD_COLUMNS.map((c) => row[c]), row.rule_trace])).digest('hex');
}

export function applyRuleSet(raw, views) {
  const rs = normalizeRuleSet(raw);
  const conflicts = new Map(); // key -> {field, rules, values, count, examples}
  const unresolved = new Map(); // rule id -> {field, rule, count, examples, notes}
  const usage = new Map(); // rule id -> {matched, used}
  const use = (id, k) => { const u = usage.get(id) ?? { matched: 0, used: 0 }; u[k] += 1; usage.set(id, u); };

  const pickField = (name, rec) => {
    const section = rs[name];
    let win = null;
    for (const rule of section.rules) {
      // An "otherwise" rule ("every other vendor is …") only fills in when nothing before it did.
      if (win && rule.otherwise) continue;
      if (!test(rule.when, rec)) continue;
      use(rule.id, 'matched');
      const r = evaluate(rule.value, rec);
      if (r.value == null || r.value === '') {
        if (r.note) {
          const u = unresolved.get(rule.id) ?? { field: name, rule: rule.id, text: rule.text ?? '', count: 0, examples: [], notes: new Set() };
          u.count += 1;
          if (u.examples.length < MAX_EXAMPLES) u.examples.push(`${rec.source}:${rec.source_id}`);
          if (u.notes.size < 3) u.notes.add(r.note);
          unresolved.set(rule.id, u);
        }
        continue;
      }
      if (!win) { win = { value: r.value, rule: rule.id, note: r.note }; use(rule.id, 'used'); continue; }
      if (String(r.value).toLowerCase() !== String(win.value).toLowerCase()) {
        const key = `${name}|${win.rule}|${rule.id}`;
        const c = conflicts.get(key) ?? { field: name, rules: [win.rule, rule.id], values: new Set(), count: 0, examples: [] };
        c.values.add(win.value); c.values.add(r.value);
        c.count += 1;
        if (c.examples.length < MAX_EXAMPLES) c.examples.push(`${rec.source}:${rec.source_id}`);
        conflicts.set(key, c);
      }
    }
    if (!win && section.default != null) {
      const d = section.default.value ?? section.default;
      const r = evaluate(d, rec);
      if (r.value != null && r.value !== '') win = { value: r.value, rule: section.default.id ?? 'default' };
    }
    return win;
  };

  const rows = views.map((rec) => {
    const row = buildRow(rec);
    row.row_hash = rowHash(row);
    return row;
  });

  function buildRow(base) {
    // Outputs become readable as they are produced: reference rules see the category; flag rules see both.
    const cat = pickField('category', base);
    const withCat = { ...base, category: cat?.value ?? '' };
    const ref = pickField('reference', withCat);
    const rec = { ...withCat, reference: ref?.value ?? '' };
    const flagHits = [];
    for (const f of rs.flags) {
      if (test(f.when, rec)) { flagHits.push(f); use(f.id, 'matched'); use(f.id, 'used'); }
    }
    const flags = [...new Set(flagHits.map((f) => f.flag))].sort();
    return {
      source: rec.source,
      source_id: rec.source_id,
      txn_date: rec.txn_date,
      party_id: rec.party_id,
      direction: rec.direction,
      amount: Number(rec.amount ?? 0).toFixed(2),
      category: cat?.value ?? '',
      reference: ref?.value ?? '',
      flags: flags.join(';'),
      rule_trace: {
        category: cat ? cat.rule : null,
        reference: ref ? ref.rule : null,
        ...(ref?.note ? { reference_note: ref.note } : {}),
        flags: Object.fromEntries(flagHits.map((f) => [f.flag, f.id])),
      },
    };
  }

  const ruleText = (id) => [...rs.category.rules, ...rs.reference.rules, ...rs.flags].find((r) => r.id === id)?.text ?? '';
  const issues = [
    ...rs.ambiguities.map((a) => ({ type: 'unclear_rule', severity: 'warning', text: a.text ?? a.rule ?? '', message: a.issue ?? a.message ?? String(a) })),
    ...rs.unsupported.map((u) => ({ type: 'unsupported_rule', severity: 'error', text: u.text ?? u.rule ?? '', message: u.reason ?? u.message ?? String(u) })),
    ...[...conflicts.values()].map((c) => ({
      type: 'conflict', severity: 'warning', field: c.field, rules: c.rules, rule_texts: c.rules.map(ruleText),
      values: [...c.values], records: c.count, examples: c.examples,
      message: `${c.count} record(s) match both ${c.rules[0]} and ${c.rules[1]} with different ${c.field} values (${[...c.values].join(' vs ')}). The first rule was used.`,
    })),
    ...[...unresolved.values()].map((u) => ({
      type: 'unresolved_value', severity: 'info', field: u.field, rules: [u.rule], rule_texts: [u.text], records: u.count, examples: u.examples,
      message: `${u.count} record(s) matched ${u.rule} but no ${u.field} could be worked out: ${[...u.notes].join('; ')}`,
    })),
    ...[...rs.category.rules, ...rs.reference.rules, ...rs.flags].filter((r) => !usage.get(r.id)?.matched).map((r) => ({
      type: 'unused_rule', severity: 'info', rules: [r.id], rule_texts: [r.text ?? ''], records: 0,
      message: `${r.id} did not match any record in this data`,
    })),
  ];

  const stats = {
    records: rows.length,
    by_source: count(rows, (r) => r.source),
    by_category: count(rows, (r) => r.category || '(blank)'),
    with_reference: rows.filter((r) => r.reference).length,
    by_flag: count(rows.flatMap((r) => (r.flags ? r.flags.split(';') : [])), (f) => f),
    rule_usage: Object.fromEntries([...usage.entries()].sort()),
  };
  return { rows, issues, stats };
}

function count(xs, key) {
  const m = {};
  for (const x of xs) { const k = key(x); m[k] = (m[k] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]));
}
