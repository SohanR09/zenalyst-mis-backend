// Orchestrates one reconciliation run over normalised records.
// Pure function of its input: the same CSVs always give the same links, exceptions and figures.
import { ReconContext, EXCEPTION_PRIORITY } from './context.js';
import { buildPartyDirectory, classifyBankLine } from './parties.js';
import { parseBankDescription } from './names.js';
import { passJournals, passExactAmount, passSplit, passAmountDiff, passWrongSide, passUniqueAmount } from './tallyBank.js';
import { indexInvoices, passReference, passAmount, passPartPayments, passPartPairs } from './sapTally.js';
import { findTallyDuplicateCandidates, confirmTallyDuplicates, findSapDuplicates } from './duplicates.js';
import { fmt } from '../ingest/parsers.js';

export function reconcile({ invoices, vouchers, bankLines }) {
  const ctx = new ReconContext({ invoices, vouchers, bankLines });

  // 0. Parties and bank-line classification
  const dir = buildPartyDirectory(invoices, vouchers);
  ctx.parties = dir.parties;
  ctx.ledgerMap = dir.ledgerMap;
  for (const b of bankLines) {
    b.parsed = parseBankDescription(b.description);
    b.cls = classifyBankLine(b.description);
  }
  for (const v of vouchers) v.partyCode = ctx.ledgerMap.get(v.ledger)?.partyCode ?? null;

  // 1. Duplicates in the books (candidates first; confirmed after bank matching)
  findTallyDuplicateCandidates(ctx);
  const sapDups = findSapDuplicates(ctx);

  // 2. Tally <-> bank, surest first. Suspected later copies of duplicates go last, so the
  //    original entry gets the bank line.
  const originals = vouchers.filter((v) => !v.dupCandidateOf);
  const laterCopies = vouchers.filter((v) => v.dupCandidateOf);
  passJournals(ctx);
  passExactAmount(ctx, originals);
  passExactAmount(ctx, laterCopies);
  passSplit(ctx);
  passAmountDiff(ctx);
  passWrongSide(ctx);
  passUniqueAmount(ctx);
  const tallyDups = confirmTallyDuplicates(ctx);

  // 3. SAP <-> Tally
  indexInvoices(ctx);
  passReference(ctx);
  // Fuzzy passes repeat until nothing changes: each match can open up the next one
  // (a learned TDS rate, or the balance left after a part payment).
  for (let i = 0; i < 4; i++) {
    const added = passAmount(ctx) + passPartPayments(ctx) + passReference(ctx) + passPartPairs(ctx);
    if (!added) break;
  }
  passPartPairs(ctx, { final: true });

  // 4. Exceptions
  raiseExceptions(ctx, { tallyDups, sapDups });

  return ctx;
}

function raiseExceptions(ctx, { tallyDups, sapDups }) {
  const P = EXCEPTION_PRIORITY;
  for (const v of tallyDups) {
    ctx.flag('tally', v.id, 'duplicate', `Same ${v.type} entered twice (see ${v.duplicateOf})`, P.duplicate);
  }
  for (const inv of sapDups) {
    const paidTwice = inv.allocs.length > 0;
    ctx.flag('sap', inv.id, 'duplicate',
      `Same bill posted twice in SAP (see ${inv.duplicateOf}, ref ${ctx.invoiceById.get(inv.duplicateOf).reference})${paidTwice ? '; both copies have been paid' : ''}`,
      P.duplicate);
  }
  for (const b of ctx.bankLines) {
    if (b.voucherLinks.length || b.review) continue;
    ctx.flag('bank', b.id, 'unmatched', bankUnmatchedNote(b), P.unmatched);
  }
  for (const v of ctx.vouchers) {
    if (v.duplicateOf || v.review) continue;
    if (!v.bankLinks.length) {
      ctx.flag('tally', v.id, 'unmatched', `${cap(v.type)} of ${fmt(v.amount)} not found on the bank statement`, P.unmatched);
      continue;
    }
    if ((v.type === 'receipt' || v.type === 'payment') && v.partyCode && !v.sapLinks.length && !v.sapReview) {
      ctx.flag('tally', v.id, 'unmatched', `No SAP ${v.type === 'receipt' ? 'sales' : 'purchase'} invoice found for this ${v.type} (party ${ctx.parties.get(v.partyCode)?.name})`, P.unmatched);
    }
  }
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function bankUnmatchedNote(b) {
  switch (b.cls) {
    case 'bank_charges': return 'Bank charge not booked in Tally';
    case 'interest': return 'Interest credit not booked in Tally';
    case 'salary': case 'gst': case 'tax': case 'pf_esi': case 'loan': case 'rent':
      return `${b.cls.replace('_', '/').toUpperCase()} ${b.direction === 'in' ? 'credit' : 'debit'} not recorded in Tally`;
    default:
      return b.direction === 'in'
        ? `Money received (${fmt(b.amount)}${b.parsed?.name ? ` from ${b.parsed.name}` : ''}) not recorded in Tally`
        : `Payment (${fmt(b.amount)}${b.parsed?.name ? ` to ${b.parsed.name}` : ''}) not recorded in Tally`;
  }
}
