# Branch pricing and accounting

Use the authenticated branch session under `/api/v1/finance/`. Send JSON and a unique `Idempotency-Key` per write. Retry the same payload and key after a timeout. A changed payload with the same key conflicts. The read-only allocation calculation accepts a POST without a key. Amounts are whole LKR. Business dates use the branch timezone.

## Pricing

GET settings returns the business date, policy and period versions, tender choices and permitted manual accounts. POST policy replaces the rules and margin floor using the current version. Omitted tenders retain the previous choices. This example enables a sample rule.

```json
{"version":0,"marginBps":1000,"rules":[{"name":"VAT","kind":"Both","rate":1800,"base":10000,"enabled":true}]}
```

Rates, taxable bases and margin floors use basis points. The starting rules are disabled. Version zero accepts legacy purchase line tax rates. Saving a policy switches new purchases to server-calculated taxes. Purchase drafts retain their tax snapshot across later changes. Levy amounts are business costs. Customer totals include merchandise after discount, sales tax and freight.

POST rate accepts version 0 for creation, then id and current version for edits. Include starts and ends as inclusive branch dates. Offer uses sku and price, Contract adds party, and Dealer uses party and discountBps. GET rates lists rules. Public products show applicable offers. Staff quotes use the lowest eligible price.

POST quote accepts lines such as `[{"sku":"T1","qty":3}]` with optional party, discount, freight, validUntil and expectedTotal. A stale expected total conflicts. Read the result with GET quotes?id=UUID. Review flagged quotes through the approvals API. POST allocation with id, sku, zero-based start and qty to calculate a partial refund from that snapshot. This operation only calculates amounts.

## Credit

POST terms sets party, version, enabled, limit and days. GET credit?party=UUID shows availability. POST hold with the quote id reserves credit under the counter policy. Overdue balances block new credit. GET exposures lists holds. POST release takes id and note for an unused hold. Sales invoicing and settlement are separate phases.

## Books

POST journal accepts date, debit, credit, amount and note. Set opening to true for opening balance sheet pairs. A separate reviewer uses POST review with id, approve and note. Corrections require another entry. Inventory and purchasing post directly in their database transaction. Reconcile the migration against existing receipts before importing any opening amounts.

GET journals, ledger, trial and tax-register accept from and to dates. Pass nextBefore as before for subsequent ledger pages. Trial totals are decimal strings to preserve precision. Net covers posted income and expense accounts for the selected range. The tax register covers purchases.

POST period takes version from periodVersion, through, yearEnd and note. The closing date is inclusive. Use null to reopen a soft lock. Year-end locks prevent reopening through the locked date.

Run the HTTP journeys in test/finance.ts with npm run check and an empty disposable TEST_DATABASE_URL. The database suite also compares historical postings before and after rebuilding migration 6.
