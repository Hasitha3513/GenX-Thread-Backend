# Phase 16 · Workspace cutover and reconciliation

Migration 15 publishes a company's reviewed Phase 13 data as an immutable opening register. The switch controls the PostgreSQL view `genx.current_workspace`. It preserves legacy IDs, branch-scoped UUID mappings, reviewed payloads, resolved links and monetary controls. It makes no new sales, inventory movements, payroll runs, rewards, ledger postings or payment requests. The transactional APIs continue to use their native tables. Browser routing and any further mapping into live transactional tables are separate deployment decisions.

## Rehearsal and approval

1. Run `npm run build` and apply migration 15 with the migration role. Rehearse against a fresh isolated database first. Back up both systems and check restoration. Use a restricted operator connection. The operator needs read access to staging, locks on the company and import, and write access to release, opening and history tables. Restrict raw payload access to authorized migration staff.
2. Freeze workspace changes across all branches. Reconcile offline deliveries, receipts and external payment evidence. Preserve the exact final browser export and its branch revisions. Keep private files outside the checkout.
3. Follow [Phase 13](workspace-staging.md) for preview and review. Compare the digest and all active branches with the authorized final export. Independently check stock by lot and location, open receivables and payables, journal sides, point movements and salary totals against source statements. Check identity exclusions and positional IDs by collection and ordinal. Keep the signed decision with the export.
4. Use the unmodified approval JSON for all subsequent operations. The following examples use the existing workspace command. Replace DEMO and paths. Configure DATABASE_URL explicitly for the intended environment.

```sh
npm run --silent workspace -- preview /private/final.json DEMO > /private/review.json
# Pause for independent review before proceeding.
npm run --silent workspace -- stage /private/final.json DEMO /private/review.json
npm run --silent workspace -- activate /private/final.json DEMO /private/review.json
npm run --silent workspace -- verify /private/final.json DEMO /private/review.json
```

Activation re-parses the original bytes, checks the reviewed report, requires exact active branch coverage and rejects conflicts, quarantined content, empty branches, unbalanced journals, newer staged revisions and changed staged records. Fresh preview IDs are translated through the staged mapping before checking links. Identity and local-only exclusions stay in staging metadata.

A company lock serializes commands. All branches activate together. The command compares published rows against staging and independently sums stored control values by branch before commit. A failed check rolls back the transaction. A repeat of the active digest verifies the existing release. A different digest cannot replace an enabled release.

## Read and verify

Run `verify` after commit to recheck source, staging, mappings, target rows, counts and controls. Treat drift as a stop condition. Each branch manager can use authenticated GET `/api/v1/workspace/reconciliation` without filters. Audit, finance, stock, payroll, credit and purchasing read grants must all be present. The endpoint resolves the company and branch from the session, audits the access and returns the opening count, revision, digest, expected and actual control totals and reconciliation flag. Inactive releases return an inactive flag. Raw documents stay operator-private.

For read-only integrations use an explicit company and authorized branch with every query:

```sql
SELECT collection, legacy, id, links
FROM genx.current_workspace
WHERE company = $1 AND branch = $2
ORDER BY collection, legacy;
```

These are frozen opening controls. Verify native ERP balances separately before allowing live writes. Record the release digest and sign-off. Keep browser backup and queued changes until the final comparison is approved.

## Rollback

Pause consumers and preserve any new live writes before switching providers. Use the original bytes and approval for the current digest:

```sh
npm run --silent workspace -- rollback /private/final.json DEMO /private/review.json
```

Rollback removes the release from the active view in one transaction. It retains the opening rows and operator history. Repeating rollback for the same release is safe. Retired digests cannot be republished. Stage and review a corrected, newer export before the next activation. A stale rollback cannot disable its replacement. Check `genx.cutover_history` for the database operator, timestamps and actions. Migration downgrade deletes the register and history and requires a verified backup.
