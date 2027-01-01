# Phase 15 · Subscription and billing

Migration 14 adds one billing agreement per company. The service uses the Revision 9 rate card `TREAD-DEMO-1` and the same public invoice projection as the frontend. All amounts are integer LKR minor units. This rate card uses zero tax. A posted subscriber invoice is a bill for the SaaS service. Customer invoices and the shop's general ledger retain their existing balances.

## Provision a verified agreement

Run `npm run build`, back up the database and apply `npm run migrate -- up`. An operator with database access must verify the company mapping, agreement start and both active HQ account UUIDs. Billing commands read a single JSON object from private stdin. Use `DATABASE_URL` from the backend environment. Tenant sessions have no provisioning endpoint.

```sh
npm run --silent billing < /private/billing-operation.json
```

Example input after replacing the two account IDs with verified values.

```json
{
  "type": "enable",
  "company": "HMTP",
  "owner": "4a4e6757-fe40-4ab6-9a71-48d445029c81",
  "desk": "6b61ff23-276e-4f6d-9651-0fe09eb08572",
  "mode": "manual"
}
```

- `owner` must be the designated Manager. `desk` must be a separate Accounts account. Enrollment pins both identities. No payer appointment exists initially. The optional `start` is the first contracted month (YYYY-MM). A past start creates historical debt, so check the signed agreement first. Re-enrollment fails.
- `manual` defaults to the current month. All payments remain pending until an operator matches independent evidence.
- `sandbox` defaults to two completed months and a simulated opening receipt. Keep sandbox agreements in a disposable environment. Immediate simulated success and resolution are available only in this mode.
- Existing unenrolled companies retain Phase 14 access. Enrolled companies start with the Reports add-on disabled. A plan change applies across branches and every report view and export still requires its Phase 14 permissions. Existing checkout, stock and payroll actions retain their own policies.

## Member API

Use an active HQ session with normal employment, site, department and schedule checks. The designated Manager needs `ownSubscription`. The nominated Accounts user needs `paySubscription` and a current appointment. Read-only or denied principals lose billing access. The company, role and time come from the backend.

- GET `/api/v1/company/subscription` or `/api/v1/branches/HQ/subscription` returns today, role, mode, book, eligibleSeats, rates, recurringMinor, estimate, entitlements and balances. Use the latest book revision and today for changes. The private book includes the authorized appointment, attempt history and up to 100 member events.
- GET `/api/v1/company/invoices/{id}` returns one public Chapter 43 invoice. Preserve its as-of time, original ordered lines, source keys and balance revisions when printing. The view omits staff details, appointments, references and operator evidence.
- POST `/api/v1/company/subscription/change` requires JSON and an `Idempotency-Key` of 1–100 letters, numbers, underscores or hyphens. Use a new key per decision. Retrying the same command with its original key returns its committed revision after access checks. A changed body, stale revision or changed business day returns 409. Refresh before accepting a new price or balance.

Example owner request (use the day returned by GET).

```json
{
  "day": "2026-12-12",
  "revision": 0,
  "command": { "type": "payer", "enabled": true, "expires": "2027-12-31", "limit": 5000000 }
}
```

| Command | Authorized actor and fields |
| --- | --- |
| `payer` | Owner grants until an exclusive future expiry, or revokes using `enabled: false`. Revoke before replacing a live appointment. |
| `seats` | Payer submits `count` from the quote. The server recounts distinct linked employees at acceptance. |
| `addon` | Payer chooses Reports with `enabled`. The accepted monthly price must fit the appointment limit. |
| `pay` | Payer supplies posted invoice `id`, unique company `ref` and positive minor-unit `amount` within both the limit and available balance. `timeout` defaults to true. False simulates immediate confirmation in sandbox only. |
| `resolve` | Sandbox payer supplies the original `id`, `ref` and Boolean `success`. A terminal result is final. |

## Reconciliation and monthly close

A pending attempt reserves exposure and blocks electronic collection on that invoice. It leaves outstanding debt unchanged. Use a new reference only after a verified failure. Successful partial payments reduce the debt and advance each invoice line's balance revision. The service never sends a charge request or stores card data.

Only a trusted operator can settle a manual attempt. Independently match the provider record, billing company, currency, invoice, attempt reference and exact amount before recording a result. Use a distinct non-secret reconciliation ID as evidence. A customer-provided reference alone is insufficient. Failed and confirmed results are append-only. Payer revocation does not prevent independent reconciliation of a pending payment.

```json
{"type":"settle","company":"HMTP","id":"GX-HMTP-202611","ref":"BANK-REQUEST-1","amount":300000,"success":true,"evidence":"VERIFIED-RECEIPT-42"}
```

At the start of each month run the same operator command with the following input per enrolled company. Authorized subscription access also catches up missed months. The service serializes work on the agreement row and issues each completed period once, with a maximum catch-up of 120 months. The current period remains an estimate. Closed invoice documents are immutable. A rollback of migration 14 drops subscription records, so retain a verified backup.

```json
{"type":"close","company":"HMTP"}
```

Billing days use Asia/Colombo. The contract starts with five desks. A distinct enabled HR-linked internal login in Sales, Inventory, HR or Accounts counts once across active branches. Customer, agent and employee portal accounts are excluded. Roster changes update the quote. A payer must accept the count before it affects invoices. The seat count is a billing quantity. Session frequency has no effect on pricing.

Each seat costs LKR 1,000 per month. Reports costs LKR 1,500 per month. The one-time connection costs LKR 5,000. Same-day changes replace the effective assignment for that day while the history records each acceptance. The monthly calculation sums seat-days and add-on days and rounds half-up once per line. Invoices are due on the seventh of the next month. For five seats with Reports accepted on December 17, the December amount is 572,581 minor units and a full January costs 650,000.
