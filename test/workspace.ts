import { openings } from '../src/openings.ts'
import { once } from 'node:events'
import { createApp } from '../src/http.ts'
import { createHash, randomBytes } from 'node:crypto'
import { cutover, branchReconciliation } from '../src/cutover.ts'
import { test } from 'node:test'
import type { Pool } from 'pg'
import assert from 'node:assert/strict'
import { previewWorkspace, stageWorkspace } from '../src/workspace.ts'

const branch = () => ({
  revision: 2,
  settings: {},
  customers: [{ id: 'C' }],
  suppliers: [{ id: 'S' }],
  products: [{ id: 'P', shop: 2, depot: 1, cost: 35 }],
  batches: [{ id: 'B', sku: 'P', date: '2026-02-01', shop: 2, depot: 1, cost: 35 }],
  docs: [
    {
      id: 'D',
      type: 'Sale',
      date: '2026-02-02',
      party: 'C',
      status: 'Completed',
      total: 120,
      paid: 80,
      lines: [
        { id: 'P', qty: 1, serials: ['AB12'], parts: [{ batch: 'B', place: 'shop', qty: 1, cost: 35 }] },
      ],
    },
    {
      id: 'PO',
      type: 'Purchase',
      date: '2026-02-01',
      party: 'S',
      status: 'Received',
      total: 300,
      paid: 80,
      lines: [{ id: 'P', qty: 4 }],
    },
  ],
  cash: [],
  history: [],
  points: [{ party: 'C', ref: 'D', date: '2026-02-02', points: 3 }],
  journals: [{ id: 'J', debit: 'Bank', credit: 'Capital', amount: 70, status: 'Posted', date: '2026-02-01' }],
  ops: [
    {
      id: 'U',
      kind: 'unit',
      serial: 'AB12',
      sku: 'P',
      batch: 'B',
      status: 'Issued',
      invoice: 'D',
      party: 'C',
    },
    { kind: 'employee', id: 'E' },
    { kind: 'slip', id: 'S', period: '2026-02', employee: 'E', net: 90, status: 'Paid' },
    {
      kind: 'payroll',
      id: 'PAY',
      slip: 'S',
      period: '2026-02',
      employee: 'E',
      date: '2026-02-28',
      net: 90,
      gross: 100,
      cost: 115,
      staffEPF: 8,
      employerEPF: 12,
      employerETF: 3,
      apit: 2,
      deduction: 0,
      recovery: 0,
    },
  ],
})
const bytes = (data: unknown) => Buffer.from(JSON.stringify(data))
export function workspaceChecks() {
  test('Legacy salary arithmetic, invoice ownership and overpayments fail closed', () => {
    const data = branch()
    data.ops[3]!.cost = 120
    data.docs[0]!.party = 'someoneElse'
    data.docs[1]!.paid = 301
    const report = previewWorkspace(bytes(data)).report.branches[0]!
    assert.equal(report.totals.gross, 0)
    assert.equal(report.totals.net, 0)
    assert.equal(report.totals.receivables, 0)
    assert.equal(report.totals.payables, 0)
    assert.ok(report.issues.some((r) => r.issues.includes('SALARY_RECONCILIATION')))
  })
  test('Workspace preview detects duplicate keys and rejects malformed scope', () => {
    const raw = JSON.stringify(branch())
    assert.throws(() => previewWorkspace(Buffer.from('{"revision":1,' + raw.slice(1))))
    assert.throws(() => previewWorkspace(bytes({ ...branch(), branches: [branch()] })))
    assert.throws(() => previewWorkspace(bytes({ ...branch(), products: [{ id: 'P' }, { id: 'P' }] })))
    assert.throws(() => previewWorkspace(bytes({ ...branch(), revision: -1 })))
  })
  test('Credentials in nested customer fields stay out of staging', () => {
    const input = { ...branch(), customers: [{ id: 'C', profile: { token: 'secret' } }] }
    const { records, report } = previewWorkspace(bytes(input))
    assert.equal(report.branches[0]!.reconciled, false)
    assert.ok(!JSON.stringify(records).includes('secret'))
  })
  test('Workspace conflicts block dependent links and isolate unreviewed lists', () => {
    const data = branch()
    data.batches[0]!.shop = 10
    data.docs[1]!.date = '2026-02-30'
    data.ops[0]!.party = 'other'
    data.journals[0]!.amount = 4.25
    const { records, report } = previewWorkspace(bytes({ ...data, extra: [{ id: 'X', password: 'secret' }] }))
    const b = report.branches[0]!
    assert.equal(b.sourceControls.receivables, 40)
    assert.equal(b.reconciled, false)
    assert.equal(b.totals.receivables, 0)
    assert.equal(b.totals.payables, 0)
    assert.equal(b.totals.debit, 0)
    assert.equal(b.totals.points, 0)
    assert.ok(b.issues.some((i) => i.disposition === 'quarantined'))
    assert.ok(b.issues.some((i) => i.issues.includes('LOT_MISMATCH')))
    assert.ok(b.issues.some((i) => i.issues.includes('SERIAL_OWNER')))
    assert.ok(b.issues.some((i) => i.issues.includes('BLOCKED_REFERENCE')))
    assert.ok(!JSON.stringify(records).includes('secret'))
  })
}
export async function exerciseWorkspace(pool: Pool) {
  const company = 'STAGE'
  await pool.query("INSERT INTO genx.companies(code,name) VALUES ('STAGE','Test staging')")
  await pool.query(
    "INSERT INTO genx.branches(company,id,name) VALUES ('STAGE','HQ','Home'),('STAGE','B1','Depot')",
  )
  const raw = bytes({ ...branch(), branches: [{ ...branch(), branchId: 'B1' }] })
  const { report } = previewWorkspace(raw)
  const review = { company, report }
  const home = report.branches[0]!
  assert.equal(home.staged, 12)
  assert.equal(home.reconciled, true)
  assert.deepEqual(home.totals, {
    receivables: 40,
    payables: 220,
    debit: 70,
    credit: 70,
    points: 3,
    gross: 100,
    net: 90,
    cost: 115,
    'lot:B:shop': 2,
    'lot:B:depot': 1,
    'lot:B:value': 105,
  })
  await assert.rejects(stageWorkspace(pool, company, Buffer.concat([raw, Buffer.from(' ')]), review))
  await assert.rejects(stageWorkspace(pool, 'OTHER', raw, review))
  const abort = bytes({ ...branch(), customers: [{ id: 'broken', name: String.fromCharCode(0) }] })
  await assert.rejects(
    stageWorkspace(pool, company, abort, { company, report: previewWorkspace(abort).report }),
  )
  assert.equal(
    (await pool.query('SELECT count(*)::int AS n FROM genx.workspace_imports WHERE company=$1', [company]))
      .rows[0].n,
    0,
  )
  const edited = structuredClone(review)
  edited.report.branches[0]!.revision = 27
  await assert.rejects(stageWorkspace(pool, company, raw, edited), /REVIEW_CHANGED/)
  const results = await Promise.all([1, 2].map(() => stageWorkspace(pool, company, raw, review)))
  assert.equal(results.filter((r) => r.replay).length, 1)
  const { rows } = await pool.query(
    'SELECT branch,collection,legacy,target,links FROM genx.workspace_records WHERE company=$1 AND target IS NOT NULL',
    [company],
  )
  assert.equal(rows.length, 24)
  assert.equal(new Set(rows.map((r) => r.target)).size, 24)
  for (const branch of ['HQ', 'B1']) {
    const find = (c: string, k: string) =>
      rows.find((r) => r.branch === branch && r.collection === c && r.legacy === k)
    assert.equal(find('docs', 'D').links['lines.0'], find('products', 'P').target)
    assert.equal(find('docs', 'D').links['lines.0.serials.0'], find('ops', 'U').target)
    assert.equal(find('ops', 'PAY').links.slip, find('ops', 'S').target)
  }
  // Unknown collections remain traceable by their source position, with no staged payload.
  const isolated = bytes({ ...branch(), unreviewed: [{ id: 'unknown', detail: 'sensitive' }] })
  const reviewed = previewWorkspace(isolated).report
  const isolatedResult = await stageWorkspace(pool, company, isolated, { company, report: reviewed })
  assert.equal(isolatedResult.report.branches[0]!.reconciled, false)
  const held = await pool.query(
    "SELECT disposition,payload,target FROM genx.workspace_records WHERE company=$1 AND digest=$2 AND collection='unreviewed'",
    [company, reviewed.sha256],
  )
  assert.deepEqual(held.rows, [{ disposition: 'quarantined', payload: null, target: null }])
  const invalid = bytes({ ...branch(), branches: [{ ...branch(), branchId: 'MISSING' }] })
  await assert.rejects(
    stageWorkspace(pool, company, invalid, { company, report: previewWorkspace(invalid).report }),
  )
  assert.equal(
    (await pool.query('SELECT * FROM genx.workspace_imports WHERE company=$1', [company])).rowCount,
    2,
  )
  const older = bytes({ ...branch(), revision: 1, branches: [{ ...branch(), branchId: 'B1' }] })
  const olderReview = { company, report: previewWorkspace(older).report }
  await stageWorkspace(pool, company, older, olderReview)
  await assert.rejects(cutover(pool, company, older, olderReview, 'activate'), /NEWER_REVISION_STAGED/)
  const release = (op: 'activate' | 'verify' | 'rollback') => cutover(pool, company, raw, review, op)
  await assert.rejects(release('verify'), /NOT_ACTIVATED/)
  await assert.rejects(
    cutover(pool, company, isolated, { company, report: reviewed }, 'activate'),
    /UNRECONCILED/,
  )
  await assert.rejects(cutover(pool, company, raw, edited, 'activate'), /REVIEW_CHANGED/)
  const visible = async () =>
    (await pool.query('SELECT * FROM genx.current_workspace WHERE company=$1', [company])).rows
  const doc = rows.find((r) => r.branch === 'HQ' && r.collection === 'docs' && r.legacy === 'D')
  const amend = (links: object) =>
    pool.query('UPDATE genx.workspace_records SET links=$2 WHERE target=$1', [doc.target, links])
  await amend({})
  await assert.rejects(release('activate'), /LINK_CHANGED/)
  await amend(doc.links)
  assert.equal((await visible()).length, 0)
  const concurrent = await Promise.all([release('activate'), release('activate')])
  assert.equal(concurrent.filter((r) => !r.replay).length, 1)
  assert.equal((await visible()).length, 24)
  assert.deepEqual((await release('verify')).branches[0]!.totals, home.totals)
  async function member(name: string, role: string) {
    const branch = 'HQ'
    const token = randomBytes(32).toString('base64url')
    const { rows } = await pool.query(
      `INSERT INTO genx.accounts(company,name,role,username,password_hash)
      VALUES ($1,$2,$3,$2,'fixture') RETURNING id`,
      [company, name, role],
    )
    const id = rows[0].id
    await pool.query('INSERT INTO genx.memberships(company,account,branch) VALUES ($1,$2,$3)', [
      company,
      id,
      branch,
    ])
    await pool.query('INSERT INTO genx.sessions(company,account,branch,digest) VALUES ($1,$2,$3,$4)', [
      company,
      id,
      branch,
      createHash('sha256').update(token).digest(),
    ])
    return { id, token }
  }
  const lead = await member('approver', 'Manager')
  const clerk = await member('clerk', 'Accounts')
  const server = createApp(
    async () => {},
    () => {},
    { pool, store: company },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/'
    async function call(actor: { token: string }, path: string, status: number) {
      const response = await fetch(base + path, { headers: { Authorization: 'Bearer ' + actor.token } })
      const json = await response.json()
      assert.equal(response.status, status, JSON.stringify(json))
      return json
    }
    const path = 'workspace/reconciliation'
    const result = await call(lead, path, 200)
    assert.equal(result.branch, 'HQ')
    assert.equal(result.count, 12)
    assert.equal(result.reconciled, true)
    assert.deepEqual(result.balances, home.totals)
    assert.ok(!('payload' in result))
    await call(lead, path + '?branch=B1', 400)
    await call(clerk, path, 403)
    await pool.query(
      "UPDATE genx.memberships SET denied=ARRAY['financeRead'] WHERE company=$1 AND account=$2",
      [company, lead.id],
    )
    await call(lead, path, 403)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  const db = await pool.connect()
  try {
    const summary = await branchReconciliation(db, [company, 'B1'])
    assert.equal(summary.reconciled, true)
    assert.equal(summary.count, 12)
    assert.deepEqual(summary.balances, home.totals)
    assert.deepEqual(await branchReconciliation(db, ['OTHER', 'HQ']), { active: false })
  } finally {
    db.release()
  }
  await assert.rejects(pool.query('DELETE FROM genx.workspace_openings'), /append only/)
  assert.equal((await release('rollback')).enabled, false)
  assert.equal((await visible()).length, 0)
  assert.equal((await release('rollback')).replay, true)
  await assert.rejects(release('activate'), /RELEASE_LOCKED/)
  assert.equal(
    (await pool.query('SELECT action FROM genx.cutover_history WHERE company=$1', [company])).rowCount,
    2,
  )
  const replacement = bytes({
    ...branch(),
    revision: 3,
    branches: [{ ...branch(), branchId: 'B1', revision: 3 }],
  })
  const next = { company, report: previewWorkspace(replacement).report }
  await stageWorkspace(pool, company, replacement, next)
  await cutover(pool, company, replacement, next, 'activate')
  await assert.rejects(release('rollback'), /WRONG_RELEASE/)
  const current = await visible()
  assert.equal(current.length, 24)
  assert.ok(current.every((row) => row.digest === next.report.sha256))

  const customer = await member('carry', 'Customer')
  await pool.query("UPDATE genx.memberships SET denied='{}' WHERE company=$1 AND account=$2", [
    company,
    lead.id,
  ])
  const branches = []
  for (const row of next.report.branches) {
    const scope = [company, row.branch]
    if (row.branch !== 'HQ')
      for (const account of [customer.id, lead.id])
        await pool.query('INSERT INTO genx.memberships(company,branch,account) VALUES($1,$2,$3)', [
          ...scope,
          account,
        ])
    await pool.query(
      "INSERT INTO genx.tyre_groups(company,branch,id,name,visible) VALUES($1,$2,'G','Group',true)",
      scope,
    )
    await pool.query(
      "INSERT INTO genx.tyres(company,branch,id,group_id,slug,vehicle,profile) VALUES($1,$2,'P','G','product','Car','{}')",
      scope,
    )
    const supplier = (
      await pool.query(
        "INSERT INTO genx.suppliers(company,branch,name,phone,email,address) VALUES($1,$2,'Vendor','','','') RETURNING id",
        scope,
      )
    ).rows[0].id
    const employee = (
      await pool.query(
        "INSERT INTO genx.employees(company,branch,code,name,joined,profile) VALUES($1,$2,'E','Employee','2026-01-01','{}') RETURNING id",
        scope,
      )
    ).rows[0].id
    branches.push({
      branch: row.branch,
      revision: row.revision,
      totals: row.totals,
      actor: lead.id,
      products: { P: 'P' },
      customers: { C: customer.id },
      suppliers: { S: supplier },
      employees: { E: employee },
      locations: {},
    })
  }
  const day = (
    await pool.query(
      'SELECT (now() AT TIME ZONE timezone)::date::text d FROM genx.branches WHERE company=$1',
      [company],
    )
  ).rows[0].d
  const plan = { company, digest: next.report.sha256, day, branches }
  await assert.rejects(openings(pool, 'post', plan), /APPROVAL_REQUIRED/)
  await assert.rejects(openings(pool, 'preview', { ...plan, branches: branches.slice(1) }), /BRANCH_SET/)
  const bad = structuredClone(plan)
  bad.branches[1]!.products.P = 'missing'
  await assert.rejects(openings(pool, 'preview', bad), /PRODUCT_MAPPING/)
  await openings(pool, 'preview', plan)
  assert.equal((await pool.query('SELECT FROM genx.entries WHERE company=$1', [company])).rowCount, 0)
  const run = () => openings(pool, 'post', plan, 'test-post')
  const posted = await Promise.all([run(), run()])
  assert.equal(posted.filter((x) => x.replay).length, 1)
  assert.equal((await pool.query('SELECT FROM genx.units WHERE company=$1', [company])).rowCount, 6)
  await assert.rejects(cutover(pool, company, replacement, next, 'rollback'), /NATIVE_POSTED/)
  await assert.rejects(openings(pool, 'verify', { ...plan, branches: branches.slice(1) }), /PLAN_CHANGED/)
  await openings(pool, 'verify', plan)
  await assert.rejects(openings(pool, 'live', plan, 'test-post'), /SEPARATE_APPROVAL/)
  await openings(pool, 'live', plan, 'test-live')
  assert.equal((await run()).live, true)

  await assert.rejects(pool.query('DELETE FROM genx.erp_cutovers'), /append only/)
  await assert.rejects(pool.query('TRUNCATE genx.erp_cutovers'), /append only/)
  // The disposable migration suite walks back to zero. Only its owner can remove this guard.
  await pool.query(
    'ALTER TABLE genx.erp_cutovers DISABLE TRIGGER protect_native; TRUNCATE genx.erp_cutovers; ALTER TABLE genx.erp_cutovers ENABLE TRIGGER protect_native',
  )
}
