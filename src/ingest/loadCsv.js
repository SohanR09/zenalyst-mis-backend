import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { parseDate, parseAmountPaise } from './parsers.js';

// Each source can be found by a few file-name patterns, so the pipeline does not
// depend on the exact sample file names.
const FILE_PATTERNS = {
  sap: [/^sap_invoices\.csv$/i, /sap.*\.csv$/i, /invoice.*\.csv$/i],
  tally: [/^tally_vouchers\.csv$/i, /tally.*\.csv$/i, /voucher.*\.csv$/i],
  bank: [/^bank_statement\.csv$/i, /bank.*\.csv$/i, /statement.*\.csv$/i],
};

export function locateInputFiles(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Input folder not found: ${dir}`);
  }
  const files = fs.readdirSync(dir);
  const found = {};
  for (const [source, patterns] of Object.entries(FILE_PATTERNS)) {
    for (const re of patterns) {
      const hit = files.find((f) => re.test(f));
      if (hit) { found[source] = path.join(dir, hit); break; }
    }
    if (!found[source]) throw new Error(`Could not find the ${source} CSV in ${dir}`);
  }
  const ob = files.find((f) => /opening.*\.json$/i.test(f));
  found.openingBalances = ob ? path.join(dir, ob) : null;
  return found;
}

const norm = (h) => String(h).replace(/^﻿/, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Accept small variations in header spelling.
const HEADER_ALIASES = {
  sap: {
    postingDate: ['posting date', 'doc date', 'document date', 'date'],
    docNo: ['document no', 'document number', 'doc no', 'document'],
    docType: ['document type', 'doc type', 'type'],
    partyCode: ['customer vendor id', 'party id', 'customer id', 'vendor id'],
    partyName: ['customer vendor name', 'party name', 'customer name', 'vendor name', 'name'],
    reference: ['reference', 'ref', 'invoice no', 'bill no'],
    net: ['net amount', 'net'],
    gst: ['gst amount', 'gst', 'tax amount'],
    gross: ['gross amount', 'gross', 'total'],
    dueDate: ['due date'],
  },
  tally: {
    date: ['date', 'voucher date'],
    voucherType: ['voucher type', 'vch type', 'type'],
    voucherNo: ['voucher no', 'voucher number', 'vch no'],
    ledger: ['party ledger', 'ledger', 'particulars', 'party'],
    narration: ['narration', 'remarks'],
    debit: ['debit', 'dr'],
    credit: ['credit', 'cr'],
  },
  bank: {
    txnDate: ['txn date', 'transaction date', 'date'],
    valueDate: ['value date'],
    description: ['description', 'narration', 'particulars'],
    refNo: ['ref cheque no', 'ref no', 'cheque no', 'reference'],
    debit: ['debit', 'withdrawal', 'dr'],
    credit: ['credit', 'deposit', 'cr'],
    balance: ['balance', 'closing balance'],
    txnId: ['txn id', 'transaction id', 'id'],
  },
};

const REQUIRED = {
  sap: ['postingDate', 'docNo', 'docType', 'partyCode', 'partyName', 'net', 'gross'],
  tally: ['date', 'voucherType', 'voucherNo', 'ledger', 'debit', 'credit'],
  bank: ['txnDate', 'description', 'debit', 'credit', 'balance'],
};

function mapHeaders(source, headers) {
  const normalized = headers.map(norm);
  const mapping = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES[source])) {
    const idx = aliases.map((a) => normalized.indexOf(a)).find((i) => i >= 0);
    if (idx !== undefined) mapping[field] = headers[idx];
  }
  // A missing column must stop the run with a clear message, not quietly produce empty output.
  const missing = REQUIRED[source].filter((f) => !mapping[f]);
  if (missing.length) {
    throw new Error(`${source} file is missing column(s) for: ${missing.join(', ')}. Found columns: ${headers.join(', ')}`);
  }
  return mapping;
}

/** The same ID twice in one file: keep the last row and note it (same rule as the database upsert). */
function dedupe(records, source, issues) {
  const byId = new Map();
  for (const r of records) {
    if (byId.has(r.id)) issues.push({ source, id: r.id, issue: 'ID appears more than once in the file; last row kept' });
    byId.set(r.id, r);
  }
  return byId.size === records.length ? records : [...byId.values()];
}

export function readCsv(file) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = parse(text, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  return { rows, hash };
}

export const rowHash = (row) => crypto.createHash('md5').update(JSON.stringify(row)).digest('hex');

/**
 * Turn raw CSV rows into typed records. Problems are collected in `issues`
 * instead of crashing, so one bad row never stops the run.
 */
export function normalizeSap(rows, issues) {
  if (!rows.length) return [];
  const h = mapHeaders('sap', Object.keys(rows[0]));
  const out = [];
  rows.forEach((r, i) => {
    const docNo = String(r[h.docNo] ?? '').trim();
    if (!docNo) { issues.push({ source: 'sap', row: i + 2, issue: 'missing Document No; row skipped' }); return; }
    const typeRaw = String(r[h.docType] ?? '').trim().toLowerCase();
    const docType = typeRaw.startsWith('sal') ? 'sales' : typeRaw.startsWith('pur') ? 'purchase' : null;
    const net = parseAmountPaise(r[h.net]);
    const gst = parseAmountPaise(r[h.gst]) ?? 0;
    let gross = parseAmountPaise(r[h.gross]);
    const postingDate = parseDate(r[h.postingDate]);
    if (!docType) issues.push({ source: 'sap', id: docNo, issue: `unknown document type "${r[h.docType]}"` });
    if (!postingDate) issues.push({ source: 'sap', id: docNo, issue: `unparseable posting date "${r[h.postingDate]}"` });
    if (gross == null && net != null) gross = net + gst;
    if (net != null && gross != null && Math.abs(net + gst - gross) > 1) {
      issues.push({ source: 'sap', id: docNo, issue: 'net + GST does not equal gross' });
    }
    out.push({
      source: 'sap', id: docNo, docNo, docType,
      partyCode: String(r[h.partyCode] ?? '').trim() || null,
      partyName: String(r[h.partyName] ?? '').trim(),
      reference: String(r[h.reference] ?? '').trim() || null,
      postingDate, dueDate: parseDate(r[h.dueDate]),
      net: net ?? 0, gst, gross: gross ?? 0,
      seq: i, raw: r,
    });
  });
  return out;
}

export function normalizeTally(rows, issues) {
  if (!rows.length) return [];
  const h = mapHeaders('tally', Object.keys(rows[0]));
  const out = [];
  rows.forEach((r, i) => {
    const voucherNo = String(r[h.voucherNo] ?? '').trim();
    if (!voucherNo) { issues.push({ source: 'tally', row: i + 2, issue: 'missing Voucher No; row skipped' }); return; }
    const debit = parseAmountPaise(r[h.debit]) ?? 0;
    const credit = parseAmountPaise(r[h.credit]) ?? 0;
    const date = parseDate(r[h.date]);
    if (!date) issues.push({ source: 'tally', id: voucherNo, issue: `unparseable date "${r[h.date]}"` });
    else if (!/^\d{1,2}-[A-Za-z]{3}-\d{2}$/.test(String(r[h.date]).trim())) {
      issues.push({ source: 'tally', id: voucherNo, issue: `date in non-standard format "${r[h.date]}"`, severity: 'info' });
    }
    if (debit && credit) issues.push({ source: 'tally', id: voucherNo, issue: 'both debit and credit filled' });
    if (!debit && !credit) issues.push({ source: 'tally', id: voucherNo, issue: 'no amount in Debit or Credit' });
    const typeRaw = String(r[h.voucherType] ?? '').trim().toLowerCase();
    const type = typeRaw.startsWith('rec') ? 'receipt' : typeRaw.startsWith('pay') ? 'payment'
      : typeRaw.startsWith('jou') ? 'journal' : typeRaw || 'unknown';
    // Tally bank book: Debit = money into the bank, Credit = money out.
    const direction = debit >= credit ? 'in' : 'out';
    out.push({
      source: 'tally', id: voucherNo, voucherNo, type, date,
      ledger: String(r[h.ledger] ?? '').trim(),
      narration: String(r[h.narration] ?? '').trim(),
      direction, amount: Math.abs(debit - credit), debit, credit,
      seq: i, raw: r,
    });
  });
  return out;
}

export function normalizeBank(rows, issues) {
  if (!rows.length) return [];
  const h = mapHeaders('bank', Object.keys(rows[0]));
  const out = [];
  rows.forEach((r, i) => {
    let txnId = String(r[h.txnId] ?? '').trim();
    if (!txnId) {
      txnId = `ROW${String(i + 2).padStart(6, '0')}`;
      issues.push({ source: 'bank', row: i + 2, issue: `missing Txn ID; assigned ${txnId}` });
    }
    const debit = parseAmountPaise(r[h.debit]) ?? 0;
    const credit = parseAmountPaise(r[h.credit]) ?? 0;
    const date = parseDate(r[h.txnDate]);
    if (!date) issues.push({ source: 'bank', id: txnId, issue: `unparseable txn date "${r[h.txnDate]}"` });
    if (!debit && !credit) issues.push({ source: 'bank', id: txnId, issue: 'no amount in Debit or Credit' });
    out.push({
      source: 'bank', id: txnId, txnId, date,
      valueDate: parseDate(r[h.valueDate]) ?? date,
      description: String(r[h.description] ?? '').trim(),
      refNo: String(r[h.refNo] ?? '').trim() || null,
      direction: credit > debit ? 'in' : 'out',
      amount: Math.abs(credit - debit), debit, credit,
      balance: parseAmountPaise(r[h.balance]),
      seq: i, raw: r,
    });
  });
  return out;
}

export function loadOpeningBalances(file) {
  if (!file) return { bank: null, tally: null, asOf: null };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      asOf: j.as_of ?? null,
      bank: j.bank_statement_opening_balance != null ? Math.round(j.bank_statement_opening_balance * 100) : null,
      tally: j.tally_bank_ledger_opening_balance != null ? Math.round(j.tally_bank_ledger_opening_balance * 100) : null,
    };
  } catch {
    return { bank: null, tally: null, asOf: null };
  }
}

/** Read the whole input folder into typed records. */
export function loadInputFolder(dir) {
  const files = locateInputFiles(dir);
  const issues = [];
  const sapCsv = readCsv(files.sap);
  const tallyCsv = readCsv(files.tally);
  const bankCsv = readCsv(files.bank);
  return {
    files,
    hashes: { sap: sapCsv.hash, tally: tallyCsv.hash, bank: bankCsv.hash },
    rawRows: { sap: sapCsv.rows, tally: tallyCsv.rows, bank: bankCsv.rows },
    invoices: dedupe(normalizeSap(sapCsv.rows, issues), 'sap', issues),
    vouchers: dedupe(normalizeTally(tallyCsv.rows, issues), 'tally', issues),
    bankLines: dedupe(normalizeBank(bankCsv.rows, issues), 'bank', issues),
    opening: loadOpeningBalances(files.openingBalances),
    issues,
  };
}
