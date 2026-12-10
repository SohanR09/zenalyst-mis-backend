import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../config.js';

const DROP = `
DROP VIEW IF EXISTS latest_run;
DROP TABLE IF EXISTS standard_records, rule_sets, mis_monthly, invoice_status, exceptions, match_links, recon_runs,
  bank_lines, vouchers, invoices, party_aliases, parties,
  raw_bank_lines, raw_tally_vouchers, raw_sap_invoices, opening_balances, import_batches CASCADE;`;

export async function migrate(pool, { reset = false } = {}) {
  const sql = fs.readFileSync(path.join(ROOT, 'src', 'db', 'schema.sql'), 'utf8');
  if (reset) await pool.query(DROP);
  await pool.query(sql);
}
