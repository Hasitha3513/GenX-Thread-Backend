# Phase 0 · Commerce API proposal

Scope covers five selected frontend workflows and six proposed POST operations. The frontend defaults to demo and its client attaches bearer tokens, omits cookies and rejects redirects. Configure a future client base of /api/v1/ with relative paths beginning branches/{branch}/. Keep demo and live records separate. The proposed bearer scheme, URL structure and per-record versions need review before implementation.

## How to check

Run `python3 verify.py` with Python 3, PyYAML 6 and jsonschema 4.18+ in this directory. This checks example payloads against JSON Schema, invalid input rejection and selected arithmetic. The conflict scenarios in cases.json are acceptance criteria for future integration tests. Example IDs represent synthetic records.

From the frontend root run `node --test --test-isolation=none tests/accounts.test.js tests/hr.test.js tests/suite.test.js` with Node 24. These tests exercise the existing demo business rules. The server will need its own independent integration suite.

## Command mapping

| Operation | Frontend reference | Server commitments |
| --- | --- | --- |
| checkout | tests/accounts.test.js, tests/suite.test.js, src/commerce/domain.js | Bind customer to session. Merge duplicate SKUs before checking availability. Treat prices as expectations. Apply authorised discounts, tax and freight. Use FIFO for line cost and margin only. On review, record the request without stock, cash or points effects. Recheck on approval. |
| receive | tests/accounts.test.js, src/commerce/domain.js | Lock Ordered or Partial PO. Validate SKU against remaining units. Default to depot. Record receipt, batch and stock together. Return PO ID and document total. Keep Partial until fully received. |
| pickupCredit | tests/accounts.test.js, src/commerce/orders.js | Require Ready pickup, enabled credit, sufficient capacity, no overdue debt or uncleared cheque, exact current balance and reason. Save operator, business date, original method and due date. Recheck terms at handover. |
| requestReturn | tests/suite.test.js, src/commerce/access.js | Map return action to invoice path ID. Require reason and remaining eligible quantity. Keep stock unchanged until decision. |
| resolveReturn | src/commerce/suite/returnUnits.js, tests/suite.test.js | Map resolve to request ID. Normalize serial case before duplicate checks. Match quantity with serials and explicit loose count for mixed lines. Restore original cost and batch. Quarantine prevents sale pending inspection. Apply financial and points reversals atomically. |
| preparePayroll | tests/hr.test.js, src/commerce/hr/payroll.js | Map confirm true to demo checkbox on. Validate employment, period, pay items, recoveries and attendance. Store calculation snapshot. Separate reviewer and payment steps. Keep unapproved runs unpaid. |

## Shared transaction behavior

1. Resolve session, company, branch, role, current employment and access window. Reject expired sessions with 401 and disallowed actions with 403. Hide foreign object IDs with 404. Recheck on retry.
2. Scope the idempotency key to company, branch, actor and command. Bind it to resource and normalized payload. Replay the original successful result on an identical retry. Return 409 KEY_REUSED on different input. Check replay before version comparison.
3. Lock affected rows in deterministic order and compare the submitted version with the current parent version. Reject conflicts with 409 STALE_VERSION. Reload the record and review changes before submitting a new intent. New orders and runs use availability checks and uniqueness constraints.
4. Reject malformed data with 400 and business violations with 422. Roll back all related writes on failure. Save successful result, audit entry and domain changes in one transaction. Return a request ID on errors. Keep tokens, phone numbers and pay details out of logs.
5. Exercise every operation with an expired session, a disallowed role, another branch, a duplicate submission, a competing update and a simulated failure mid-write. Verify persisted effects and balances after each test.

## Remaining work before enabling live mode

- Confirm identity provider, tenant routing, business timezone, supported currencies, rounding and the final permission matrix. Payroll numbers are demo fixtures.
- Extend pickup checkout to delivery, negotiated deals, quotes, loyalty and trade-ins. Extend receiving to shop placement, tyre metadata and landed cost. Specify review, inspection, refund, payment and reversal endpoints.
- Inventory remaining screens, read queries, exports, storage versions and migration rules. Map browser-wide expectedRevision to resource versions. Add response schemas to the frontend client when a live provider is approved.
- Build Phase 1 database migrations, API runtime and CI, then execute the contract cases against isolated test data.
