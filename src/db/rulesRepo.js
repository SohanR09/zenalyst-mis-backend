// Rule engine storage: compiled rule sets and standard records.

const CHUNK = 500;

/** Database cache for compiled rule sets (used by compileRules). */
export function dbRuleCache(pool) {
  return {
    name: 'database',
    async get(hash) {
      const { rows: [r] } = await pool.query('SELECT compiled, model FROM rule_sets WHERE rules_hash = $1', [hash]);
      return r ? { ruleSet: r.compiled, model: r.model } : null;
    },
    async put(hash, entry) {
      await pool.query(
        `INSERT INTO rule_sets (rules_hash, rules_file, rules_text, compiled, model) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (rules_hash) DO NOTHING`,
        [hash, entry.rulesFile ?? null, entry.rulesText ?? '', JSON.stringify(entry.ruleSet), entry.model ?? null],
      );
    },
  };
}

/** Make sure the rule set has a row (it may come from a file or the folder cache) and return its id. */
export async function upsertRuleSet(client, { hash, rulesFile, rulesText, ruleSet, model, issues, stats }) {
  const { rows: [r] } = await client.query(
    `INSERT INTO rule_sets (rules_hash, rules_file, rules_text, compiled, model, issues, stats, last_applied_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, now())
     ON CONFLICT (rules_hash) DO UPDATE SET issues = EXCLUDED.issues, stats = EXCLUDED.stats, last_applied_at = now(),
       rules_file = COALESCE(EXCLUDED.rules_file, rule_sets.rules_file)
     RETURNING id`,
    [hash, rulesFile ?? null, rulesText ?? '', JSON.stringify(ruleSet), model ?? null, JSON.stringify(issues ?? []), JSON.stringify(stats ?? {})],
  );
  return r.id;
}

/**
 * Store standard records incrementally. A row is written only when it is new, its result changed,
 * or it was produced by a different rule set; rows whose record no longer exists are removed.
 * Returns {new, changed, unchanged, removed}.
 */
export async function saveStandardRecords(client, ruleSetId, rows) {
  const { rows: existing } = await client.query('SELECT source, source_id, row_hash, rule_set_id FROM standard_records');
  const have = new Map(existing.map((r) => [`${r.source}:${r.source_id}`, r]));
  const counts = { new: 0, changed: 0, unchanged: 0, removed: 0 };
  const write = [];
  for (const row of rows) {
    const old = have.get(`${row.source}:${row.source_id}`);
    have.delete(`${row.source}:${row.source_id}`);
    if (old && old.row_hash === row.row_hash && Number(old.rule_set_id) === Number(ruleSetId)) { counts.unchanged++; continue; }
    counts[old ? 'changed' : 'new']++;
    write.push(row);
  }
  const cols = ['source', 'source_id', 'txn_date', 'party_id', 'direction', 'amount', 'category', 'reference', 'flags', 'rule_set_id', 'row_hash', 'rule_trace'];
  for (let i = 0; i < write.length; i += CHUNK) {
    const params = [];
    const values = write.slice(i, i + CHUNK).map((r) => {
      const vals = [r.source, r.source_id, r.txn_date || null, r.party_id || null, r.direction, r.amount, r.category || null, r.reference || null, r.flags || null, ruleSetId, r.row_hash, JSON.stringify(r.rule_trace)];
      return `(${vals.map((v) => { params.push(v); return `$${params.length}`; }).join(',')})`;
    });
    await client.query(
      `INSERT INTO standard_records (${cols.join(',')}) VALUES ${values.join(',')}
       ON CONFLICT (source, source_id) DO UPDATE SET ${cols.slice(2).map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_at = now()`,
      params,
    );
  }
  const gone = [...have.values()];
  if (gone.length) {
    await client.query(
      'DELETE FROM standard_records WHERE (source, source_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))',
      [gone.map((g) => g.source), gone.map((g) => g.source_id)],
    );
    counts.removed = gone.length;
  }
  return counts;
}
