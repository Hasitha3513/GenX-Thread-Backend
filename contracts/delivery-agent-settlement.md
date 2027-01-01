# Delivery and agent settlement

Apply migration 10 using npm run migrate -- up after taking a backup. The migration adds stop state, append-only trips, monthly plans and payout snapshots. Existing delivery orders can be assigned. Import any previous delivery and settlement history separately before dispatching historical invoices. A down migration drops delivery history and cannot undo issued invoices, payment events or accounting entries. Use a backup for recovery.

All short routes below use /api/v1/finance/. Commands use the authenticated company, active branch, business day and actor. Send a distinct Idempotency-Key per intended POST. Retain that key with the exact JSON body across offline retries. Refresh the stop after a version conflict. Send whole LKR amounts.

## Dispatch and delivery

1. Sales or Manager reads GET dispatchQueue. POST assign with the order id, version 0 for a new assignment, active branch agent UUID, area and capacity in units per trip. Use the current stop version for reassignment. The dispatcher specifies the area and capacity. Validate route coverage operationally.
2. Agents read GET /api/v1/me/stops or GET stops?id=UUID. Agent access follows the assignment. The response contains the delivery contact, destination, quantities remaining and outstanding amount. Completed stops mask the contact for agents. Customers see route and completion through their existing orders.
3. Each step takes id and the latest delivery version. POST accept, then prepare for a placed order. POST dispatch once ready. Dispatch issues the invoice and removes the reserved units once. Retries of a failed trip reuse the invoice. Inventory for the full order leaves the shop at dispatch.
4. POST failDelivery with reason to record an unsuccessful visit. Dispatch again or reassign after failure. POST partial with sku, qty and signature for a load that leaves units outstanding. Dispatch the next trip before final handover. Each load must fit capacity.
5. POST deliver with signature and collected. The signature field records a recipient acknowledgement as text. A transfer needs a cleared receipt before handover. Pending cheques block completion. For COD, collect exactly the outstanding amount on the final trip. For prepayment, submit zero. Collection posts a single receipt to Agent cash. A repeated sync with the same command key returns the original result. A stale stop version cannot post again.
6. GET deliveryHistory?id=UUID provides the dispatcher with the ordered events and proof. Return approval waits for final delivery.

## Settlement

Accounts or Manager reads GET settlements?day=YYYY-MM-DD for collection, handover and agent payout records. POST remit with id, version and amount after counting the cash. A mismatch keeps the full amount in agent custody. Handover transfers it to branch cash on the receiving day. Direct reversals of delivery receipts are blocked. Follow the reviewed returns workflow for customer refunds.

GET earnings?agent=UUID&month=YYYY-MM calculates sales, commission, incentive, paid and balance. An agent can read only their own earnings. Only paid, completed and remitted orders count. Net merchandise excludes taxes and freight and reflects approved returns. Split trips allocate net value to the delivering agents in proportion to the line prices and quantities carried. Completion determines the month.

POST agentPlan with agent, month, version, target, rateBps and bonus. The initial defaults match the sales workspace at LKR 1,000,000 target, 200 basis points and LKR 10,000 bonus. Version zero creates a plan. The first payout locks that month's terms.

POST agentPayout with agent, month and amount equal to the current positive balance. Settlement records a snapshot, debits operating expenses and credits branch cash. An open cash drawer with sufficient funds is required. Later returns can produce a negative monthly balance for finance review. Recovery from another month requires separate reconciliation.

## Verification

Run npm run check with TEST_DATABASE_URL pointing to an empty disposable genx_test database. The finance HTTP journey checks assignment isolation, failed attempts, capacity, partial and final proof, offline replay, cash handover, concurrent payouts and balanced ledger entries.
