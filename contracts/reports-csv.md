# Phase 14 · Branch reports and CSV

Use the Phase 13 schema. The active session supplies the company and branch. Both URLs require a bearer token. Replace HQ with the active branch ID.

```http
GET /api/v1/branches/HQ/reports?type=sales&sort=gross&direction=desc&limit=25
GET /api/v1/branches/HQ/reports.csv?type=sales&sort=gross&direction=desc&scope=all&snapshot=<token>
```

Managers receive `reportsRead` and `exportReports`. The existing access policy can deny either. Read-only membership removes export. The branch, active employee, access hours and underlying report actions are checked on every request. The [report definitions](../src/reports.ts) list the exact grants and projected fields for each type. Exports use the active session and carry no reusable download link.

For enrolled companies the [Reports add-on](subscription-billing.md) also needs to be active at view and export time. Companies awaiting enrollment retain the original Phase 14 access rules.

## Review and export

1. Request the JSON report with a required `type`. The grid returns columns, items, ids, count, totals, nextOffset, timezone, snapshot and snapshotAt. Monetary values use whole LKR. Totals include each additive field in the projection across the entire selection.
2. Use `from` and `to` as inclusive ISO business dates, defaulting to the first supported date and the current branch day. Current-state reports (credits, receivables, payables, stock, batches, reorder) reject date windows. Reorder accepts an optional integer threshold from 0 to 999999, default 0.
3. Use `q` for literal case-insensitive search over authorized row fields. Use `status` for an exact status match, `columns` for ordered comma-separated field names, and `sort` plus `direction=asc|desc` for ordering. The tie-breaker is row ID. JSON pagination uses limit 1–100 (default 25) and offset (default 0).
4. To review a subset, request `scope=selected` and repeat `id` for up to 100 distinct returned IDs. With zero IDs, use `scope=all`. An inaccessible or filtered-out ID rejects the entire selection. Scope is inferred from the IDs when omitted. For a statement, the running balance stays in original posting order when filtering or sorting. Use the default ordering to read it chronologically.
5. For subsequent pages or a reviewed CSV, repeat the query with its snapshot token. Keep filters, selection, sort and columns identical. Remove pagination on CSV. Omit the token for a fresh download of current data. A token references the original review time in the actor's audit log. The service reruns the query and checks its digest before returning data. Reload the view on HTTP 409.

CSV uses UTF-8 with a byte order mark, CRLF records, quoted text, escaped double quotes and a protective apostrophe for spreadsheet formula prefixes. Each row includes the snapshot time and a row marker. The final total row sums the same fields as JSON. Signed numbers remain numeric. Unit costs and running balances are non-additive.

Narrow the query on HTTP 422. The filtered dataset is limited to 10,000 rows before selection and the CSV to 16 MB. Statement queries retain the existing 500-activity limit. Unknown or repeated scalar filters return 400. A denied selection or missing permission returns 403.

## Definitions

| Type | What the rows measure |
| --- | --- |
| `credits` | Outstanding credit by estimate, party, due date and overdue status. |
| `settlements` | Payment state changes. Each transition records its face amount. Filter to cleared events for cleared amounts. |
| `statement` | Single customer statement. Required party UUID, opening balance and up to 500 activities using the existing statement policy. Balances follow original posting order. |
| `petty` | Expense approval requests by submission date and decision. An approval is separate from a posted cash payment. |
| `income` | Income and expenses by nominal account, using the accounts recognized by the trial balance. |
| `agents` | Agent payouts by settlement date with commission and incentive at payment. |
| `sales` | Issued invoice gross including delivery and tax. Returns appear separately. |
| `tyres` | Invoiced units and margin by SKU. Discounted line revenue uses the original invoice. Cost uses the lots issued. |
| `customers` | Customer purchase counts, units and gross invoice amounts. Anonymous orders share a walk-in row. |
| `cash` | Cash inflow, outflow and net by posting source. |
| `expenses` | Operating expense postings with credits subtracted. |
| `receivables` | Open invoices after return credits and cleared receipts. Pending instruments are shown separately. |
| `payables` | Unpaid received purchases with cleared and pending payments. |
| `stock` | Stock quantity and value by SKU at lot cost. Available units exclude holds and active reservations. |
| `batches` | Stock quantity, hold status, unit cost and value by lot. |
| `reorder` | Non-reference products at or below the requested availability threshold. Includes zero-stock products. |
| `purchases` | Purchase orders by branch creation date, excluding cancelled orders. |
| `quotes` | Quotes by issue date, with current conversion, review and expiry status. |
| `returns` | Returns by request date with current status, quantities, credits and refunds. |
| `movements` | Signed unit changes by lot, location, reason and branch-local posting date. |
| `ledger` | Double-entry postings. Total amount counts each posting once. |
| `trial` | Period debit and credit by account. Sum of net is zero for a balanced period. |
| `cheques` | Cheques by instrument date with their latest clearance status. |
| `rewards` | Signed loyalty point movements. |
| `taxes` | Posted input tax amounts per purchase charge. |

## Audit and reconciliation

The access audit records the company, branch, actor, report, filters, selected count, ordered columns, snapshot time and result count. Search text and selected IDs are represented by digests. Authorized views and exports commit their audit record before the HTTP body is sent.

For a reconciliation check, compare trial debit and credit with the accounting trial for the same period. Compare profit with the ledger net income and inventory value with the sum of its batch values. Compare outstanding invoices with cleared customer balances. Current-state reports include the effects of the latest transactions even when the original document predates the reporting period.
