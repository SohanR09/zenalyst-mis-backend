// Shared mutable state for one reconciliation run.

export class ReconContext {
  constructor({ invoices, vouchers, bankLines }) {
    this.invoices = invoices;
    this.vouchers = vouchers;
    this.bankLines = bankLines;
    this.invoiceById = new Map(invoices.map((x) => [x.id, x]));
    this.voucherById = new Map(vouchers.map((x) => [x.id, x]));
    this.bankById = new Map(bankLines.map((x) => [x.id, x]));
    this.links = [];
    this.exceptions = new Map(); // `${source}:${id}` -> exception
    this.log = []; // pass statistics
    for (const inv of invoices) { inv.allocs = []; inv.rateBp = null; inv.duplicateOf = null; }
    for (const v of vouchers) { v.bankLinks = []; v.sapLinks = []; v.duplicateOf = null; v.review = false; }
    for (const b of bankLines) { b.voucherLinks = []; }
  }

  /**
   * Record a link. `rule` is the machine-readable rule id; `reason` is the human text
   * written to matches.csv. `amount` is the cash (paise) this link accounts for.
   */
  addLink({ left, right, type, confidence, reason, rule, amount = null, group }) {
    const link = { left, right, type, confidence, reason, rule, amount, group };
    this.links.push(link);
    if (type === 'review') return link;
    const touch = (ref) => {
      if (ref.source === 'tally') return this.voucherById.get(ref.id);
      return null;
    };
    const v = touch(left) ?? touch(right);
    const other = left.source === 'tally' ? right : left;
    if (v && other.source === 'bank') {
      v.bankLinks.push(other.id);
      this.bankById.get(other.id).voucherLinks.push(v.id);
    }
    if (v && other.source === 'sap') {
      v.sapLinks.push(other.id);
      const inv = this.invoiceById.get(other.id);
      inv.allocs.push({ voucherId: v.id, date: v.date, cash: amount ?? 0 });
    }
    return link;
  }

  flag(source, id, type, note, priority = 0) {
    const key = `${source}:${id}`;
    const existing = this.exceptions.get(key);
    // One exception per record: keep the most specific (highest priority) one.
    if (existing && existing.priority >= priority) return;
    this.exceptions.set(key, { source, recordId: id, type, note, priority });
  }

  stat(pass, count) { this.log.push({ pass, links: count }); }
}

export const EXCEPTION_PRIORITY = { duplicate: 40, amount_mismatch: 30, needs_review: 20, unmatched: 10 };
