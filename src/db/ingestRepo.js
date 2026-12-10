// Loading CSV data into PostgreSQL, idempotently.
//   raw_*  tables: upsert on the source ID; a row is only rewritten when its content hash changed.
//   clean tables : upsert typed values; with mode "replace" (default), records that are no longer
//                  in the latest full file are marked is_active = false instead of being deleted.
import path from 'node:path';
import { rowHash } from '../ingest/loadCsv.js';
import { paiseToRupees } from '../ingest/parsers.js';

const CHUNK = 500;

async function upsertChunked(client, { table, columns, key, rows, onlyIfChanged = false }) {
  let inserted = 0;
  let updated = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const params = [];
    const values = chunk.map((r) => `(${columns.map((c) => { params.push(r[c]); return `$${params.length}`; }).join(',')})`);
    const updates = columns.filter((c) => c !== key).map((c) => `${c} = EXCLUDED.${c}`).join(', ');
    const sql = `INSERT INTO ${table} (${columns.join(',')}) VALUES ${values.join(',')}
      ON CONFLICT (${key}) DO UPDATE SET ${updates}${table.startsWith('raw_') ? ', loaded_at = now()' : ', updated_at = now()'}
      ${onlyIfChanged ? `WHERE ${table}.row_hash IS DISTINCT FROM EXCLUDED.row_hash` : ''}
      RETURNING (xmax = 0) AS inserted`;
    const res = await client.query(sql, params);
    for (const r of res.rows) (r.inserted ? inserted++ : updated++);
  }
  return { inserted, updated, unchanged: rows.length - inserted - updated };
}

/** Keep the last occurrence of each ID (a file should not repeat IDs; if it does, we log it). */
function dedupeById(rows, idOf, source, issues) {
  const map = new Map();
  for (const r of rows) {
    const id = idOf(r);
    if (map.has(id)) issues.push({ source, id, issue: 'ID appears more than once in the file; last row kept' });
    map.set(id, r);
  }
  return [...map.values()];
}

const RAW_SPECS = {
  sap: {
    table: 'raw_sap_invoices', key: 'document_no',
    map: (r) => ({
      document_no: r['Document No'], posting_date: r['Posting Date'], document_type: r['Document Type'],
      customer_vendor_id: r['Customer/Vendor ID'], customer_vendor_name: r['Customer/Vendor Name'], reference: r.Reference,
      net_amount: r['Net Amount'], gst_amount: r['GST Amount'], gross_amount: r['Gross Amount'], due_date: r['Due Date'],
    }),
  },
  tally: {
    table: 'raw_tally_vouchers', key: 'voucher_no',
    map: (r) => ({
      voucher_no: r['Voucher No'], date: r.Date, voucher_type: r['Voucher Type'], party_ledger: r['Party Ledger'],
      narration: r.Narration, debit: r.Debit, credit: r.Credit,
    }),
  },
  bank: {
    table: 'raw_bank_lines', key: 'txn_id',
    map: (r) => ({
      txn_id: r['Txn ID'], txn_date: r['Txn Date'], value_date: r['Value Date'], description: r.Description,
      ref_cheque_no: r['Ref / Cheque No'], debit: r.Debit, credit: r.Credit, balance: r.Balance,
    }),
  },
};

/**
 * Store one input folder. `data` is the output of loadInputFolder(); its normalised records
 * carry the raw row they came from, so raw and clean layers always agree.
 */
export async function ingest(client, data, { mode = 'replace' } = {}) {
  const issues = data.issues;
  const report = {};
  const recordsBySource = { sap: data.invoices, tally: data.vouchers, bank: data.bankLines };

  for (const source of ['sap', 'tally', 'bank']) {
    const spec = RAW_SPECS[source];
    const recs = dedupeById(recordsBySource[source], (r) => r.id, source, issues);
    recordsBySource[source] = recs;
    const rawRows = recs.map((rec) => {
      const row = spec.map(rec.raw);
      row[spec.key] = rec.id; // a generated ID (missing Txn ID) is used consistently
      return { ...row, row_hash: rowHash(rec.raw) };
    });
    const { rows: [batch] } = await client.query(
      'INSERT INTO import_batches (source, file_name, file_sha256, row_count) VALUES ($1,$2,$3,$4) RETURNING id',
      [source, path.basename(data.files[source]), data.hashes[source], rawRows.length],
    );
    rawRows.forEach((r) => { r.batch_id = batch.id; });
    const columns = [...Object.keys(spec.map({})), 'row_hash', 'batch_id'];
    const stats = await upsertChunked(client, { table: spec.table, columns, key: spec.key, rows: rawRows, onlyIfChanged: true });
    report[source] = { batchId: batch.id, rows: rawRows.length, ...stats };
  }

  // Parties come from the SAP master data on the invoices.
  const parties = new Map();
  for (const inv of recordsBySource.sap) {
    if (inv.partyCode && !parties.has(inv.partyCode)) {
      parties.set(inv.partyCode, { party_code: inv.partyCode, name: inv.partyName, party_type: inv.docType === 'sales' ? 'customer' : 'vendor' });
    }
  }
  await upsertChunked(client, { table: 'parties', columns: ['party_code', 'name', 'party_type'], key: 'party_code', rows: [...parties.values()] });

  const validInvoices = recordsBySource.sap.filter((i) => i.docType && i.postingDate);
  report.sap.clean = await upsertChunked(client, {
    table: 'invoices', key: 'document_no',
    columns: ['document_no', 'document_type', 'party_code', 'party_name', 'reference', 'posting_date', 'due_date', 'net_amount', 'gst_amount', 'gross_amount', 'source_seq', 'is_active'],
    rows: validInvoices.map((i) => ({
      document_no: i.id, document_type: i.docType, party_code: i.partyCode, party_name: i.partyName, reference: i.reference,
      posting_date: i.postingDate, due_date: i.dueDate, net_amount: paiseToRupees(i.net), gst_amount: paiseToRupees(i.gst),
      gross_amount: paiseToRupees(i.gross), source_seq: i.seq, is_active: true,
    })),
  });
  const validVouchers = recordsBySource.tally.filter((v) => v.date);
  report.tally.clean = await upsertChunked(client, {
    table: 'vouchers', key: 'voucher_no',
    columns: ['voucher_no', 'voucher_date', 'voucher_type', 'party_ledger', 'narration', 'direction', 'amount', 'source_seq', 'is_active'],
    rows: validVouchers.map((v) => ({
      voucher_no: v.id, voucher_date: v.date, voucher_type: v.type, party_ledger: v.ledger, narration: v.narration,
      direction: v.direction, amount: paiseToRupees(v.amount), source_seq: v.seq, is_active: true,
    })),
  });
  const validBank = recordsBySource.bank.filter((b) => b.date);
  report.bank.clean = await upsertChunked(client, {
    table: 'bank_lines', key: 'txn_id',
    columns: ['txn_id', 'txn_date', 'value_date', 'description', 'ref_no', 'direction', 'amount', 'balance', 'source_seq', 'is_active'],
    rows: validBank.map((b) => ({
      txn_id: b.id, txn_date: b.date, value_date: b.valueDate, description: b.description, ref_no: b.refNo,
      direction: b.direction, amount: paiseToRupees(b.amount), balance: paiseToRupees(b.balance), source_seq: b.seq, is_active: true,
    })),
  });

  if (mode === 'replace') {
    const deact = async (table, key, ids, source) => {
      const res = await client.query(`UPDATE ${table} SET is_active = false, updated_at = now() WHERE is_active AND NOT (${key} = ANY($1::text[]))`, [ids]);
      report[source].deactivated = res.rowCount;
      await client.query('UPDATE import_batches SET deactivated = $1 WHERE id = $2', [res.rowCount, report[source].batchId]);
    };
    await deact('invoices', 'document_no', validInvoices.map((x) => x.id), 'sap');
    await deact('vouchers', 'voucher_no', validVouchers.map((x) => x.id), 'tally');
    await deact('bank_lines', 'txn_id', validBank.map((x) => x.id), 'bank');
  }
  report.opening = await upsertOpening(client, data);
  for (const source of ['sap', 'tally', 'bank']) {
    const r = report[source];
    await client.query('UPDATE import_batches SET inserted=$1, updated=$2, unchanged=$3 WHERE id=$4', [r.inserted, r.updated, r.unchanged, r.batchId]);
  }
  return report;
}

/** opening_balances.json -> one row keyed on as_of; rewritten only when its content changed. */
async function upsertOpening(client, data) {
  const o = data.opening;
  if (!o?.asOf || o.bank == null || o.tally == null) return { status: 'missing (statement will use the first bank line)' };
  const hash = rowHash({ as_of: o.asOf, bank: o.bank, tally: o.tally });
  const res = await client.query(
    `INSERT INTO opening_balances (as_of, tally_opening, bank_opening, file_name, row_hash) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (as_of) DO UPDATE SET tally_opening = EXCLUDED.tally_opening, bank_opening = EXCLUDED.bank_opening,
       file_name = EXCLUDED.file_name, row_hash = EXCLUDED.row_hash, loaded_at = now()
     WHERE opening_balances.row_hash IS DISTINCT FROM EXCLUDED.row_hash
     RETURNING (xmax = 0) AS inserted`,
    [o.asOf, paiseToRupees(o.tally), paiseToRupees(o.bank), path.basename(data.files.openingBalances ?? 'opening_balances.json'), hash],
  );
  return { status: res.rows.length ? (res.rows[0].inserted ? 'new' : 'changed') : 'unchanged', as_of: o.asOf };
}

/** The latest opening balances in paise, or nulls when none were ever loaded. */
export async function loadOpening(client) {
  const { rows: [r] } = await client.query('SELECT as_of, tally_opening, bank_opening FROM opening_balances ORDER BY as_of DESC LIMIT 1');
  if (!r) return { asOf: null, bank: null, tally: null };
  return { asOf: r.as_of, bank: toPaise(r.bank_opening), tally: toPaise(r.tally_opening) };
}

const toPaise = (v) => (v == null ? null : Math.round(Number(v) * 100));

/** Read the active clean records back in the shape the engine expects. The engine runs on what is in the database. */
export async function loadActiveRecords(client) {
  const [inv, vch, bank, opening] = await Promise.all([
    client.query(`SELECT i.*, COALESCE(i.party_name, p.name) AS pname FROM invoices i LEFT JOIN parties p USING (party_code)
                  WHERE i.is_active ORDER BY i.source_seq`),
    client.query('SELECT * FROM vouchers WHERE is_active ORDER BY source_seq'),
    client.query('SELECT * FROM bank_lines WHERE is_active ORDER BY source_seq'),
    loadOpening(client),
  ]);
  return {
    invoices: inv.rows.map((r) => ({
      source: 'sap', id: r.document_no, docNo: r.document_no, docType: r.document_type, partyCode: r.party_code, partyName: r.pname,
      reference: r.reference, postingDate: r.posting_date, dueDate: r.due_date,
      net: toPaise(r.net_amount), gst: toPaise(r.gst_amount), gross: toPaise(r.gross_amount), seq: r.source_seq,
    })),
    vouchers: vch.rows.map((r) => ({
      source: 'tally', id: r.voucher_no, voucherNo: r.voucher_no, type: r.voucher_type, date: r.voucher_date, ledger: r.party_ledger,
      narration: r.narration ?? '', direction: r.direction, amount: toPaise(r.amount), seq: r.source_seq,
    })),
    bankLines: bank.rows.map((r) => ({
      source: 'bank', id: r.txn_id, txnId: r.txn_id, date: r.txn_date, valueDate: r.value_date, description: r.description,
      refNo: r.ref_no, direction: r.direction, amount: toPaise(r.amount), balance: toPaise(r.balance), seq: r.source_seq,
    })),
    opening,
  };
}
