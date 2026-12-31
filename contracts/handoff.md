# Phase 0 · Read operations, exports and migration

The proposed routes below extend the six commands in openapi.yaml. inventory.json maps each ERP navigation ID to its proposed branch GET, groups storage references by source and records file handling sites. Run Python 3 with the frontend directory as the first argument to inventory.py to detect source changes. Use --write only after reviewing drift. Static markers include helper declarations. Generated catalogue URLs share the same page templates.

## Read requests

Use GET relative to /api/v1. The server resolves company from identity and checks active branch access, page permission, record ownership and field visibility on every request. Filter before counting, aggregating or paginating. Scope cache entries by session, company, branch, resource and normalized filters. Invalidate affected entries after commits and clear private data on account or branch change.

| Entry | Proposed reads | Caller and contents |
| --- | --- | --- |
| /, catalogue, model and vehicle URLs | public/catalogue, public/products/{slug}, public/vehicles/{slug}, public/seasons | Public published content, fitments, imagery and seasonal calendar for static generation. Keep hash navigation, motion and local OCR in the browser. |
| /login/ and redirects | me, me/branches | Current identity, branch choices, allowed actions and landing page. Recheck expiry on protected navigation. |
| /store/ and saved | storefront/products, storefront/products/{id}, me/wishes | Filter by fitment, size, category, language, availability and search. Return public prices and availability. Guest saves stay local. |
| Cart and checkout | me/cart, me/checkout-preview, me/quotes/{id}, me/bulk/{id}, me/deals/{id} | Check ownership and expiry for each source. Preview returns line prices, discounts, points, freight, tax, total and review conditions. Reprice at submission. |
| /account/ | me/orders, me/orders/{id}, me/statements, me/rewards, me/requests, me/returns | Customer-owned orders, tracking, invoices, payments, quotes, balances and returns. Never expose internal cost or staff notes. |
| Agent delivery | me/stops, me/stops/{id} | Assigned stops and permitted collection fields. Keep full sales documents restricted. |
| Employee self-service | me/employment, me/leave, me/payslips/{id} | Linked employee's own records only. |
| /erp/ and hash navigation | See inventory.json for 55 GET paths | Resolve visible panels with current grants. Include only authorized fields and actions. For nested detail use the resource paths below. |
| Settings access and seasons | branches/{branch}/settings/access, branches/{branch}/settings/seasons | Policy editor and calendar. Preserve nested hash links. |
| Subscription | company/subscription, company/invoices/{id} | Company billing permissions and plan entitlement. Check the Revision 9 invoice fixture independently. |

For command prerequisites prepend branches/{branch}/ to orders/{id}, purchases/{id}, invoices/{id}/return-options, returns/{id}, payroll/eligibility and payroll/runs/{id}. Include current version on editable records. Return outstanding quantities for receipts, cleared funds and available terms for pickup, eligible serials and loose quantities for returns and employee eligibility for the selected month. Read access to payroll calculations requires payroll privileges.

Collection requests accept cursor, limit (default 25, maximum 100), q, status, from, to and sort where supported. Use ISO business dates with inclusive boundaries and a stable ID tie-breaker. Bind opaque cursors to scope and filters. Reject unknown filters and sort columns with 400. Return items, nextCursor (null at end) and asOf. A missing record returns 404. Return 200 with an empty items array for an empty list. Render a retryable failure for an unavailable service. Keep private reads out of shared caches.

## Files and reports

- CSV tables use the same authorized filters, columns, selection and sort as their source view. Include a stable snapshot time. Distinguish selected IDs from all matching rows. Reject unauthorized IDs and recheck access at download. Escape quotes, delimiters, newlines and spreadsheet formula prefixes for text. Reconcile exported totals against the filtered ledger.
- Inventory, batches, movements, sales, cheques, rewards, credits, accounting, tax, petty cash, agent earnings, finance and statements use the grid or direct CSV exporters. See inventory.json for source locations. Keep bank statement upload separate. Validate headers, account, duplicate rows and amounts in a preview before confirming a match.
- Use the existing browser print templates with server document snapshots for invoices, statements, payslips and subscription bills. Keep original tax rates and line order. Repeat the one-page and 48-line print checks.
- Offline handover JSON, workspace backups and damaged-list downloads are local recovery files. Restrict server exports by scope, log the requester and filters, and expire any generated download links.

## Browser data disposition

| Source | Handling |
| --- | --- |
| hmtp:commerce:1 | Root HQ plus immediate branches. Treat the suffix as the key format and revision as a concurrency counter. Stage a copy before applying src/commerce/schema.js upgrades. Review synthetic agents, opening balances, default credit and capital before import. |
| hmtp:basket:{id}hmtp:cart with optional :{branch} | The cart literal is part of the basket key. Resolve guest ownership and branch, reprice then merge once with explicit confirmation. |
| hmtp:cleanup:{basket-key} | Compare the pending result with the target basket and order acknowledgement before clearing a pending cleanup. |
| hmtp:wishes:{user-or-guest}, hmtp:read:{user} | Offer an owner-scoped merge after account matching. Discard references to inaccessible records from the proposed import. |
| hmtp:handover:{branch}:{operator} | Validate the complete queue using src/services/storage/outbox.ts. Require distinct requestId, assigned operator, branch, version and delivery state. Reconcile COD once. Preserve malformed data for separate recovery. |
| genx:tread:HMTP:G1:subscription:1 | Reconcile separately using revision, invoice IDs, payments and balances. Verify company mapping and provider evidence before activation. |
| hmtp:tyre-media | IndexedDB v1. Verify linked record ownership, file type, size and content digest. Stage media separately and report orphan references. |
| hmtp:session, hmtp:staff-scope, hmtp:branch | Require fresh sign-in and server-authorized branch selection. Exclude demo identities and permission claims from import. |
| hmtp:lang, hmtp:lite, hmtp:season-paused, hmtp:measure, hmtp:count:* | Browser preferences and optional counters stay device-local. genx:subscription-change is a browser event. |

## Cutover rehearsal

1. Use an authorized export from a disposable profile first. Preserve original bytes privately. Run `python3 preview.py workspace.json` on the exported workspace only. The read-only check reports a digest, branch revisions, counts and fields needing review. Duplicate IDs within a collection, nested branches, malformed lists and invalid revisions block the preview.
2. For Phase 13 implement a staging importer. Map company, branch, collection and legacy ID to each new ID. Verify foreign keys, dates, money units, serial ownership, opening stock and document links. Quarantine unknown collections until reviewed. Record every exclusion and conflict. Reconcile branch stock by lot, outstanding receivables, payables, journal totals, points and payroll totals with the source.
3. Pause writes for the final export. Recheck digest and revisions. Import once per company and source digest in a transaction. Suppress notifications and external payment effects during import. Compare post-import balances and counts before enabling live reads.
4. Preserve the previous build and original browser backup. If validation fails, roll back staging and retain the source. After live writes start, capture and reconcile those writes before switching providers. Resolve pending offline receipts individually.

Run `python3 -B -m unittest test_preview` in contracts for synthetic checks. The preview covers workspace structure and duplicate IDs. Financial reconciliation, full legacy field transformations and live database writes belong to the importer.
