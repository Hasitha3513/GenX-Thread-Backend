# Branch payments and settlement

Use the signed-in branch under /api/v1/finance/. Amounts are whole LKR and dates follow the branch business day. Apply migration 8 with npm run migrate -- up. Existing invoices start at their recorded issue balance. Reconcile any offline collections before recording them. A down migration drops settlement history without undoing ledger entries or credit changes. Use a database backup for recovery.

## Recording a collection

GET balances?invoice=UUID returns total, paid, pending, balance and available. Balance is the outstanding debt. Available subtracts pending cheques. The original invoice document stays immutable. GET invoices?id=UUID includes live totals beside the document.

POST receipt with a unique Idempotency-Key and JSON such as

```json
{"invoice":"36bc6747-dac9-4924-af27-b506d72a9852","method":"Cash","expectedAvailable":4100,"amount":1500}
```

Send the same key and body to retry. A stale available amount, overpayment or changed intent conflicts. Refresh balances before submitting a new intent. One receipt applies to one issued invoice. Use POST payout with purchase instead of invoice for a received supplier purchase. Read GET payables?purchase=UUID first. Sales staff can collect cash. Accounts and Manager can record all supported methods, make payouts and review payments subject to their branch permissions.

- Cash posts immediately. Omit reference.
- Bank transfer records a confirmed transfer. Check external bank evidence before posting.
- Cheque starts Pending and reserves the amount. A pending customer cheque blocks additional credit until resolved.
- Bank transfer and Cheque require reference. Use a unique bank-qualified reference for each company and method. References are case insensitive and spaces are ignored. Send only reconciliation identifiers.

The endpoints record funds handled externally. No bank or card processor is contacted.

## Review and accounting

POST settle with payment id, current version, decision and note. A different authorized operator performs the review. Clear or Return a pending cheque. Reverse a cleared posting to correct an error. Returned and Reversed are final. Reversal records a compensating journal on the current open day. Each command shares a transaction with idempotency, audit, exposure and ledger updates.

GET payments accepts one optional invoice, purchase or party UUID. GET balances supports invoice or party. Customers see only their own sales and receive no bank references. Finance staff can read GET paymentHistory?id=UUID for each decision, its actor and its note. Narrow filters for results over 500 rows.

GET statement?day=YYYY-MM-DD groups events by method and state. Pending and cleared rows may describe the same cheque. Use cleared less reversed for posted amounts. GET cash returns expected net cash movement and closed status. POST closeCash with day and counted after reconciling that movement. The count must match exactly. Closing prevents further cash entries on that business day. Cash outflows require sufficient same-day net cash.

## Verification

Run npm run check with TEST_DATABASE_URL set to an empty disposable PostgreSQL database. test/finance.ts exercises simultaneous receipts, retries, review permissions, branch isolation, cheque returns, reversals, supplier payments, closing and ledger reconciliation.
