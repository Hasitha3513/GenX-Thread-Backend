import { once } from 'node:events'
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { createApp } from '../src/http.ts'
import { allowedNow, permissions } from '../src/access.ts'
import { createHash, randomBytes } from 'node:crypto'

export async function exerciseAccess(pool: Pool) {
  const night = { days: [7], from: null, until: null, start: '22:00', end: '06:00' }
  assert.equal(allowedNow(night, '2026-12-27', '22:00'), true)
  assert.equal(allowedNow(night, '2026-12-28', '05:59'), true)
  assert.equal(allowedNow(night, '2026-12-28', '06:00'), false)
  assert.equal(allowedNow({ ...night, until: '2026-12-27' }, '2026-12-28', '02:00'), false)
  assert.deepEqual(permissions('Unknown', [], false), [])
  assert.deepEqual(permissions('Manager', [], true), ['reportsRead','audit', 'catalogueRead','checkAvailability','stockRead','purchaseRead','financeRead','creditRead'])
  assert.deepEqual(permissions('Inventory', ['Purchase'], false), ['catalogueRead', 'manageCatalogue','checkAvailability','stockRead','purchaseRead','stock'])
  await pool.query(`INSERT INTO genx.companies(code,name) VALUES ('LOCAL','Local'),('FAR','External');
    INSERT INTO genx.branches(company,id,name) VALUES ('LOCAL','HQ','Home'),('LOCAL','B1','B1'),('FAR','HQ','Other')`)
  async function member(name: string, role: string, company = 'LOCAL', branch = 'HQ') {
    const token = randomBytes(32).toString('base64url')
    const { rows } = await pool.query(`INSERT INTO genx.accounts(company,name,role,username,password_hash)
      VALUES ($1,$2,$3,$2,'fixture') RETURNING id`, [company, name, role])
    const id = rows[0].id
    await pool.query('INSERT INTO genx.memberships(company,account,branch) VALUES ($1,$2,$3)', [company,id,branch])
    await pool.query('INSERT INTO genx.sessions(company,account,branch,digest) VALUES ($1,$2,$3,$4)',
      [company,id,branch,createHash('sha256').update(token).digest()])
    return { id, token }
  }
  const manager = await member('manager', 'Manager')
  const second = await member('second', 'Manager')
  const finance = await member('finance', 'Accounts')
  const stock = await member('stock', 'Inventory')
  const sales = await member('sales', 'Sales')
  const other = await member('remote', 'Manager', 'FAR')
  const depot = await member('depot', 'Manager', 'LOCAL', 'B1')
  const server = createApp(async () => {}, () => {}, { pool, store: 'LOCAL' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    async function call(actor: { token: string }, path: string, status: number | number[], data?: object, branch?: string) {
      const response = await fetch('http://127.0.0.1:' + (address as import('node:net').AddressInfo).port + '/api/v1/' + path, {
        method: data ? (path.startsWith('access/') ? 'PUT' : 'POST') : 'GET',
        headers: { ...(branch ? { 'X-Expected-Branch': branch } : {}), Authorization: 'Bearer ' + actor.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      const json = await response.json()
      assert.ok([status].flat().includes(response.status), path + ' ' + JSON.stringify(json))
      return { ...json, http: response.status }
    }
    const limits = { version: 1, expense: 100, departments: { Rent: 50 }, purchase: 200 }
    await call(stock, 'access/limits', 403, limits)
    await call(manager, 'access/limits', 200, limits)
    await call(manager, 'access/limits', 409, limits)
    await call(depot, 'me/access', 409, undefined, 'STALE-BRANCH')
    const current = await call(depot, 'me/access', 200)
    assert.match(current.workflows.day, /^\d{4}-\d{2}-\d{2}$/)
    assert.deepEqual(current.workflows.agents, [])
    assert.ok(current.workflows.reports.some((r: {type: string}) => r.type === 'stock'))
    await pool.query("UPDATE genx.memberships SET denied=ARRAY['financeRead'] WHERE account=$1 AND company='LOCAL'",[depot.id])
    const narrowed = await call(depot, 'me/access', 200)
    assert.ok(!narrowed.workflows.reports.some((r: {type: string}) => r.type === 'ledger'))
    await pool.query("UPDATE genx.memberships SET denied='{}' WHERE account=$1 AND company='LOCAL'",[depot.id])
    assert.deepEqual(current.workspace, {linked:false, frozen:false, subscription:false, reports:true})
    await call(depot, 'me/access', 200, undefined, current.branch)
    assert.equal((await call(depot, 'me/access', 200)).limits.expense, 100000)
    const request = { reason: 'Expense', amount: 51, department: 'Rent', reference: 'EXP-1', note: 'review' }
    await call(finance, 'approvals/request', 422, { ...request, amount: 50 })
    await call(finance, 'approvals/request', 400, { ...request, company: 'FAR' })
    const expense = await call(finance, 'approvals/request', 201, request)
    await call(finance, 'approvals/request', 409, request)
    const review = { id: expense.id, decision: 'Approved', note: 'checked' }
    await call(finance, 'approvals/review', 403, review)
    for (const outsider of [other, depot]) {
      await call(outsider, 'approvals/review', 404, review)
      assert.equal((await call(outsider, 'approvals', 200)).items.length, 0)
    }
    const results = await Promise.all([manager, second].map(actor =>
      call(actor, 'approvals/review', [200,409], review)))
    assert.deepEqual(results.map(x => x.http).sort(), [200,409])
    const purchase = { reason: 'Purchase', reference: 'PO-2', amount: 200, note: 'review' }
    await call(stock, 'approvals/request', 422, purchase)
    await call(stock, 'approvals/request', 201, { ...purchase, amount: 201 })
    const margin = { reason: 'Margin', reference: 'SALE-1', amount: 53000, note: 'low margin' }
    const own = await call(manager, 'approvals/request', 201, margin)
    await call(manager, 'approvals/review', 403, { ...review, id: own.id })
    await call(finance, 'approvals/review', 200, { ...review, id: own.id, decision: 'Rejected' })
    const sale = await call(sales, 'approvals/request', 201, { ...margin, reference: 'SALE-2' })
    await call(finance, 'approvals/review', 403, { ...review, id: sale.id })
    const policy = { account: sales.id, version: 1, readOnly: true, days: [1,2,3,4,5,6,7],
      denied: [], from: null, until: null, start: null, end: null }
    await call(manager, 'access/policy', 403, { ...policy, account: manager.id })
    await call(manager, 'access/policy', 400, { ...policy, days: [] })
    await call(manager, 'access/policy', 409, { ...policy, account: other.id })
    await call(manager, 'access/policy', 200, policy)
    await call(sales, 'approvals/request', 403, margin)
    await call(manager, 'access/policy', 200, { ...policy, version: 2, readOnly: false, until: '2001-01-01' })
    await call(sales, 'me/access', 403)
    await call(sales, 'audit', 403)
    const members = await call(manager, 'access/members', 200)
    assert.ok(members.items.every((m: {id: string}) => m.id !== other.id && m.id !== depot.id))
    await call(manager, 'access/policy', 403, { ...policy, account: manager.id.toUpperCase() })
    await pool.query("UPDATE genx.memberships SET assigned_site='Depot' WHERE company='LOCAL' AND account=$1", [stock.id])
    await call(manager, 'access/policy', 200, { ...policy, account: stock.id, readOnly: false,
      site: 'Depot', denied: ['Purchase'] })
    await call(stock, 'approvals/request', 403, { ...purchase, reference: 'PO-3', amount: 300 })
    await pool.query("UPDATE genx.memberships SET assigned_site='Office' WHERE company='LOCAL' AND account=$1", [stock.id])
    await call(stock, 'me/access', 403)
    await pool.query("UPDATE genx.memberships SET employed=false WHERE company='LOCAL' AND account=$1", [finance.id])
    await call(finance, 'me/access', 403)
    const history = (await call(manager, 'audit', 200)).items
    assert.equal(history.filter((r: {action: string; target: string}) =>
      r.action === 'reviewed' && r.target === expense.id).length, 1)
    assert.ok(history.some((r: {action: string}) => r.action === 'denied'))
    assert.equal((await call(other, 'audit', 200)).items.length, 0)
    await assert.rejects(pool.query('DELETE FROM genx.audit'), /append only/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
