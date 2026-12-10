// Turns a plain-English rules file into a rule set (JSON) the engine can run. This is the only step
// that uses an LLM, and it runs once per rules file:
//   1. hash the rules text (+ model + prompt version); a cached rule set with that hash is reused,
//      so the same rules never cost a second call and always give the same rule set;
//   2. otherwise ask the LLM, validate the answer, and send the validation errors back for a fix
//      (up to MAX_FIXES times);
//   3. save the rule set for a person to review (rules_compiled.json / rules_review.md) and cache it.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FIELDS } from './fields.js';
import { CONDITION_OPS, TRANSFORMS } from './operators.js';
import { validateRuleSet, normalizeRuleSet } from './validate.js';
import { createLlm, llmSettings, parseJsonAnswer } from './llm.js';
import { applyRuleSet } from './apply.js';

export const PROMPT_VERSION = 'rules-v4';
const MAX_FIXES = 2;
const MAX_DATA_CHECKS = 1;

export const rulesHash = (text, model) => crypto.createHash('sha256').update(`${PROMPT_VERSION}\n${model}\n${text}`).digest('hex');

/**
 * Data check (one round): apply the valid rule set to the real records and show the model what each rule
 * actually catches, plus any overlaps, so it can correct conditions that are too wide or too narrow.
 * Returns null when there is nothing to show (no records).
 */
function dataCheckFeedback(ruleSet, views) {
  if (!views?.length) return null;
  const { rows, issues, stats } = applyRuleSet(ruleSet, views);
  const byKey = new Map(views.map((v) => [`${v.source}:${v.source_id}`, v]));
  const label = (v) => `${v.source}:${v.source_id}${v.party_name ? ` "${v.party_name}"` : v.ledger ? ` "${v.ledger}"` : v.description ? ` "${v.description.slice(0, 40)}"` : ''}`;
  const summarise = (pick) => {
    const hit = rows.filter(pick);
    const bySource = {};
    for (const r of hit) bySource[r.source] = (bySource[r.source] ?? 0) + 1;
    const step = Math.max(1, Math.floor(hit.length / 3));
    const ex = hit.filter((_, i) => i % step === 0).slice(0, 3).map((r) => label(byKey.get(`${r.source}:${r.source_id}`)));
    return `${hit.length} of ${rows.length} (${Object.entries(bySource).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'})${ex.length ? `; e.g. ${ex.join('; ')}` : ''}`;
  };
  const rs = normalizeRuleSet(ruleSet);
  const lines = [];
  for (const r of rs.category.rules) lines.push(`- category ${r.id} -> ${JSON.stringify(r.value?.const ?? r.value)}: ${summarise((x) => x.rule_trace.category === r.id)}`);
  if (rs.category.default) lines.push(`- category default: ${summarise((x) => x.rule_trace.category === (rs.category.default.id ?? 'default'))}`);
  for (const f of rs.flags) lines.push(`- flag ${f.id} "${f.flag}": ${summarise((x) => x.rule_trace.flags[f.flag] === f.id)}`);
  const conflicts = issues.filter((i) => i.type === 'conflict').map((c) => {
    const names = [...new Set(c.examples.map((k) => byKey.get(k)).filter(Boolean).map((v) => v.party_name || v.ledger || v.description).filter(Boolean))].slice(0, 5);
    return `- ${c.records} record(s) match both ${c.rules[0]} (${c.field} = ${c.values[0]}) and ${c.rules[1]} (${c.values[1]})${names.length ? `, e.g. ${names.map((n) => JSON.stringify(n)).join(', ')}` : ''}`;
  });
  void stats;
  return `I applied your rule set to the ${rows.length} records. This is what each rule catches:
${lines.join('\n')}
${conflicts.length ? `\nThese records match two rules that give different values:\n${conflicts.join('\n')}\n` : ''}
Check every line against the sentence it comes from. If a rule or flag catches records its sentence does not
describe (or misses records it does describe), correct the condition. For an overlap that is an accident of your
conditions, make them precise; if the rules text itself makes both apply, keep the order the text implies, mark a
catch-all rule with "otherwise": true, and explain it in "ambiguities". If everything is right, return the same
rule set. Answer with the whole JSON object only.`;
}

function systemPrompt() {
  const fieldLines = Object.entries(FIELDS).map(([k, [t, d]]) => `- ${k} (${t}): ${d}`).join('\n');
  const opLines = Object.entries(CONDITION_OPS).map(([k, d]) => `- ${k}: ${d}`).join('\n');
  return `You convert a finance team's rules, written in plain English, into a JSON rule set for a deterministic engine.
The engine turns every record (SAP invoice, Tally voucher, bank line) into a standard record. You decide only three
output columns: category, reference and flags. You never see or produce the records themselves.

RECORD FIELDS a rule may read (nothing else exists):
${fieldLines}

CONDITIONS
{"all":[C,...]} | {"any":[C,...]} | {"not":C} | {"field":"<field>","op":"<op>","value":<value>}
Operators:
${opLines}

VALUES (what a category or reference rule produces)
{"const":"Materials"}                                   a fixed text
{"field":"sap_reference"}                              a field; for list fields add "pick":"first"|"last"|"join" (and "join":";")
{"list":{"field":"mentioned_refs","only_in":"party_references","sort":true,"join":";"}}   a list field, optionally kept
                                                       only where it also appears in another list, de-duplicated,
                                                       sorted, joined (blank when nothing is left)
{"extract":{"field":"narration","pattern":"regex","group":1}}   part of a text (JavaScript regex, case-insensitive)
{"match_party_reference":{"numbers_from":"trailing_numbers","multiple":"blank"}}   the SAP reference of the record's party
                                                       whose bill number equals a number written on the record. Blank if none
                                                       matches or one number fits several bills; when the record quotes several
                                                       bills: "multiple":"blank" (default) | "first" | "join" (joined with ";")
{"map":{"field":"bank_category","cases":{"salary":"Payroll"},"default":null}}
{"template":"{party_id}-{month}"}
{"first_of":[VALUE, VALUE]}                            the first that is not blank
Any value may add "transform": [${TRANSFORMS.map((t) => `"${t}"`).join(', ')}].

OUTPUT: exactly one JSON object
{
  "version": 1,
  "category":  {"rules":[{"id":"C1","text":"<the sentence it comes from>","when":C,"value":VALUE,"otherwise":false}, ...],
                "default":{"id":"C9","text":"...","value":VALUE} or null},
  "reference": {"rules":[...same shape, ids R1...], "default": ... or null},
  "flags":     [{"id":"F1","flag":"<flag name exactly as the rules write it>","text":"...","when":C}, ...],
  "ambiguities": [{"text":"<quoted rule text>","issue":"<what is unclear or contradictory, and how you compiled it>"}],
  "unsupported": [{"text":"<quoted rule text>","reason":"<why the fields/operators above cannot express it>"}]
}

HOW TO COMPILE
- category and reference: rules are tried in order and the FIRST that matches and gives a value wins. Put more
  specific rules before general ones. Use "default" only for an explicit "anything else" rule.
- A rule that only applies when the ones before it did not ("every other vendor is …", "otherwise …") gets
  "otherwise": true. Without it, a record matched by two rules with different values is reported as a conflict.
- flags: every matching flag rule adds its flag. Use the flag names exactly as written in the rules.
- Make conditions precise so that rules do not overlap by accident: combine party_type, source, ledger_kind and
  bank_category with keyword tests. Match party names with contains_any on party_name using distinctive words
  (singular stems such as "cement", "brick"). Keyword tests match ANYWHERE in the name, ignoring case, so check every
  keyword against the whole party list below: "electrical" also matches "Electrical Contractors", "paint" also
  matches "Painting Contractors". Exclude such parties with not_contains_any, so each party lands in exactly the
  category the rules intend. Prefer keywords (they also work for new parties) over lists of party_id values; use
  party_id only when the rules themselves name IDs or ID ranges.
- Lines with a customer or vendor: Tally ledger_kind "trade"; bank bank_category "party". Never use doc_type to
  tell them apart: every bank line is a credit or a debit.
- Non-trade lines (salary, taxes, bank charges, interest, loans, rent) are identified by ledger_kind (Tally) and
  bank_category (bank), not by party.
- A field that has no value is blank: test it with "is_empty" / "not_empty". Never compare a field with "", "empty"
  or "none".
- Each flag must fire only on the records its sentence describes. Do not add extra branches that widen it (for
  example "any record with no party" when the rule is about customer or vendor payments).
- Rules are applied in this order: category, then reference, then flags. Reference rules can read the computed
  "category"; flag rules can read the computed "category" and "reference" (e.g. a flag for records with no reference).
- References: "mentioned_refs" already holds every reference the record mentions in standard SAP form, including bare
  bill numbers resolved to the party's bills. "Keep only references that match an invoice of the same party" is
  {"list":{"field":"mentioned_refs","only_in":"party_references",...}}.
- Money: amounts are rupees. 1 lakh = 100000, 1 crore = 10000000.
- Dates are YYYY-MM-DD strings.
- If a rule is unclear or two rules contradict each other, do NOT guess silently: compile the most reasonable
  reading, and explain it in "ambiguities".
- If a rule cannot be expressed with the fields and operators above, leave it out and list it in "unsupported".
- Every rule needs a unique id and its "text". Answer with the JSON object only.`;
}

/** What the data looks like: parties and the values that occur, so keyword lists can be checked. */
function dataContext(views) {
  const parties = new Map();
  const enums = { doc_type: new Set(), ledger_kind: new Set(), bank_category: new Set(), payment_mode: new Set(), exception_type: new Set() };
  for (const v of views) {
    if (v.party_id && !parties.has(v.party_id)) parties.set(v.party_id, `${v.party_id} ${v.party_type} ${v.party_name}`);
    for (const k of Object.keys(enums)) if (v[k]) enums[k].add(v[k]);
  }
  const pick = (src, n) => views.filter((v) => v.source === src).filter((_, i) => i % 97 === 0).slice(0, n)
    .map((v) => JSON.stringify(Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '' && x != null && !(Array.isArray(x) && !x.length) && typeof x !== 'boolean').filter(([k]) => k !== 'party_references'))));
  return `PARTIES IN THE DATA (id type name):
${[...parties.values()].sort().join('\n')}

VALUES THAT OCCUR
${Object.entries(enums).map(([k, s]) => `${k}: ${[...s].sort().join(', ')}`).join('\n')}

EXAMPLE RECORDS
${['sap', 'tally', 'bank'].flatMap((s) => pick(s, 3)).join('\n')}`;
}

/** Human-readable review of a rule set: one line per rule, in the order they apply. */
export function renderReview(rs, { rulesFile, hash, model, source, issues = [] } = {}) {
  const r = normalizeRuleSet(rs);
  const cond = (c) => {
    if (!c) return 'always';
    if (c.all) return c.all.map((x) => (x.any ? cond(x) : x.all ? `(${cond(x)})` : cond(x))).join(' AND ');
    if (c.any) return `(${c.any.map((x) => (x.all ? `(${cond(x)})` : cond(x))).join(' OR ')})`;
    if (c.not) return `NOT (${cond(c.not)})`;
    const v = c.value === undefined ? '' : ` ${JSON.stringify(c.value)}`;
    return `${c.field} ${c.op}${v}`;
  };
  const val = (v) => JSON.stringify(v?.value ?? v);
  const lines = [
    '# Compiled rules: review before applying',
    '',
    `Rules file: ${rulesFile ?? '-'}  ·  hash ${String(hash ?? '').slice(0, 12)}  ·  ${source ?? ''}${model ? ` (${model})` : ''}`,
    '',
    'Rules apply in this order. For category and reference the first matching rule wins; every matching flag is added.',
    '',
  ];
  for (const name of ['category', 'reference']) {
    lines.push(`## ${name}`, '', '| id | when | value | from the rules |', '| --- | --- | --- | --- |');
    for (const x of r[name].rules) lines.push(`| ${x.id} | ${cond(x.when).replace(/\|/g, '\\|')} | ${val(x.value).replace(/\|/g, '\\|')} | ${String(x.text ?? '').replace(/\|/g, '\\|')} |`);
    if (r[name].default) lines.push(`| ${r[name].default.id ?? 'default'} | anything else | ${val(r[name].default.value ?? r[name].default)} | ${r[name].default.text ?? ''} |`);
    lines.push('');
  }
  lines.push('## flags', '', '| id | flag | when | from the rules |', '| --- | --- | --- | --- |');
  for (const f of r.flags) lines.push(`| ${f.id} | ${f.flag} | ${cond(f.when).replace(/\|/g, '\\|')} | ${String(f.text ?? '').replace(/\|/g, '\\|')} |`);
  lines.push('');
  if (issues.length) {
    lines.push('## Issues to check', '');
    for (const i of issues) lines.push(`- **${i.type}** (${i.severity})${i.rules ? ` [${i.rules.join(', ')}]` : ''}: ${i.message}${i.text ? ` (rule: "${i.text}")` : ''}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Get a runnable rule set for a rules file.
 *   compiledFile: use a rule set from a JSON file (no LLM call)
 *   cache: {get(hash), put(hash, entry)} lookups tried in order (database, then a folder)
 */
export async function compileRules({ rulesFile, compiledFile = null, views, cache = [], llm = null, log = () => {} }) {
  if (compiledFile) {
    const ruleSet = JSON.parse(fs.readFileSync(compiledFile, 'utf8'));
    const errors = validateRuleSet(ruleSet);
    if (errors.length) throw new Error(`The compiled rules in ${compiledFile} are not valid:\n  ${errors.join('\n  ')}`);
    const text = rulesFile && fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, 'utf8') : '';
    return { ruleSet, hash: rulesHash(text || JSON.stringify(ruleSet), 'file'), model: 'file', source: `compiled file ${path.basename(compiledFile)}`, rulesText: text, attempts: 0 };
  }
  const rulesText = fs.readFileSync(rulesFile, 'utf8');
  if (!rulesText.trim()) throw new Error(`The rules file ${rulesFile} is empty`);
  const settings = llmSettings();
  const hash = rulesHash(rulesText, settings.model || 'none');
  for (const c of cache) {
    const hit = await c.get(hash);
    if (hit && !validateRuleSet(hit.ruleSet).length) {
      log(`  rules: reusing compiled rule set ${hash.slice(0, 12)} (${c.name}); no LLM call`);
      return { ...hit, hash, source: `cache (${c.name})`, rulesText, attempts: 0 };
    }
  }

  const client = llm ?? createLlm(settings, { log });
  log(`  rules: compiling ${path.basename(rulesFile)} with ${client.settings.provider} ${client.settings.model}…`);
  const system = systemPrompt();
  const messages = [{ role: 'user', content: `${dataContext(views)}\n\nRULES FILE (${path.basename(rulesFile)}):\n<<<\n${rulesText}\n>>>` }];
  let ruleSet = null;
  let lastValid = null;
  let errors = [];
  let calls = 0;
  let fixes = 0;
  let dataChecks = 0;
  for (;;) {
    const answer = await client.complete(system, messages);
    calls += 1;
    try {
      ruleSet = parseJsonAnswer(answer);
      errors = validateRuleSet(ruleSet);
    } catch (err) {
      ruleSet = null;
      errors = [err.message];
    }
    messages.push({ role: 'assistant', content: answer });
    if (errors.length) {
      if (fixes >= MAX_FIXES) break;
      fixes += 1;
      log(`  rules: answer had ${errors.length} problem(s); asking for a fix`);
      messages.push({ role: 'user', content: `The rule set is not valid. Fix these problems and answer with the whole corrected JSON object only:\n- ${errors.join('\n- ')}` });
      continue;
    }
    lastValid = ruleSet;
    const feedback = dataChecks < MAX_DATA_CHECKS ? dataCheckFeedback(ruleSet, views) : null;
    if (!feedback) break;
    dataChecks += 1;
    log('  rules: rules overlap on real records; asking the model to check them');
    messages.push({ role: 'user', content: feedback });
  }
  // A failed fix after a data check falls back to the last valid answer (its overlaps are then reported).
  if (errors.length && lastValid) { ruleSet = lastValid; errors = []; }
  if (errors.length) throw new Error(`The LLM could not produce a valid rule set after ${calls} tries:\n  ${errors.join('\n  ')}`);
  const entry = { ruleSet: normalizeRuleSet(ruleSet), model: `${client.settings.provider}:${client.settings.model}`, attempts: calls };
  for (const c of cache) {
    try { await c.put(hash, { ...entry, rulesText, rulesFile }); } catch (err) { log(`  rules: could not cache in ${c.name}: ${err.message}`); }
  }
  return { ...entry, hash, source: 'llm', rulesText };
}

/** A folder cache: <dir>/<hash>.json */
export function folderCache(dir) {
  return {
    name: path.relative(process.cwd(), dir) || dir,
    get(hash) {
      const f = path.join(dir, `${hash}.json`);
      return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
    },
    put(hash, entry) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${hash}.json`), `${JSON.stringify({ ruleSet: entry.ruleSet, model: entry.model, rulesFile: entry.rulesFile }, null, 2)}\n`);
    },
  };
}
