# Inventory and purchasing API

Use the bearer token from login. All operations below use the prefix `/api/v1/branches/{branch}/`. The path must match the session's current branch. A transfer to a different branch is acknowledged from a session at the destination. Monetary fields are whole LKR. Rates are basis points, so 1750 means 17.50%. All writes require application/json and an Idempotency-Key of 1–100 letters, numbers, underscores or hyphens. Keep the same key and input for retries of one operation. Use a fresh key for the next operation, including submission after approval.

Successful requests store a result for the operator, company and branch. Repeating a key with different validated input returns 409. A failure rolls back the command, audit event, movement history and affected units together. When a version is stale, reload the document and review its remaining quantity before submitting a new request.

## Purchase example

First POST suppliers with name and phone. For an edit include id, current version and all contact fields to keep. The optional fields are email, address and active. A disabled supplier cannot receive new orders. Create a draft with POST purchases using an existing supplier and catalogue SKU.

```json
{
  "supplier": "5e7a9180-1d4d-4522-ab41-8ded5ed637f6",
  "lines": [
    {"sku":"T1","qty":5,"price":1000,"taxBps":1750},
    {"sku":"T2","qty":2,"price":2000}
  ]
}
```

The server derives a total of LKR 9,875 including LKR 875 input tax. Use the returned id for the following POST paths.

| Path | Body and effect |
| --- | --- |
| purchases/{id}/order | version. Over-limit Inventory orders return Pending with an approval UUID. Review with the separate Manager account via /api/v1/approvals/review. Submit again after approval. |
| purchases/{id}/cancel | version. Cancel a Draft or Ordered document before receiving goods. |
| purchases/{id}/receipts | version and receipt keyed by SKU. Accept only outstanding quantities. Returns receiptId, lots, net, inputTax, extras and the new PO version. |
| purchases/{id}/close | version and note. A manager may close a short partial order after resolving bill variances on untaxed lines. The original ordered quantities and total remain on the PO. |
| purchases/{id}/bills | bill, sku, qty and price. Match up to the quantity received at the PO rate, recording unmatched quantities as variance. |
| purchases/{id}/recheck | bill and sku. Recheck outstanding units after later receipts. |
| purchases/{id}/correct | bill, sku, qty, price and note. Require the PO rate and sufficient unmatched receipts. The audit event includes the previous bill values. |

For the ordered document above a first goods receipt can use the following body.

```json
{
  "version": 2,
  "receipt": {"T1":3,"T2":2},
  "place": "depot",
  "weights": {"T1":3,"T2":2},
  "extras": 50001,
  "batches": {"T1":{"code":"A","bin":"R1","dot":"1224","serials":["A1","A2","A3"]},"T2":{"code":"B"}}
}
```

The partial receipt adds five units with LKR 7,000 net, LKR 525 input tax and LKR 57,001 landed cost. The optional weights must cover every selected line. The default basis is merchandise value. Round cumulative allocations to whole LKR. Any unit-cost remainder creates a companion lot with the next rupee cost. Supply all serials for a serialized line. DOT is WWYY and the week must exist and have started by the branch business date.

Use version 3 and receipt {"T1":2} for the second delivery. Input tax for this delivery is LKR 350. Together both deliveries preserve the original tax total. Each receipt carries its own landed charges. Freight on a supplier bid is used for comparison. Record the actual landed charges once when receiving.

## Sourcing and warehouse POST paths

| Path | Body and result |
| --- | --- |
| bids | supplier, sku, qty, minimum, price, freight, terms in days, arrival and expiry as ISO dates. Compare landed totals for equal quantities. |
| award | id and reason when bypassing a lower valid bid. Creates a draft PO once. |
| opening | sku, qty, place, cost and reason. Optionally include code, bin, dot and serials. |
| lot | lot, version, reason and held or bin. A held lot is excluded from allocations. |
| pick | lot, bin, place and optional serial. Verifies an available unit at that bin. |
| move | sku, qty, place, reason and optional lot or serials. Moves between depot and shop. |
| remove | Same fields as move. Records a physical reduction and retains unit history. |
| reserve | Same fields as move plus minutes (1–1440). The returned id identifies the hold. Expired units become free at query time. |
| release | reservation UUID from reserve. |
| counts | lot, version, place, counted and reason. A variance enters Pending. |
| reconcile | id, approve and note. A different manager must check the unchanged lot before posting a count variance. Recount stale lots. Use explicit serial adjustments for tagged units. |
| transfers | lot, version, destination, qty and optional serials. Dispatch eligible depot units into transit after checking destination SKU specifications. |
| transfers/{id}/accept | version, qty and a note for partial acceptance. Unreceived units stay in transit. The destination inherits original cost and DOT. |

Each branch has independent shop and depot positions. Unspecified picks allocate the earliest posted eligible lot first. Explicit scans narrow the eligible units. Active reservations and quality holds exclude units from free stock. In-transit units enter destination on-hand only when that branch accepts them. Supplier matching tracks quantities and differences for subsequent accounting. Payment, journal posting and customer checkout belong to later phases.

## Reading the records

Use GET with the same branch prefix and one of suppliers, bids, purchases, receipts, bills, lots, balances, units, movements, counts or transfers. Lists accept limit (1–100) and offset. Use nextOffset until null. Read balances for on_hand and free by SKU. Lots include depot and shop counts, cost, bin, held status, reserved quantity, receipt, origin and version. Purchases include the associated approval and review_status, when present.

Managers oversee physical adjustments, holds and transfers. Inventory handles purchase documents, goods receipts, picks, moves, reservations and counts. Accounts handles bill matching. Sales has availability access. All operations also apply branch restrictions, work schedules, read-only settings and denied actions. A zero purchase threshold disables the automatic limit trigger. An existing review still requires independent approval.
