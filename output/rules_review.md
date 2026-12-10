# Compiled rules: review before applying

Rules file: rules_sample.compiled.json  ·  hash 25e9836d5d34  ·  compiled file rules_sample.compiled.json (file)

Rules apply in this order. For category and reference the first matching rule wins; every matching flag is added.

## category

| id | when | value | from the rules |
| --- | --- | --- | --- |
| C1 | party_type eq "customer" AND direction eq "in" | {"const":"Revenue"} | Sales invoices, and receipts from customers, are Revenue. |
| C2 | party_type eq "vendor" AND party_name contains_any ["cement","steel","sand","aggregate","brick","block","ready mix","concrete","timber","tile","sanitary","granite","glass","alumin","paints","hardware","plumbing","electricals","cable"] AND party_name not_contains_any ["contractor"] | {"const":"Materials"} | Vendors who supply building materials are Materials. |
| C3 | party_type eq "vendor" AND party_name contains_any ["contractor","shuttering","bar bending","fabrication","welding","waterproofing","earthworks"] | {"const":"Subcontract"} | Contractors who do work on site are Subcontract. |
| C4 | party_type eq "vendor" AND party_name contains_any ["crane","hoist","scaffolding","rental","earthmover","equipment hire","transit mixer"] | {"const":"Equipment Hire"} | Hire of equipment is Equipment Hire. |
| C5 | party_type eq "vendor" AND party_name contains_any ["architect","consultant","surveyor","testing","laborator","security"] | {"const":"Professional Services"} | Architects, consultants, surveyors, testing laboratories and security services are Professional Services. |
| C6 | party_type eq "vendor" AND party_name contains_any ["transport","roadlines","logistics","diesel","fuel"] | {"const":"Logistics & Fuel"} | Transport and diesel are Logistics & Fuel. |
| C7a | (ledger_kind in ["salary","pf_esi"] OR bank_category in ["salary","pf_esi"]) | {"const":"Payroll"} | Salaries, PF and ESI are Payroll. |
| C7b | (ledger_kind in ["gst","tax"] OR bank_category in ["gst","tax"]) | {"const":"Taxes"} | GST and TDS payments are Taxes. |
| C7c | (ledger_kind eq "bank_charges" OR bank_category eq "bank_charges") | {"const":"Bank Charges"} | Bank charges are Bank Charges. |
| C7d | direction eq "in" AND (ledger_kind eq "interest" OR bank_category eq "interest") | {"const":"Interest Income"} | Interest received is Interest Income. |
| C7e | (ledger_kind eq "loan" OR bank_category eq "loan") | {"const":"Finance Costs"} | Loan EMIs are Finance Costs. |
| C7f | (ledger_kind eq "rent" OR bank_category eq "rent") | {"const":"Rent"} | Office rent is Rent. |
| C8 | source eq "tally" AND doc_type eq "journal" | {"const":"Bank Charges"} | Journal vouchers in Tally are Bank Charges. |
| C9 | anything else | {"const":"Uncategorised"} | Anything else is Uncategorised. |

## reference

| id | when | value | from the rules |
| --- | --- | --- | --- |
| R1 | source eq "sap" | {"field":"sap_reference"} | For an SAP invoice, the reference is its own Reference. |
| R2 | source eq "tally" AND ledger_kind in ["trade","unknown"] | {"field":"refs_in_text","pick":"first"} | For a Tally voucher, the reference is the bill or invoice number quoted in the narration, in SAP form; the first if several. |
| R3 | source eq "bank" AND bank_category eq "party" AND trailing_numbers not_empty | {"match_party_reference":{"numbers_from":"trailing_numbers"}} | For a bank line, find the party's SAP bill with the number written at the end of the description; blank if there is no number. |

## flags

| id | flag | when | from the rules |
| --- | --- | --- | --- |
| F1 | high_value | amount gte 1000000 | Any record of ₹10 lakh or more. |
| F2 | round_amount | amount multiple_of 10000 | An amount that is a whole multiple of ₹10,000. |
| F3 | weekend | weekday in ["Saturday","Sunday"] | Dated on a Saturday or a Sunday. |
| F4 | no_party | party_id is_empty AND ((source eq "tally" AND doc_type in ["receipt","payment"] AND ledger_kind in ["trade","unknown"]) OR (source eq "bank" AND bank_category eq "party")) | A payment or receipt with a customer or vendor whose SAP ID cannot be found. |
| F5 | exception | exception_type not_empty | Anything the reconciliation flagged as an exception. |
| F6 | overdue | source eq "sap" AND days_past_due gt 0 | An invoice that is past its due date. |

## Issues to check

- **unclear_rule** (warning): The rule does not say as of which date, or whether paid invoices count. Compiled as: due date before the latest date in the data, for every invoice. (rule: "overdue: an invoice that is past its due date")
- **unclear_rule** (warning): An interest journal matches both rules. The more specific rule (Interest Income) is placed first; the overlap is reported. (rule: "Journal vouchers in Tally are Bank Charges / Interest received is Interest Income")
- **unclear_rule** (warning): Both rules mention electrical. Compiled so that names containing 'contractor' are never Materials. (rule: "electrical goods and cables (Materials) / electrical contractors (Subcontract)")
- **conflict** (warning) [C7d, C8]: 3 record(s) match both C7d and C8 with different category values (Interest Income vs Bank Charges). The first rule was used.
- **unresolved_value** (info) [R3]: 22 record(s) matched R3 but no reference could be worked out: the line quotes 2 bills (INV-2112, INV-2110); the line quotes 2 bills (INV-2103, INV-2140); the line quotes 2 bills (RKLC/800/26-27, RKLC/811/26-27)
- **unused_rule** (info) [F4]: F4 did not match any record in this data

