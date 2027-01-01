import { isDeepStrictEqual } from 'node:util'
import type { Pool, PoolClient } from 'pg'
import { previewWorkspace } from './workspace.ts'

export const cutoverMigration = {
  version: 15,
  up: `
 CREATE TABLE genx.workspace_releases(
 company text PRIMARY KEY,digest text NOT NULL,enabled boolean NOT NULL,
 FOREIGN KEY(company,digest) REFERENCES genx.workspace_imports);
 CREATE TABLE genx.workspace_openings(
 company text NOT NULL,digest text NOT NULL,branch text NOT NULL,collection text NOT NULL,legacy text NOT NULL,
 id uuid PRIMARY KEY,payload jsonb NOT NULL,links jsonb NOT NULL,controls jsonb NOT NULL,
 UNIQUE(company,digest,branch,collection,legacy),
 FOREIGN KEY(company,digest,branch,collection,legacy) REFERENCES genx.workspace_records(company,digest,branch,collection,legacy));
 CREATE TABLE genx.cutover_history(
 company text NOT NULL,digest text NOT NULL,action text NOT NULL CHECK(action IN ('activate','rollback')),
 operator_name text NOT NULL DEFAULT session_user, recorded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company,digest,action),
 FOREIGN KEY(company,digest) REFERENCES genx.workspace_imports);
 CREATE VIEW genx.current_workspace AS SELECT o.* FROM genx.workspace_openings o
 JOIN genx.workspace_releases r USING(company,digest) WHERE r.enabled;
 CREATE TRIGGER protect_openings BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.workspace_openings
 FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_cutovers BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.cutover_history
 FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();`,
  down: 'DROP VIEW genx.current_workspace; DROP TABLE genx.cutover_history,genx.workspace_openings,genx.workspace_releases;',
}

// Return counters only. Raw opening payroll, contacts and nested documents stay operator-private.
export async function branchReconciliation(db: PoolClient, scope: [string, string]) {
  const { rows } = await db.query(
    `WITH active AS (
 SELECT r.digest,i.report FROM genx.workspace_releases r JOIN genx.workspace_imports i USING(company,digest)
 WHERE r.company=$1 AND r.enabled
 ), opening AS (SELECT controls FROM genx.current_workspace WHERE company=$1 AND branch=$2),
 totals AS (SELECT k,sum(v::numeric) AS n FROM opening CROSS JOIN LATERAL jsonb_each_text(controls) e(k,v) GROUP BY k)
 SELECT digest,expected->>'revision' AS revision,expected->'staged' AS expected,
 (SELECT count(*)::int FROM opening) AS actual,expected->'totals' AS source,
 (SELECT jsonb_object_agg(k,n) FROM totals) AS imported
 FROM active CROSS JOIN LATERAL jsonb_array_elements(report->'branches') expected
 WHERE expected->>'branch'=$2`,
    scope,
  )
  if (!rows.length) return { active: false }
  const row = rows[0]
  const balances = { ...Object.fromEntries(Object.keys(row.source).map((k) => [k, 0])), ...row.imported }
  return {
    active: true,
    branch: scope[1],
    digest: row.digest,
    revision: Number(row.revision),
    count: row.actual,
    source: row.source,
    balances,
    reconciled: row.expected === row.actual && isDeepStrictEqual(row.source, balances),
  }
}

function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw Error(code)
}

type Preview = ReturnType<typeof previewWorkspace>
type Entry = Preview['records'][number]
const location = (row: Entry) => JSON.stringify([row.branch, row.collection, row.ordinal])

// Preview generates fresh UUIDs. Translate its graph into the IDs reserved by staging.
function reconcile(records: Entry[], stored: Entry[]) {
  const byLocation = new Map(stored.map((row) => [location(row), row]))
  check(records.length === byLocation.size, 'COUNT_MISMATCH')
  const mapping = new Map<string, string>()
  for (const row of records) {
    const actual = byLocation.get(location(row))
    check(
      actual &&
        actual.legacy === row.legacy &&
        actual.disposition === row.disposition &&
        isDeepStrictEqual(actual.issues, row.issues) &&
        isDeepStrictEqual(actual.controls, row.controls) &&
        isDeepStrictEqual(actual.payload, row.payload),
      'STAGED_DATA_CHANGED',
    )
    if (row.target) {
      check(actual.target, 'MISSING_TARGET')
      mapping.set(row.target, actual.target)
    }
  }
  for (const row of records) {
    const expected = Object.fromEntries(
      Object.entries(row.links).map(([field, id]) => [field, mapping.get(id)]),
    )
    check(isDeepStrictEqual(expected, byLocation.get(location(row))!.links), 'LINK_CHANGED')
  }
}

export async function cutover(
  pool: Pool,
  company: string,
  raw: Buffer,
  approval: unknown,
  action: 'activate' | 'verify' | 'rollback',
) {
  const { records, report } = previewWorkspace(raw)
  check(isDeepStrictEqual(approval, { company, report }), 'REVIEW_CHANGED')
  check(
    report.branches.every(
      (b) =>
        b.reconciled &&
        b.staged > 0 &&
        isDeepStrictEqual(b.sourceControls, b.totals) &&
        b.totals.debit === b.totals.credit,
    ),
    'UNRECONCILED',
  )
  const db = await pool.connect()
  const key = [company, report.sha256]
  try {
    await db.query('BEGIN')
    await db.query("SET LOCAL statement_timeout='30s'")
    const companyRow = await db.query('SELECT code FROM genx.companies WHERE code=$1 AND active FOR UPDATE', [
      company,
    ])
    check(companyRow.rowCount, 'COMPANY_UNAVAILABLE')
    const release = (
      await db.query('SELECT digest,enabled FROM genx.workspace_releases WHERE company=$1 FOR UPDATE', [
        company,
      ])
    ).rows[0]
    const summary = {
      company,
      digest: report.sha256,
      branches: report.branches.map((b) => ({
        branch: b.branch,
        revision: b.revision,
        count: b.staged,
        totals: b.totals,
      })),
    }
    if (action === 'rollback') {
      check(release?.digest === key[1], 'WRONG_RELEASE')
      if (release.enabled) {
        await db.query('UPDATE genx.workspace_releases SET enabled=false WHERE company=$1 AND digest=$2', key)
        await db.query(
          "INSERT INTO genx.cutover_history(company,digest,action) VALUES($1,$2,'rollback')",
          key,
        )
      }
      await db.query('COMMIT')
      return { ...summary, enabled: false, replay: !release.enabled }
    }
    const replay = release?.enabled === true
    check(!replay || release.digest === key[1], 'RELEASE_LOCKED')
    if (!replay) {
      const retired = await db.query(
        "SELECT 1 FROM genx.cutover_history WHERE company=$1 AND digest=$2 AND action='rollback'",
        key,
      )
      check(!retired.rowCount, 'RELEASE_LOCKED')
    }
    check(replay || action === 'activate', 'NOT_ACTIVATED')
    const active = await db.query(
      'SELECT id FROM genx.branches WHERE company=$1 AND active ORDER BY id FOR SHARE',
      [company],
    )
    check(
      isDeepStrictEqual(active.rows.map((r) => r.id).sort(), report.branches.map((b) => b.branch).sort()),
      'BRANCH_MISMATCH',
    )
    // An older signed-off export must not displace a newer staged branch revision.
    if (!replay) {
      const stale = await db.query(
        `SELECT 1 FROM genx.workspace_imports i
 CROSS JOIN LATERAL jsonb_array_elements(i.report->'branches') old
 JOIN jsonb_array_elements($2::jsonb) chosen ON chosen->>'branch'=old->>'branch'
 WHERE i.company=$1 AND (old->>'revision')::bigint>(chosen->>'revision')::bigint LIMIT 1`,
        [company, JSON.stringify(report.branches)],
      )
      check(!stale.rowCount, 'NEWER_REVISION_STAGED')
    }
    const prior = await db.query(
      'SELECT report FROM genx.workspace_imports WHERE company=$1 AND digest=$2 FOR UPDATE',
      key,
    )
    check(isDeepStrictEqual(prior.rows[0]?.report, report), 'STAGE_REQUIRED')
    // Pin this import and its records without blocking other tenants' staging writes.
    const source = await db.query<Entry>(
      'SELECT * FROM genx.workspace_records WHERE company=$1 AND digest=$2 FOR SHARE',
      key,
    )
    reconcile(records, source.rows)
    if (!replay) {
      await db.query(
        `INSERT INTO genx.workspace_openings(company,digest,branch,collection,legacy,id,payload,links,controls)
 SELECT company,digest,branch,collection,legacy,target,payload,links,controls FROM genx.workspace_records
 WHERE company=$1 AND digest=$2 AND disposition='staged'`,
        key,
      )
      await db.query(
        `INSERT INTO genx.workspace_releases(company,digest,enabled) VALUES($1,$2,true)
         ON CONFLICT(company) DO UPDATE SET digest=excluded.digest,enabled=true WHERE NOT genx.workspace_releases.enabled`,
        key,
      )
      await db.query("INSERT INTO genx.cutover_history(company,digest,action) VALUES($1,$2,'activate')", key)
    }
    const drift = await db.query(
      `SELECT 1 FROM
 (SELECT branch,collection,legacy,target AS id,payload,links,controls FROM genx.workspace_records
 WHERE company=$1 AND digest=$2 AND disposition='staged') s
 FULL JOIN (SELECT * FROM genx.current_workspace WHERE company=$1 AND digest=$2) d USING(id)
 WHERE (s.branch,s.collection,s.legacy,s.payload,s.links,s.controls) IS DISTINCT FROM
 (d.branch,d.collection,d.legacy,d.payload,d.links,d.controls) LIMIT 1`,
      key,
    )
    check(!drift.rowCount, 'POST_IMPORT_MISMATCH')
    for (const branch of report.branches) {
      const result = await branchReconciliation(db, [company, branch.branch])
      check(result.reconciled, 'OPENING_BALANCE_MISMATCH')
    }
    await db.query('COMMIT')
    return { ...summary, enabled: true, replay }
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
