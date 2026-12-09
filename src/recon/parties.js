import { nameScore, parseBankDescription } from './names.js';
import { extractRefs, refKey } from './refs.js';

// Ledgers in the bank book that are not trade parties. They never link to SAP.
const NON_TRADE_PATTERNS = [
  { re: /salar|wages|payroll/i, kind: 'salary', bank: /\bSAL(ARY)?\b|PAYROLL|BULK SAL/i },
  { re: /\bGST\b/i, kind: 'gst', bank: /\bGST PMT\b|\bCPIN\b|GSTN/i },
  { re: /\bTDS\b|income tax|advance tax/i, kind: 'tax', bank: /TAX PMT|CBDT|ITNS|\bTDS\b/i },
  { re: /\bPF\b|\bESI\b|provident|EPFO/i, kind: 'pf_esi', bank: /EPFO|ESIC|\bPF\b/i },
  { re: /loan|\bEMI\b/i, kind: 'loan', bank: /LOAN|\bEMI\b/i },
  { re: /\brent\b/i, kind: 'rent', bank: /\bRENT\b/i },
  { re: /bank charge|charges/i, kind: 'bank_charges', bank: /CHGS|CHARGES|\bFEE\b|COMMISSION/i },
  { re: /interest/i, kind: 'interest', bank: /\bINT\b|INTEREST/i },
];

export function classifyLedger(ledger) {
  const hit = NON_TRADE_PATTERNS.find((p) => p.re.test(ledger));
  return hit ? hit.kind : null;
}

export function bankKeywordFor(kind) {
  return NON_TRADE_PATTERNS.find((p) => p.kind === kind)?.bank ?? null;
}

/** Classify a bank line by its description. */
export function classifyBankLine(desc) {
  const d = String(desc ?? '').toUpperCase();
  const parsed = parseBankDescription(d);
  if (/\bCHGS\b|CHARGES|\bFEE(S)?\b|COMMISSION|SERVICE CHARGE|\bAMC\b/.test(d) && !parsed.name) return 'bank_charges';
  if (/\bINT(EREST)?\b.*\bCR\b|\bINT CR\b|SWEEP FD INT|INTEREST/.test(d) && !parsed.name) return 'interest';
  if (/\bSAL(ARY)?\b|BULK SAL|PAYROLL/.test(d)) return 'salary';
  if (/GST PMT|\bCPIN\b/.test(d)) return 'gst';
  if (/TAX PMT|CBDT|ITNS/.test(d)) return 'tax';
  if (/EPFO|ESIC/.test(d)) return 'pf_esi';
  if (/LOAN|\bEMI\b/.test(d)) return 'loan';
  if (/\bRENT\b/.test(d)) return 'rent';
  if (parsed.name) return 'party';
  return 'other';
}

/**
 * Build the party master from SAP and map every Tally ledger and bank name to it.
 * Ledger -> party uses two signals:
 *   1. name similarity against the SAP name;
 *   2. votes from references in that ledger's narrations (a narration quoting SBC/897/26-27
 *      is evidence that the ledger belongs to whoever owns SBC/897/26-27 in SAP).
 */
export function buildPartyDirectory(invoices, vouchers) {
  const parties = new Map();
  for (const inv of invoices) {
    if (!inv.partyCode) continue;
    let p = parties.get(inv.partyCode);
    if (!p) {
      p = { code: inv.partyCode, name: inv.partyName, type: inv.docType === 'sales' ? 'customer' : 'vendor', refPrefixes: new Set(), aliases: new Set() };
      parties.set(inv.partyCode, p);
    }
    const prefix = String(inv.reference ?? '').toUpperCase().match(/^([A-Z]{2,6})[/-]/)?.[1];
    if (prefix && prefix !== 'INV') p.refPrefixes.add(prefix);
  }

  const refOwner = new Map();
  for (const inv of invoices) {
    const k = refKey(inv.reference);
    if (k) refOwner.set(k, inv.partyCode);
  }
  const prefixOwner = new Map();
  for (const p of parties.values()) {
    for (const pre of p.refPrefixes) prefixOwner.set(pre, prefixOwner.has(pre) ? null : p.code);
  }

  const ledgers = new Map();
  for (const v of vouchers) {
    if (!ledgers.has(v.ledger)) ledgers.set(v.ledger, []);
    ledgers.get(v.ledger).push(v);
  }

  const ledgerMap = new Map();
  for (const [ledger, vs] of ledgers) {
    const kind = classifyLedger(ledger);
    const wantType = vs.some((v) => v.type === 'receipt') ? 'customer' : 'vendor';
    const votes = new Map();
    for (const v of vs) {
      for (const r of extractRefs(v.narration)) {
        const owner = r.prefix === 'INV' ? refOwner.get(r.key) : prefixOwner.get(r.prefix) ?? refOwner.get(r.key);
        if (owner) votes.set(owner, (votes.get(owner) ?? 0) + 1);
      }
    }
    const totalVotes = [...votes.values()].reduce((a, b) => a + b, 0);
    const scored = [...parties.values()].map((p) => {
      let score = nameScore(ledger, p.name);
      if (p.type !== wantType) score *= 0.7;
      if (totalVotes && votes.get(p.code)) score = Math.min(1, score + 0.25 * (votes.get(p.code) / totalVotes));
      return { p, score };
    }).sort((a, b) => b.score - a.score);
    const best = scored[0];
    const second = scored[1];
    const margin = best ? best.score - (second?.score ?? 0) : 0;
    let partyCode = null;
    let confidence = 0;
    if (!kind && best && best.score >= 0.6 && margin >= 0.15) {
      partyCode = best.p.code;
      confidence = best.score;
      best.p.aliases.add(ledger);
    }
    ledgerMap.set(ledger, { ledger, partyCode, confidence, kind: kind ?? (partyCode ? 'trade' : 'unknown'), candidates: scored.slice(0, 3).map((x) => ({ code: x.p.code, name: x.p.name, score: x.score })) });
  }
  return { parties, ledgerMap, refOwner };
}
