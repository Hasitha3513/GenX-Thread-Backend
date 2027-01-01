# Phase 13 · Workspace staging

This operator command reads one authorized browser workspace. It writes only to the two migration 13 staging tables. It leaves orders, stock, authentication, employee pay, bank operations and customer notifications isolated from rehearsal data.

## Rehearse

Use Node 24. Preserve the original UTF-8 JSON bytes and a browser backup privately. Use a disposable profile for rehearsal. Limit access to the export, report and database because they contain business identifiers and personal data. Choose the company from the verified export owner. Replace DEMO and the example paths below.

```sh
npm run build
npm run --silent workspace -- preview /private/workspace.json DEMO > /private/review.json
```

Preview runs locally without PostgreSQL. Use a standard JSON.stringify export up to 32,000,000 bytes. The root is HQ. Immediate branches require distinct branchId values. Every branch needs settings, a safe nonnegative revision and the five lists checked by [the structural preview](preview.py). Duplicate JSON keys, duplicate supported IDs and malformed scope stop the run.

Compare the report with the authorized source and independent branch statements. Check the SHA-256, branch IDs, revision counters, counts, empty lists, issue locations and control totals. A report binds the target company to the export. The operator verifies this association because a browser workspace can lack a trusted company identifier. Preserve the reviewed report as generated.

## Stage

Use a dedicated staging database with DATABASE_URL configured. Provision the active company and exact branch IDs, including HQ, before staging. Use a database role with read access to the migration ledger and branch registry plus read and insert access to staging. Apply migrations with the migration role.

```sh
npm run migrate -- up
npm run --silent workspace -- stage /private/workspace.json DEMO /private/review.json
```

The command rereads the source and checks the reviewed report. It commits all branches together after checking mapped links, saved counts and controls. Concurrent attempts with the same company and byte digest share one batch. A retry returns the stored report with replay set to true. Changed bytes require another review. Each digest creates an independent snapshot with new staging UUIDs.

## Review exceptions

Use company and digest as SQL parameters. Ordinals are zero-based source positions.

```sql
SELECT branch, collection, ordinal, legacy, disposition, issues
FROM genx.workspace_records
WHERE company = $1 AND digest = $2 AND disposition <> 'staged'
ORDER BY branch, collection, ordinal;
```

- Staged rows keep the source payload, target UUID and resolved links inside the company, digest and branch. IDs are scoped to their collection. Points entries without IDs use their array position within the fixed export.
- Conflicts include invalid dates, non-integer money, incompatible units, duplicate serials, missing links and mismatched balances. Conflicts propagate to dependent rows. Quarantined rows cover unsupported collections and operation kinds. Exclusions cover local settings and browser identity data. These dispositions retain locations and reasons. Retrieve original values from the preserved export.
- Review demo identities, synthetic agents, default credit, capital and opening balances manually. Browser permissions grant no server access. Keep tyre media, offline delivery queues and subscription reconciliation separate as described in the [handoff](handoff.md).

## Reconciliation

Amounts use whole LKR. Review stock by lot and location, invoice and purchase open balances, posted manual journals and opening entries, signed point movements, and paid salary gross, net and employer cost. Products without a legacy batch list carry opening quantities. Serial records must agree with the sale, owner, SKU and batch.

The report compares sourceControls from parseable supported fields with totals for staged rows. Invalid numeric inputs contribute zero and flag a conflict. Journal controls cover posted journals and opening entries. Points measure signed movements before expiry. Payroll covers payment records with matching paid slips. Review issue codes even if balances agree.

A successful transaction can contain quarantined or conflicting records. Treat a false reconciled flag as a cutover blocker. Correct the source copy, preserve its predecessor and rerun preview. Recheck digest and revisions after pausing writes for the final export. See [Phase 16](workspace-cutover.md) for opening register activation. Production promotion, live balance verification and provider switching require a separate cutover. Rolling migration 13 down removes all staged batches, mappings and reports.
