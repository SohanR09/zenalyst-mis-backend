# Standard record rules (sample)

These rules were written for testing the rule engine. They follow the style the brief describes:
plain English, as a finance team would write them. They are not Zenalyst's sample file.

## 1. Categories

1. Sales invoices, and receipts from customers, are **Revenue**.
2. Vendors who supply building materials are **Materials**: cement, steel, sand and aggregates, bricks and
   blocks, ready mix concrete, timber, tiles and sanitaryware, granite, glass and aluminium, paints,
   hardware, plumbing supplies, and electrical goods and cables.
3. Contractors who do work on site are **Subcontract**: labour contractors, shuttering, bar bending,
   painting contractors, electrical contractors, fabrication and welding, waterproofing and earthworks.
4. Hire of equipment is **Equipment Hire**: cranes and hoists, scaffolding rentals, earthmovers and
   transit mixers.
5. Architects, consultants, surveyors, testing laboratories and security services are
   **Professional Services**.
6. Transport and diesel are **Logistics & Fuel**.
7. Salaries, PF and ESI are **Payroll**. GST and TDS payments are **Taxes**. Bank charges are
   **Bank Charges**. Interest received is **Interest Income**. Loan EMIs are **Finance Costs**.
   Office rent is **Rent**.
8. Journal vouchers in Tally are **Bank Charges**.
9. Anything else is **Uncategorised**.

## 2. References

- For an SAP invoice, the reference is its own Reference, exactly as SAP writes it.
- For a Tally voucher, the reference is the bill or invoice number quoted in the narration, written the
  way SAP writes it (for example INV-2113 or SBC/897/26-27). If it quotes more than one, use the first.
- For a bank line, the reference is the bill or invoice the payment settles. Remitters often write only
  the number at the end of the description (for example "636"); find the party's SAP bill with that
  number and use its full reference (GPS/636/26-27). Leave it blank if there is no number.
- Payroll, taxes, bank charges, interest, loan and rent lines have no reference.

## 3. Flags

- **high_value**: any record of ₹10 lakh or more.
- **round_amount**: an amount that is a whole multiple of ₹10,000.
- **weekend**: dated on a Saturday or a Sunday.
- **no_party**: a payment or receipt with a customer or vendor whose SAP ID cannot be found.
- **exception**: anything the reconciliation flagged as an exception.
- **overdue**: an invoice that is past its due date.
