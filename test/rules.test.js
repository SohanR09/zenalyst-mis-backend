// Rule engine (bonus): the brief's worked example, a second rules file, validation, the LLM compile loop
// (with a fake model, so no key or network is needed) and the guarantee that a rule engine failure
// never stops the scored files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAndRun, runPipeline } from '../src/pipeline.js';
import { buildRecordViews } from '../src/rules/fields.js';
import { applyRuleSet } from '../src/rules/apply.js';
import { validateRuleSet } from '../src/rules/validate.js';
import { compileRules, folderCache } from '../src/rules/compile.js';
import { createLlm, llmSettings, parseJsonAnswer } from '../src/rules/llm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasData = fs.existsSync(path.join(root, 'data', 'bank_statement.csv'));
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
const csvRow = (r) => ['source', 'source_id', 'txn_date', 'party_id', 'direction', 'amount', 'category', 'reference', 'flags'].map((k) => r[k]).join(',');

let cached;
const views = () => {
  if (!cached) cached = buildRecordViews(loadAndRun(path.join(root, 'data')).result.ctx);
  return cached;
};

test('the brief\'s worked example comes out exactly', { skip: !hasData && 'data pack not present' }, () => {
  const { rows } = applyRuleSet(readJson('rules/rules_sample.compiled.json'), views());
  const r = rows.find((x) => x.source_id === 'T26070300014');
  assert.equal(csvRow(r), 'bank,T26070300014,2026-07-03,V20129,out,810245.75,Materials,GPS/636/26-27,');
  assert.deepEqual([r.rule_trace.category, r.rule_trace.reference], ['C2', 'R3']);
  assert.equal(rows.length, views().length, 'one standard record per input record');
});

test('a different rules file gives different values (nothing hard-coded)', { skip: !hasData && 'data pack not present' }, () => {
  const a = applyRuleSet(readJson('rules/rules_sample.compiled.json'), views());
  const b = applyRuleSet(readJson('rules/rules_alt.compiled.json'), views());
  const ra = a.rows.find((x) => x.source_id === '9000045101');
  const rb = b.rows.find((x) => x.source_id === '9000045101');
  assert.equal(ra.category, 'Revenue');
  assert.equal(rb.category, 'Income');
  assert.equal(rb.reference, ra.reference.toLowerCase());
  assert.notDeepEqual(a.stats.by_flag, b.stats.by_flag);
  // base columns are the same whatever the rules say
  assert.deepEqual([ra.source, ra.txn_date, ra.party_id, ra.direction, ra.amount], [rb.source, rb.txn_date, rb.party_id, rb.direction, rb.amount]);
});

test('overlapping rules are reported, catch-all "otherwise" rules are not', () => {
  const recs = [{ source: 'sap', source_id: 'X1', party_type: 'vendor', party_name: 'Acme Steel', party_id: 'V1', amount: 10 }];
  const rs = {
    category: { rules: [
      { id: 'A', when: { field: 'party_name', op: 'contains', value: 'steel' }, value: { const: 'Materials' } },
      { id: 'B', when: { field: 'party_type', op: 'eq', value: 'vendor' }, value: { const: 'Overheads' } },
    ] },
  };
  assert.equal(applyRuleSet(rs, recs).issues.filter((i) => i.type === 'conflict').length, 1);
  rs.category.rules[1].otherwise = true;
  assert.equal(applyRuleSet(rs, recs).issues.filter((i) => i.type === 'conflict').length, 0);
  assert.equal(applyRuleSet(rs, recs).rows[0].category, 'Materials');
});

test('the validator rejects unknown fields, operators and bad regular expressions', () => {
  const errs = validateRuleSet({
    category: { rules: [
      { id: 'C1', when: { field: 'vendor_colour', op: 'eq', value: 'x' }, value: { const: 'A' } },
      { id: 'C1', when: { field: 'amount', op: 'bigger', value: 1 }, value: { const: 'B' } },
      { id: 'C3', when: { field: 'text', op: 'matches', value: '([' }, value: { const: 'C' } },
    ] },
    flags: [{ id: 'F1', when: { field: 'amount', op: 'gte' } }, { id: 'F2', flag: 'x', when: { field: 'exception_type', op: 'ne', value: 'empty' } }],
  });
  const all = errs.join('\n');
  for (const want of ['unknown field "vendor_colour"', 'duplicate id "C1"', 'unknown operator "bigger"', 'bad regular expression', 'missing flag name', 'needs a value', 'is tested with "is_empty"']) {
    assert.ok(all.includes(want), `expected "${want}" in:\n${all}`);
  }
  assert.deepEqual(validateRuleSet(readJson('rules/rules_sample.compiled.json')), []);
});

test('compile: invalid LLM answers are sent back with the errors, and the result is cached', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  const rulesFile = path.join(dir, 'rules.md');
  fs.writeFileSync(rulesFile, 'Everything is Other.');
  const good = { category: { rules: [], default: { id: 'C1', text: 'Everything is Other.', value: { const: 'Other' } } }, flags: [] };
  const calls = [];
  const fake = {
    settings: { provider: 'fake', model: 'fake-1' },
    async complete(system, messages) {
      calls.push(messages.map((m) => m.content).join('\n'));
      return calls.length === 1
        ? JSON.stringify({ category: { rules: [{ id: 'C1', when: { field: 'nope', op: 'eq', value: 1 }, value: { const: 'X' } }] } })
        : `\`\`\`json\n${JSON.stringify(good)}\n\`\`\``;
    },
  };
  const cache = [folderCache(path.join(dir, 'cache'))];
  const first = await compileRules({ rulesFile, views: [], cache, llm: fake });
  assert.equal(first.source, 'llm');
  assert.equal(first.attempts, 2);
  assert.ok(calls[1].includes('unknown field "nope"'), 'the validation error is sent back to the model');
  assert.ok(calls[0].includes('Everything is Other.'), 'the rules text is in the prompt');

  const second = await compileRules({ rulesFile, views: [], cache, llm: fake });
  assert.match(second.source, /^cache/);
  assert.equal(calls.length, 2, 'the same rules are never compiled twice');
  assert.deepEqual(second.ruleSet, first.ruleSet);
});

test('llm client: Gemini request shape, retry on 429, no retry on a rejected key', async () => {
  const seen = [];
  const reply = (status, body) => ({ ok: status < 300, status, headers: { get: () => '0' }, text: async () => JSON.stringify(body) });
  let n = 0;
  const fetchImpl = async (url, init) => {
    seen.push({ url, init: { ...init, body: JSON.parse(init.body) } });
    n += 1;
    return n === 1 ? reply(429, { error: { message: 'slow down' } }) : reply(200, { candidates: [{ content: { parts: [{ text: '{"ok":1}' }] }, finishReason: 'STOP' }] });
  };
  const llm = createLlm({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.5-flash' }, { fetchImpl, retries: 2 });
  assert.deepEqual(parseJsonAnswer(await llm.complete('sys', [{ role: 'user', content: 'hi' }])), { ok: 1 });
  assert.equal(seen.length, 2);
  assert.match(seen[0].url, /models\/gemini-3\.5-flash:generateContent$/);
  assert.equal(seen[0].init.headers['x-goog-api-key'], 'k');
  assert.equal(seen[0].init.body.generationConfig.temperature, 0);
  assert.equal(seen[0].init.body.generationConfig.responseMimeType, 'application/json');
  assert.equal(seen[0].init.body.systemInstruction.parts[0].text, 'sys');

  let tries = 0;
  const denied = createLlm({ provider: 'openai', apiKey: 'bad', model: 'm', baseUrl: 'https://x/v1' },
    { fetchImpl: async () => { tries += 1; return reply(401, { error: { message: 'invalid key' } }); }, retries: 3 });
  await assert.rejects(denied.complete('s', [{ role: 'user', content: 'x' }]), /rejected the API key/);
  assert.equal(tries, 1);
  assert.throws(() => createLlm({ provider: '', apiKey: '' }), /No LLM configured/);
});

test('a failing rule engine never stops the scored files', { skip: !hasData && 'data pack not present' }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mis-rules-'));
  // Empty strings, not delete: dotenv loads .env lazily and never overwrites a variable that exists,
  // so a real key in .env cannot sneak back in and turn this into a live LLM call.
  const keys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'LLM_API_KEY', 'LLM_PROVIDER', 'OPENAI_API_KEY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = '';
  const tmpRules = path.join(out, 'never-compiled.md');
  fs.writeFileSync(tmpRules, `A rules file nobody compiled ${Date.now()}`);
  try {
    const res = await runPipeline({ inputDir: path.join(root, 'data'), outputDir: out, useDb: false, rules: { rulesFile: tmpRules }, log: () => {} });
    assert.match(res.ruleEngine.error, /No LLM configured/);
    for (const f of ['matches.csv', 'exceptions.csv', 'mis_summary.json']) assert.ok(fs.existsSync(path.join(out, f)), f);
    assert.ok(!fs.existsSync(path.join(out, 'standard_records.csv')));
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('compile: overlaps found in the real records are sent back to the model once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  const rulesFile = path.join(dir, 'rules.md');
  fs.writeFileSync(rulesFile, 'Electrical goods are Materials. Contractors are Subcontract.');
  const recs = [
    { source: 'sap', source_id: 'A', party_type: 'vendor', party_name: 'Surya Electricals', party_id: 'V1' },
    { source: 'sap', source_id: 'B', party_type: 'vendor', party_name: 'Durga Electrical Contractors', party_id: 'V2' },
  ];
  const sloppy = { category: { rules: [
    { id: 'C1', when: { field: 'party_name', op: 'contains', value: 'electrical' }, value: { const: 'Materials' } },
    { id: 'C2', when: { field: 'party_name', op: 'contains', value: 'contractor' }, value: { const: 'Subcontract' } },
  ] } };
  const precise = structuredClone(sloppy);
  precise.category.rules[0].when = { all: [sloppy.category.rules[0].when, { field: 'party_name', op: 'not_contains_any', value: ['contractor'] }] };
  const asked = [];
  const fake = { settings: { provider: 'fake', model: 'f' }, async complete(s, m) { asked.push(m.at(-1).content); return JSON.stringify(asked.length === 1 ? sloppy : precise); } };
  const res = await compileRules({ rulesFile, views: recs, cache: [], llm: fake });
  assert.equal(asked.length, 2);
  assert.ok(asked[1].includes('match both C1') && asked[1].includes('Durga Electrical Contractors'), asked[1]);
  const { rows, issues } = applyRuleSet(res.ruleSet, recs);
  assert.deepEqual(rows.map((r) => r.category), ['Materials', 'Subcontract']);
  assert.equal(issues.filter((i) => i.type === 'conflict').length, 0);
});

test('map values can fall back to another value expression', () => {
  const rs = { category: { rules: [{ id: 'C1', when: true, value: { map: { field: 'ledger_kind', cases: { salary: 'Payroll' }, default: { map: { field: 'bank_category', cases: { rent: 'Rent' }, default: 'Other' } } } } }] } };
  assert.deepEqual(validateRuleSet(rs), []);
  const rows = applyRuleSet(rs, [{ ledger_kind: 'salary' }, { bank_category: 'rent' }, {}].map((x, i) => ({ source: 'bank', source_id: String(i), ...x }))).rows;
  assert.deepEqual(rows.map((r) => r.category), ['Payroll', 'Rent', 'Other']);
});

test('llm settings: a reviewer\'s own OPENAI_API_KEY or GOOGLE_API_KEY is picked up', () => {
  assert.equal(llmSettings({ OPENAI_API_KEY: 'o' }).provider, 'openai');
  assert.equal(llmSettings({ OPENAI_API_KEY: 'o' }).apiKey, 'o');
  assert.equal(llmSettings({ GOOGLE_API_KEY: 'g' }).provider, 'gemini');
  assert.equal(llmSettings({ GEMINI_API_KEY: 'g', LLM_MODEL: 'x' }).model, 'x');
  assert.equal(llmSettings({}).provider, '');
});

const bonus = path.join(root, 'data', 'bonus');
const hasBonus = fs.existsSync(path.join(bonus, 'expected_july_standard_records.csv')) && fs.existsSync(path.join(bonus, 'rules_sample.compiled.json'));
test('Zenalyst sample rules (compiled) reproduce their expected July standard records', { skip: !hasBonus && 'bonus pack not present' }, async () => {
  const { evaluateStandardRecords } = await import('../scripts/evaluate-rules.js');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'std-'));
  await runPipeline({ inputDir: path.join(root, 'data'), outputDir: out, useDb: false, rules: { compiledFile: path.join(bonus, 'rules_sample.compiled.json') }, log: () => {} });
  const r = evaluateStandardRecords(path.join(out, 'standard_records.csv'), path.join(bonus, 'expected_july_standard_records.csv'));
  assert.equal(r.missing.length, 0);
  for (const [f, n] of Object.entries(r.score)) assert.equal(n, r.total, `${f}: ${r.total - n} wrong, e.g. ${JSON.stringify(r.diffs[f][0])}`);
});
