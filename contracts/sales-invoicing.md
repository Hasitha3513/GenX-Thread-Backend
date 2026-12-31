# Sales and invoicing

Build and run `npm run migrate -- up` before serving traffic. Migration 7 adds orders, immutable invoice snapshots and sale movement handling. Back up before upgrading. The down migration drops orders and invoices and cannot reverse posted sales, credit exposure or sold units. Use rollback tests only on an isolated database.

Use authenticated branch sessions and whole LKR. Send JSON and a unique Idempotency-Key per write. Retry identical requests with the same key. For a changed intent, reload the current version and use a new key. The checkout account and branch come from the session. All short paths below use /api/v1/finance/.

## Customer

POST preview with `{"lines":[{"id":"T1","qty":1}]}` returns current prices, charges and grand total. It creates no order or hold. Duplicate IDs combine before pricing. Use those values for POST /api/v1/branches/{branch}/orders or POST checkout.

```json
{"name":"Example","phone":"077 000 0011","delivery":"Pickup","method":"Pay on pickup","lines":[{"id":"T1","qty":1,"price":4100}],"expectedTotal":4100}
```

Delivery requires address and an enabled method. Price changes conflict. A placed order reserves shop stock for 24 hours. A pending_review order requests an independent decision and reserves no units. Staff must recheck it through ready after approval. Expired reservations require cancellation and a new checkout.

GET orders and GET invoices return the latest 100 documents with a more flag. Add ?id=UUID to read one. Customers see their own records. Invoice lookups use the invoice UUID, order lookups use the order UUID. The invoice balance is the amount at issue.

## Staff

1. For a counter sale use POST quote, obtain any required approval, then POST order with quote UUID and method. Each quote can produce one order. On account requires a customer with sufficient credit.
2. POST ready with id and version. Use the returned version for the next operation. POST cancel with id, version and reason releases reservations and unposted credit. Invoiced orders are final.
3. Accounts or Manager can POST /api/v1/branches/{branch}/orders/{id}/pickup-credit with version, balance and reason for a ready pay-on-pickup order. This records the original method, operator, business date and due date. The current phase supports the full unpaid amount.
4. POST invoice with id, version and expectedTotal. On-account invoices require Accounts or Manager. The server verifies reserved units, margin, credit and open accounting dates. It saves the invoice, serial and lot allocations, inventory movements, receivables, sales, output tax, levy and cost of sales atomically. Tender selection records intent. Receipts and payment clearing belong to Phase 8.

The HTTP tests in test/finance.ts exercise cross-branch access, stale totals and versions, concurrent invoice issue, credit, independent approval, reservation expiry and immutable documents. Run npm run check against an empty disposable TEST_DATABASE_URL.
