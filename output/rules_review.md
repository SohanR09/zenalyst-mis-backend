# Compiled rules: review before applying

Rules file: rules_sample.md  ·  hash df12c5c5ab02  ·  cache (database) (gemini:gemini-3.5-flash)

Rules apply in this order. For category and reference the first matching rule wins; every matching flag is added.

## category

| id | when | value | from the rules |
| --- | --- | --- | --- |
| C1 | doc_type eq "sales" | {"const":"Revenue"} | Sales invoices are "Revenue". |
| C2 | party_type eq "customer" AND direction eq "in" AND doc_type ne "sales" | {"const":"Collections"} | Money received from customers is "Collections". |
| C3 | (ledger_kind eq "salary" OR bank_category eq "salary") | {"const":"Payroll"} | Salaries are "Payroll". |
| C4 | (ledger_kind in ["gst","tax","pf_esi"] OR bank_category in ["gst","tax","pf_esi"]) | {"const":"Statutory"} | GST, TDS and PF/ESI payments are "Statutory". |
| C5 | (ledger_kind eq "rent" OR bank_category eq "rent") | {"const":"Rent"} | Office rent is "Rent". |
| C6 | (ledger_kind eq "loan" OR bank_category eq "loan") | {"const":"Finance cost"} | Loan instalments are "Finance cost". |
| C7 | (ledger_kind eq "bank_charges" OR bank_category eq "bank_charges") | {"const":"Bank charges"} | Bank charges are "Bank charges". |
| C8 | (ledger_kind eq "interest" OR bank_category eq "interest") | {"const":"Interest income"} | Interest credited by the bank is "Interest income". |
| C9 | party_type eq "vendor" AND party_name contains_any ["contractor","labour","shuttering","bar bending","fabrication","welding","earthwork"] | {"const":"Subcontract"} | "Subcontract": labour and work contractors, such as shuttering, bar bending, fabrication, painting, electrical and earthwork contractors. |
| C10 | party_type eq "vendor" AND party_name contains_any ["earthmover","crane","hoist","transit mixer","scaffolding","equipment hire"] | {"const":"Equipment hire"} | "Equipment hire": hire of earthmovers, cranes, transit mixers and scaffolding. |
| C11 | party_type eq "vendor" AND party_name contains_any ["consultant","architect","surveyor","security","testing","laboratory","laboratories"] | {"const":"Professional fees"} | "Professional fees": consultants, architects, surveyors, security services and testing labs. |
| C12 | party_type eq "vendor" AND party_name contains_any ["roadline","transport","diesel","fuel","logistics"] | {"const":"Logistics"} | "Logistics": transport and fuel. |
| C13 | party_type eq "vendor" AND party_name contains_any ["cement","steel","sand","aggregate","ready mix","concrete","brick","block","hardware","electrical","cable","plumbing","paint","tile","sanitaryware","glass","aluminium","timber","granite","waterproofing"] AND party_name not_contains_any ["contractor","contractors"] | {"const":"Materials"} | "Materials": suppliers of cement, steel, sand, aggregates, ready-mix concrete, bricks, hardware, electrical goods and cables, plumbing items, paint, tiles, glass, timber, granite and waterproofing. |

## reference

| id | when | value | from the rules |
| --- | --- | --- | --- |
| R1 | party_id not_empty | {"list":{"join":";","sort":true,"field":"mentioned_refs","only_in":"party_references"}} | Keep a reference only if it matches an invoice of the same party in SAP. If there are several, sort them and separate them with ";". If there are none, leave the field blank. |

## flags

| id | flag | when | from the rules |
| --- | --- | --- | --- |
| F1 | high_value | amount gte 1000000 | high_value when the amount is ₹10,00,000 or more. |
| F2 | no_reference | ((source eq "tally" AND doc_type in ["receipt","payment"]) OR source eq "bank") AND party_type in ["customer","vendor"] AND reference is_empty | no_reference for a Tally receipt or payment, or a bank line, that is with a customer or vendor but has no reference. |
| F3 | cheque | ((source eq "bank" AND (payment_mode eq "CHQ" OR cheque_number not_empty)) OR (source eq "tally" AND cheque_number not_empty)) | cheque for bank lines that are cheque payments or cheque deposits, and for Tally vouchers whose narration mentions a cheque number. |

