# Standard record rules (second test set)

A deliberately different rule set, used to show that nothing in the engine is tied to the sample rules.

## Categories
- Money from customers is **Income**.
- Vendors whose SAP ID starts with V201 are **Direct Material**; V202 are **Direct Labour**; V203 are **Plant & Machinery**.
- Every other vendor is **Overheads**.
- Statutory payments (GST, TDS, PF, ESI) are **Statutory**.
- Everything else is **Other**.

## References
- SAP invoices: their own reference, in lower case.
- Tally vouchers and bank lines: the reference of the SAP invoice they were reconciled to; if there are several, list them all separated by ";".

## Flags
- **big_ticket**: ₹5 lakh or more.
- **month_end**: dated on the last day of a month.
- **cheque**: a bank line paid or received by cheque.
- **unlinked**: a Tally voucher or bank line with no reconciliation link.
