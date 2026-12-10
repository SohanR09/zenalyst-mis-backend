// The record view: every SAP invoice, Tally voucher and bank line as one flat object with the same
// field names. Rules can only read these fields, so this list is also what the LLM is told it may use.
//
// The base columns of standard_records.csv (source, source_id, txn_date, party_id, direction, amount)
// are fixed by the brief and worked out here, from the cleaned records and the reconciliation links.
// Only category, reference and flags come from the rules.

import { nameScore } from '../recon/names.js';
import { chequeNo, extractRefs, refParts } from '../recon/refs.js';

/** Field catalogue: name -> [type, description]. Shown to the LLM and used by the validator. */
export const FIELDS = {
  source: ['enum', 'sap | tally | bank'],
  source_id: ['string', 'Document No (sap), Voucher No (tally) or Txn ID (bank)'],
  txn_date: ['date', 'YYYY-MM-DD: posting date (sap), voucher date (tally), transaction date (bank)'],
  party_id: ['string', 'SAP customer/vendor ID (C… or V…); blank when the party is unknown'],
  direction: ['enum', 'in (money/revenue coming in) | out'],
  amount: ['number', 'rupees, positive: gross amount (sap), voucher amount (tally), line amount (bank)'],
  party_name: ['string', 'SAP name of the party; blank when unknown'],
  party_type: ['enum', 'customer | vendor (blank when the party is unknown)'],
  doc_type: ['enum', 'sales | purchase (sap); receipt | payment | journal (tally); credit | debit (bank: EVERY bank line, including charges, salary and tax lines, so it does not tell party lines apart: use bank_category)'],
  text: ['string', 'all free text of the record joined: SAP name + reference, Tally ledger + narration, bank description'],
  sap_reference: ['string', 'the SAP Reference column (sap only), e.g. INV-2113 or GPS/636/26-27'],
  narration: ['string', 'Tally narration (tally only)'],
  ledger: ['string', 'Tally party ledger name (tally only)'],
  ledger_kind: ['enum', 'trade (a customer or vendor ledger) | salary | gst | tax | pf_esi | loan | rent | bank_charges | interest | unknown (tally only)'],
  description: ['string', 'bank description (bank only)'],
  bank_ref_no: ['string', 'bank Ref / Cheque No column (bank only)'],
  bank_category: ['enum', 'party (a payment to or from a customer or vendor) | bank_charges | interest | salary | gst | tax | pf_esi | loan | rent | other (bank only)'],
  payment_mode: ['enum', 'NEFT | RTGS | IMPS | UPI | FT | TRF | CHQ (bank only; blank when not written)'],
  counterparty: ['string', 'name written in the bank description, e.g. GANESH PLUMBING SUPPLI (bank only)'],
  trailing_numbers: ['list', 'numbers written after the name in the bank description, e.g. ["636"] (bank only)'],
  refs_in_text: ['list', 'invoice / bill references written out in the narration or description, in SAP form, e.g. ["INV-2113","SBC/897/26-27"]'],
  mentioned_refs: ['list', 'every invoice / bill reference the record mentions in any text field, in SAP form: written-out references plus bare bill numbers (e.g. "636" at the end of a bank line) resolved to the party\'s SAP bill with that number; sap: its own Reference. Not yet filtered to the party'],
  cheque_number: ['string', 'cheque number written on the record: bank CHQ / clearing lines, or a cheque number mentioned in a Tally narration; blank otherwise'],
  linked_sap_references: ['list', 'SAP references of the invoices this record is linked to by reconciliation (a voucher\'s invoices; a bank line\'s invoices through its voucher)'],
  party_references: ['list', 'every SAP reference of this record\'s party'],
  net: ['number', 'net amount before GST (sap only)'],
  gst: ['number', 'GST amount (sap only)'],
  gross: ['number', 'gross amount (sap only)'],
  due_date: ['date', 'due date (sap only)'],
  days_past_due: ['number', 'days between due_date and the latest date in the data (sap only; negative = not yet due)'],
  weekday: ['enum', 'Monday … Sunday'],
  day: ['number', 'day of month 1-31'],
  month: ['string', 'YYYY-MM'],
  is_month_end: ['boolean', 'dated on the last day of its month'],
  exception_type: ['enum', 'unmatched | duplicate | amount_mismatch | needs_review (from reconciliation); blank when the record has no exception'],
  is_reconciled: ['boolean', 'has at least one confirmed reconciliation link'],
  link_count: ['number', 'number of reconciliation links of this record'],
  category: ['string', 'OUTPUT so far: the category the category rules produced (readable by reference and flag rules only)'],
  reference: ['string', 'OUTPUT so far: the reference the reference rules produced, ";"-joined (readable by flag rules only)'],
};

const r2 = (paise) => (paise == null ? null : Math.round(paise) / 100);
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayInfo = (d) => {
  if (!d) return { weekday: '', day: null, month: '', is_month_end: false };
  const dt = new Date(`${d}T00:00:00Z`);
  const next = new Date(dt.getTime() + 86400000);
  return { weekday: WEEKDAYS[dt.getUTCDay()], day: dt.getUTCDate(), month: d.slice(0, 7), is_month_end: next.getUTCDate() === 1 };
};

/** Party lookup by the name written on a bank line, used when reconciliation did not link the line. */
function partyByName(parties, name) {
  if (!name) return null;
  const scored = parties.map((p) => ({ p, s: nameScore(name, p.name) })).sort((a, b) => b.s - a.s);
  const [best, second] = scored;
  return best && best.s >= 0.8 && best.s - (second?.s ?? 0) >= 0.15 ? best.p : null;
}

/**
 * Build one view per record from the reconciliation context.
 * Amounts are rupees (2 decimals) here, because that is what rule writers think in.
 */
export function buildRecordViews(ctx) {
  const parties = [...(ctx.parties?.values() ?? [])];
  const partyById = new Map(parties.map((p) => [p.code, p]));
  const refsByParty = new Map();
  for (const inv of ctx.invoices) {
    if (!inv.partyCode || !inv.reference) continue;
    if (!refsByParty.has(inv.partyCode)) refsByParty.set(inv.partyCode, new Set());
    refsByParty.get(inv.partyCode).add(inv.reference);
  }
  const exc = new Map([...ctx.exceptions.values()].map((e) => [`${e.source}:${e.recordId}`, e.type]));
  const confirmed = new Map();
  for (const l of ctx.links) {
    for (const ref of [l.left, l.right]) {
      const k = `${ref.source}:${ref.id}`;
      const c = confirmed.get(k) ?? { all: 0, sure: 0 };
      c.all += 1;
      if (l.type !== 'review') c.sure += 1;
      confirmed.set(k, c);
    }
  }
  const lastDate = [...ctx.bankLines, ...ctx.vouchers].map((r) => r.date).filter(Boolean).sort().pop() ?? null;
  const invRef = (id) => ctx.invoiceById.get(id)?.reference;
  const uniq = (xs) => [...new Set(xs.filter(Boolean))];

  const base = (source, id, date, partyId, extra) => {
    const p = partyId ? partyById.get(partyId) : null;
    const links = confirmed.get(`${source}:${id}`) ?? { all: 0, sure: 0 };
    return {
      source,
      source_id: id,
      txn_date: date ?? '',
      party_id: partyId ?? '',
      party_name: p?.name ?? '',
      party_type: p?.type ?? '',
      party_references: partyId ? [...(refsByParty.get(partyId) ?? [])] : [],
      ...dayInfo(date),
      exception_type: exc.get(`${source}:${id}`) ?? '',
      is_reconciled: links.sure > 0,
      link_count: links.all,
      sap_reference: '', narration: '', ledger: '', ledger_kind: '', description: '', bank_ref_no: '',
      bank_category: '', payment_mode: '', counterparty: '', trailing_numbers: [], refs_in_text: [], mentioned_refs: [], cheque_number: '', category: '', reference: '',
      linked_sap_references: [], net: null, gst: null, gross: null, due_date: '', days_past_due: null,
      ...extra,
    };
  };

  // A bare number ("636", "2112") is a bill of the record's party when that party has exactly one
  // SAP reference with that number.
  const numberOf = (ref) => { const m = String(ref).match(/\d+/); return m ? String(Number(m[0])) : null; };
  const resolveBareNumbers = (nums, partyId) => {
    const refs = partyId ? [...(refsByParty.get(partyId) ?? [])] : [];
    if (!refs.length) return [];
    return nums.flatMap((n) => {
      const hits = refs.filter((r) => numberOf(r) === String(Number(n)));
      return hits.length === 1 ? hits : [];
    });
  };

  const views = [];
  for (const inv of ctx.invoices) {
    if (!inv.postingDate) continue;
    const days = inv.dueDate && lastDate ? Math.round((Date.parse(lastDate) - Date.parse(inv.dueDate)) / 86400000) : null;
    views.push(base('sap', inv.id, inv.postingDate, inv.partyCode, {
      direction: inv.docType === 'sales' ? 'in' : 'out',
      amount: r2(inv.gross),
      doc_type: inv.docType ?? '',
      text: [inv.partyName, inv.reference].filter(Boolean).join(' '),
      sap_reference: inv.reference ?? '',
      refs_in_text: inv.reference ? [inv.reference] : [],
      mentioned_refs: inv.reference ? [inv.reference] : [],
      linked_sap_references: inv.reference ? [inv.reference] : [],
      net: r2(inv.net), gst: r2(inv.gst), gross: r2(inv.gross),
      due_date: inv.dueDate ?? '',
      days_past_due: days,
    }));
  }
  for (const v of ctx.vouchers) {
    if (!v.date) continue;
    const sapParty = v.sapLinks.map((id) => ctx.invoiceById.get(id)?.partyCode).find(Boolean);
    const partyId = v.partyCode ?? sapParty ?? null;
    const lm = ctx.ledgerMap?.get(v.ledger);
    views.push(base('tally', v.id, v.date, partyId, {
      direction: v.direction,
      amount: r2(v.amount),
      doc_type: v.type ?? '',
      text: [v.ledger, v.narration].filter(Boolean).join(' '),
      narration: v.narration ?? '',
      ledger: v.ledger ?? '',
      ledger_kind: lm?.kind ?? '',
      refs_in_text: uniq(extractSapRefs(v.narration)),
      mentioned_refs: uniq([...extractSapRefs(v.narration), ...resolveBareNumbers(barNumbersInNarration(v.narration), partyId)]),
      cheque_number: chequeNo(v.narration) ?? '',
      linked_sap_references: uniq(v.sapLinks.map(invRef)),
    }));
  }
  for (const b of ctx.bankLines) {
    if (!b.date) continue;
    const viaVoucher = b.voucherLinks.map((id) => ctx.voucherById.get(id)).filter(Boolean);
    const partyId = viaVoucher.map((v) => v.partyCode).find(Boolean)
      ?? (b.cls === 'party' ? partyByName(parties, b.parsed?.name)?.code : null) ?? null;
    const trailing = (b.parsed?.refTokens ?? []).flatMap((t) => t.match(/\d+/g) ?? []);
    views.push(base('bank', b.id, b.date, partyId, {
      direction: b.direction,
      amount: r2(b.amount),
      doc_type: b.direction === 'in' ? 'credit' : 'debit',
      text: b.description ?? '',
      description: b.description ?? '',
      bank_ref_no: b.refNo ?? '',
      bank_category: b.cls ?? '',
      payment_mode: b.parsed?.mode ?? '',
      counterparty: b.parsed?.name ?? '',
      trailing_numbers: trailing,
      refs_in_text: uniq(extractSapRefs(b.description)),
      mentioned_refs: uniq([...extractSapRefs(b.description), ...resolveBareNumbers(trailing, partyId)]),
      cheque_number: b.parsed?.cheque ?? '',
      linked_sap_references: uniq(viaVoucher.flatMap((v) => v.sapLinks.map(invRef))),
    }));
  }
  return views;
}

// References written in free text, in the form SAP uses. Reuses the reconciliation's extractor.
/** Bill numbers written without a prefix in a narration: "bill no 812", "bills 812 & 813". */
function barNumbersInNarration(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/\bbills?\s*(?:no\.?|nos\.?|#)?\s*((?:\d{2,6})(?:\s*(?:,|&|and)\s*\d{2,6})*)/gi)) {
    out.push(...(m[1].match(/\d{2,6}/g) ?? []));
  }
  return out;
}

// Only forms SAP uses count (INV-2113, SBC/897/26-27); "GSTR-3B" in a GST narration is not a bill.
function extractSapRefs(text) {
  return extractRefs(text).flatMap((r) => {
    if (r.prefix === 'INV') return [r.key];
    const p = refParts(r.key);
    return p.year ? [`${p.prefix}/${p.num}/${p.year}`] : [];
  });
}
