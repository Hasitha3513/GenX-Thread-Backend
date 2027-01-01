# Customer accounts and loyalty

Run npm run build and npm run migrate -- up before serving traffic. Back up first. Version 11 starts the rewards ledger for new member orders. It does not issue points for past invoices. Review and import any opening points separately. A down migration removes membership profiles, settings, requests, sale rules and points. Restore from backup for production recovery.

Use the existing authenticated Customer identity and active branch. Customer contact changes do not change a login, password, membership, display name or staff privileges. Amounts are whole LKR. For every write use an Idempotency-Key and repeat it with the same body on a retry. All POST names below use /api/v1/finance/.

## Customer workspace

- GET /api/v1/me/profile returns contact and branch credit information. POST saveProfile with version (initially 0), contact, phone, address and consent. Use the new version on the next edit. Consent records the customer's communication preference.
- GET /api/v1/me/orders, invoices, quotes, payments, balances, statements, returns, requests and rewards each use the same /api/v1/me/ prefix. Orders, invoices, quotes, requests and returns accept a UUID as the final path segment. Order details include delivery tracking. These reads use the session identity.
- POST cancelOrder with id, version and reason for an unassigned online order that is placed or pending review. A ready, dispatched or invoiced order requires staff attention.
- POST contactShop with order, kind and message to open an order-linked enquiry. Choose Delivery, Return, Warranty, Billing or Other. The desk can resolve one outstanding request per order and kind. A message alone never moves stock or money.
- GET /api/v1/me/statements?from=2026-01-01&to=2026-01-31 returns the opening balance, invoices, cleared receipts, reversals, approved return credits, refunds and running balances. Dates are inclusive branch dates. Narrow the period for more than 500 entries. Pending cheques appear in balances. The invoice snapshot retains the amount at issue.

## Points

GET /api/v1/me/rewards exposes the current balance, lifetime earnings, tier, next threshold, expiring grants and the last 100 postings. A grant is valid through its expiry day. Non-expiring promotional awards and tier earnings are tracked independently. Awards do not raise the customer's lifetime tier.

POST preview with lines and optional redeem. The server returns benefits, prices, charges and grand. On checkout supply the same redeem amount and expectedTotal. One point discounts one LKR before tax. The initial minimum is 100 points and the cap is 20 percent of merchandise. At least one LKR of merchandise must remain. Preview does not debit the wallet. Pending approvals recheck the available balance before reserving inventory and posting points. If funds changed, reprice or cancel.

The initial plan earns one point per LKR 100 of net merchandise. Silver starts at 5,000 earned points and adds 25 percent. Gold starts at 15,000 and adds 50 percent with free delivery when enabled. The server applies the freight waiver at pricing. The delivery fee remains subject to the existing checkout rules.

An order retains its own earning rule. Fully cleared invoices earn points after handover for deliveries. Cancelled orders restore redemption to the original grants and expiry dates. Reversals and approved returns adjust previous earnings. A partial return uses the original line discount allocation. The ledger can show a negative balance when earnings already spent are reversed. The customer can earn back the difference. No points are granted retroactively to orders placed before this migration.

## Staff controls

- Sales and Accounts can use GET customers?search=term or customers?party=UUID, GET customerRequests and POST replyRequest with id, version 1 and reply. Responses are visible to the owner. Use GET customerStatement?party=UUID with optional from and to when permitted.
- Managers use GET rewardSettings and POST rewardPlan with the current version, the full plan and statements objects. Set gold above silver. The statement flags control customer, sales and accounts access independently. Days sets the default report window. Zero includes all dates.
- POST awardPoints with party, points, note, optional expires and reminder. Use a customer-safe note. The reminder appears in the wallet during the specified window. The API records the reminder for display. It does not send notifications.

Use npm run check against an empty disposable genx_test database. The tests include concurrent redemption, expired grants, review and cancellation, receipt reversal, payment clearing, COD delivery, return adjustments, account isolation, staff permissions and ledger reconciliation.
