import { once } from 'node:events'
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { createApp } from '../src/http.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { estimate, shift, invoiceId } from '../src/billing-rules.ts'
import { operateBilling } from '../src/subscriptions.ts'
import { operatorInput } from '../src/subscription-schema.ts'

export async function exerciseBilling(pool: Pool) {
  const demo = {
    tenant: 'HMTP',
    assignments: [
      { day: '2026-10-01', seats: 5, reports: false },
      { day: '2026-12-17', seats: 5, reports: true },
    ],
  }
  const dec = estimate(demo, '2026-12')
  assert.equal(dec.totalMinor, 572581)
  assert.equal(dec.due, '2027-01-07')
  assert.equal(estimate(demo, '2026-10').totalMinor, 1000000)
  assert.equal(estimate(demo, '2026-12').lines[1]!.grossMinor, 72581)
  assert.equal(estimate(demo, '2026-11').lines.length, 1)
  assert.throws(() => estimate(demo, '2026-09'))
  assert.equal(estimate(demo, '2027-01').totalMinor, 650000)
  assert.equal(
    estimate(
      {
        ...demo,
        assignments: [
          { day: '2024-02-01', seats: 5, reports: false },
          { day: '2024-02-29', seats: 6, reports: true },
        ],
      },
      '2024-02',
    ).totalMinor,
    1008620,
  )
  async function run(data: unknown) {
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const response = await operateBilling(db, operatorInput.parse(data))
      await db.query('COMMIT')
      return response
    } catch (err) {
      await db.query('ROLLBACK')
      throw err
    } finally {
      db.release()
    }
  }
  await pool.query(`INSERT INTO genx.companies(code,name) VALUES ('BILL','Local'),('ELSE','External');
    INSERT INTO genx.branches(company,id,name) VALUES ('BILL','HQ','Home'),('BILL','B1','B1'),('ELSE','HQ','Other')`)
  async function member(name: string, role: string, company = 'BILL', branch = 'HQ') {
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

  const owner = await member('owner', 'Manager')
  const payer = await member('payer', 'Accounts')
  const colleague = await member('second', 'Accounts')
  const other = await member('other', 'Manager')
  const remote = await member('offsite', 'Manager', 'BILL', 'B1')
  const external = await member('external', 'Manager', 'ELSE')
  const accountant = await member('manual', 'Accounts', 'ELSE')
  const config = { type: 'enable', company: 'BILL', owner: owner.id, desk: payer.id, mode: 'sandbox' }
  await assert.rejects(run({ ...config, desk: other.id }))
  await run(config)
  await assert.rejects(run(config))
  const manual = { ...config, company: 'ELSE', mode: 'manual', owner: external.id, desk: accountant.id }
  const today = (await pool.query("SELECT (now() AT TIME ZONE 'Asia/Colombo')::date::text AS day")).rows[0]
    .day
  await run({ ...manual, start: shift(today.slice(0, 7), -1) })
  const server = createApp(
    async () => {},
    () => {},
    { pool, store: 'BILL' },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    async function call(
      actor: { token: string },
      path: string,
      status: number | number[],
      data?: object,
      key: string = randomUUID(),
    ) {
      const response = await fetch(
        'http://127.0.0.1:' + (address as import('node:net').AddressInfo).port + '/api/v1/' + path,
        {
          method: data ? (path.startsWith('access/') ? 'PUT' : 'POST') : 'GET',
          headers: {
            Authorization: 'Bearer ' + actor.token,
            'Content-Type': 'application/json',
            'Idempotency-Key': key,
          },
          body: JSON.stringify(data),
        },
      )
      const json = await response.json()
      assert.ok([status].flat().includes(response.status), path + ' ' + JSON.stringify(json))
      return { ...json, http: response.status }
    }

    const path = 'company/subscription'
    const book = () => call(owner, path, 200)
    const reports = 'branches/HQ/reports?type=sales'
    const closes = await Promise.all([1, 2].map(() => run({ type: 'close', company: config.company })))
    assert.deepEqual(closes[0], closes[1])
    const closeResult = closes[0]!
    assert.ok('invoices' in closeResult)
    assert.equal(closeResult.invoices, 2)
    const start = await book()
    assert.equal(start.book.revision, 0)
    assert.equal(start.book.bills.length, 2)
    assert.equal(start.eligibleSeats, 5)
    assert.equal(start.book.bills[1].totalMinor, 1000000)
    const bill = start.book.bills[0]
    const id = bill.id
    assert.equal(id, invoiceId('BILL', bill.period))
    const byId = 'company/invoices/' + id
    const paid = await call(owner, 'company/invoices/' + start.book.bills[1].id, 200)
    assert.equal(paid.state, 'PAID')
    assert.equal(paid.lines[0].balanceRevision, 2)
    await call(owner, 'branches/HQ/subscription', 200)
    await call(owner, 'branches/B1/subscription', 403)
    await call(remote, path, 403)
    await call(other, path, 403)
    await call(payer, path, 403)
    await call(owner, path + '?company=ELSE', 400)
    await call(owner, 'company/invoices/' + start.estimate.id, 404)
    await call(
      owner,
      path + '/change',
      400,
      { revision: 0, day: today, command: { type: 'payer', enabled: false } },
      'bad key',
    )
    await call(colleague, path, 403)
    await call(external, byId, 404)
    const initialAccess = await call(owner, 'me/access', 200)
    assert.equal(initialAccess.workspace.subscription, true)
    assert.deepEqual(initialAccess.workflows.reports, [])
    await call(owner, reports, 403)
    const year = Number(today.slice(0, 4))
    const expires = String(year + 1) + '-12-31'
    const grant = { type: 'payer', enabled: true, expires, limit: 700000 }
    async function change(
      actor: typeof owner,
      revision: number,
      command: object,
      status: number | number[] = 200,
      key = randomUUID(),
      day = today,
    ) {
      return call(actor, path + '/change', status, { revision, day, command }, key)
    }
    await change(owner, 0, { ...grant, expires: today }, 422)
    await change(owner, 0, grant, 409, randomUUID(), '2001-01-01')
    await change(owner, 0, grant)
    assert.equal((await call(payer, 'me/access', 200)).workspace.subscription, true)
    await call(colleague, path, 403)
    await change(payer, 1, { type: 'payer', enabled: false }, 403)
    const pay = { type: 'pay', id, ref: 'AT-01', amount: 300000, timeout: true }
    await change(owner, 1, pay, 403)
    await change(payer, 1, { ...pay, amount: 1.02 }, 400)
    await change(payer, 1, { ...pay, amount: 500001 }, 422)
    await change(payer, 1, { type: 'seats', count: 6 }, 409)
    const key = randomUUID()
    const replayed = await Promise.all([0, 1].map(() => change(payer, 1, pay, 200, key)))
    assert.equal(replayed[0].revision, 2)
    assert.equal(replayed[1].revision, 2)
    assert.equal((await book()).book.revision, 2)
    await change(payer, 1, { ...pay, amount: 1 }, 409, key)
    const current = await call(payer, path, 200)
    const pending = current.book.bills[0].payments[0]
    assert.equal(pending.ref, pay.ref)
    const view = await call(owner, byId, 200)
    assert.equal(view.appliedMinor, 0)
    assert.equal(view.availableMinor, 0)
    assert.equal(view.exposureMinor, 300000)
    assert.equal(view.lines[0].balanceRevision, 1)
    assert.equal(view.groupId, 'BILL-G1')
    assert.equal(
      view.totalMinor,
      view.lines.reduce((n: number, l: { grossMinor: number }) => n + l.grossMinor, 0),
    )
    assert.ok(!JSON.stringify(view).includes(pending.ref))
    for (const field of ['payer', 'events', 'payments', 'assignments', 'desk', 'owner', 'role', 'tenant'])
      assert.ok(!(field in view))
    await change(payer, 2, { ...pay, ref: 'AT-NEW' }, 409)
    await change(payer, 2, { ...pay, id: paid.id }, 422)
    await change(payer, 2, { type: 'resolve', id, ref: pending.ref, success: false })
    await change(payer, 3, { type: 'resolve', id, ref: pending.ref, success: true }, 409)
    await change(payer, 3, { ...pay, ref: pending.ref }, 409)
    const accepted = { ...pay, timeout: false, ref: 'PART1' }
    const replay = randomUUID()
    const both = await Promise.all([1, 2].map(() => change(payer, 3, accepted, 200, replay)))
    assert.equal(both[0].revision, 4)
    assert.equal(both[1].revision, 4)
    const partial = await call(payer, byId, 200)
    assert.equal(partial.appliedMinor, 300000)
    assert.equal(partial.availableMinor, 200000)
    assert.equal(partial.lines[0].balanceRevision, 2)
    await change(payer, 4, { ...pay, amount: 0 }, 400)
    await change(payer, 4, { ...pay, ref: 'LARGE', amount: Number.MAX_SAFE_INTEGER + 1 }, 400)
    await change(payer, 4, { ...pay, amount: 200001, ref: 'BIG' }, 422)
    const contenders = await Promise.all(
      ['LAST', 'LIMIT'].map((ref) => change(payer, 4, { ...pay, ref, amount: 200000 }, [200, 409])),
    )
    assert.deepEqual(contenders.map((r) => r.http).sort(), [200, 409])
    const last = (await book()).book.bills[0].payments.find(
      (payment: { state: string }) => payment.state === 'UNKNOWN',
    )
    await change(payer, 5, { type: 'resolve', id, ref: last.ref, success: true })
    assert.equal((await call(payer, byId, 200)).state, 'PAID')
    await change(payer, 6, { type: 'addon', enabled: true })
    const enabledAccess = await call(owner, 'me/access', 200)
    assert.ok(enabledAccess.workflows.reports.some((r: { type: string }) => r.type === 'sales'))
    await call(owner, reports, 200)
    const updated = await book()
    assert.equal(updated.book.assignments.at(-1).reports, true)
    assert.equal(updated.recurringMinor, 650000)
    assert.deepEqual(updated.book.bills[0].lines, bill.lines)
    await change(payer, 7, { type: 'addon', enabled: true }, 409)
    await change(owner, 7, { type: 'payer', enabled: false })
    await call(payer, byId, 403)
    await change(payer, 3, accepted, 403, replay)
    await change(owner, 8, { ...grant, limit: 20000 })
    await change(payer, 9, { type: 'addon', enabled: false }, 422)
    await pool.query("UPDATE genx.subscriptions SET expires=$1 WHERE company='BILL'", [today])
    await call(payer, path, 403)
    await change(owner, 9, { ...grant, limit: 800000 })
    await pool.query("UPDATE genx.memberships SET read_only=true WHERE company='BILL' AND account=$1", [
      payer.id,
    ])
    await call(payer, path, 403)
    await pool.query(
      "UPDATE genx.memberships SET read_only=false,denied=ARRAY['paySubscription'] WHERE company='BILL' AND account=$1",
      [payer.id],
    )
    await call(payer, path, 403)
    // One additional desk identity works in two branches. Employee portals and unlinked staff do not consume seats.
    const extra = await member('linked', 'Sales')
    await pool.query("INSERT INTO genx.memberships(company,branch,account) VALUES ($1,'B1',$2)", [
      'BILL',
      extra.id,
    ])
    for (const office of ['HQ', 'B1']) {
      await pool.query(
        `INSERT INTO genx.employees(company,branch,code,name,joined,login,profile) VALUES($1,$2,'X-1','Synthetic worker',$3,$4,'{}')`,
        ['BILL', office, today, extra.id],
      )
    }
    const ownerView = await book()
    assert.equal((await call(payer, 'me/access', 200)).workspace.subscription, false)
    assert.equal(ownerView.eligibleSeats, 6)
    await pool.query("UPDATE genx.memberships SET denied='{}' WHERE company=$1 AND account=$2", [
      'BILL',
      payer.id,
    ])
    await change(payer, 10, { type: 'seats', count: 4 }, 400)
    await change(payer, 10, { type: 'addon', enabled: false }, 409, randomUUID(), '2001-04-01')
    await change(payer, 10, { type: 'payer', enabled: false }, 403)
    await change(payer, 10, { type: 'seats', count: 6 })
    const seatView = await book()
    assert.equal(seatView.recurringMinor, 750000)
    assert.equal(seatView.book.assignments.length, 2)
    assert.deepEqual(seatView.book.bills[0].lines, bill.lines)
    await change(payer, 11, { type: 'addon', enabled: false })
    assert.equal((await book()).recurringMinor, 600000)
    await call(owner, reports, 403)
    const otherBook = await call(external, path, 200)
    const manualId = otherBook.book.bills[0].id
    await change(external, 0, { ...grant, limit: 2000000 })
    const real = { ...pay, id: manualId, ref: 'PART1' }
    await change(accountant, 1, { ...real, timeout: false }, 403)
    await change(accountant, 1, real)
    await change(accountant, 2, { type: 'resolve', id: manualId, ref: real.ref, success: true }, 403)
    const settle = {
      type: 'settle',
      company: 'ELSE',
      id: manualId,
      ref: real.ref,
      amount: real.amount,
      success: true,
      evidence: 'BANK-RECON-1',
    }
    await assert.rejects(run({ ...settle, amount: 1 }))
    await run(settle)
    await assert.rejects(run(settle))
    const confirmed = await call(external, 'company/invoices/' + manualId, 200)
    assert.equal(confirmed.appliedMinor, real.amount)
    assert.equal(confirmed.exposureMinor, 0)
    assert.equal(confirmed.outstandingMinor, 700000)
    assert.equal((await book()).book.revision, 12)
    await assert.rejects(pool.query("UPDATE genx.subscription_invoices SET document='{}'"), /append only/)
    const history = await pool.query(
      "SELECT details FROM genx.audit WHERE company='BILL' AND action LIKE 'billing_%'",
    )
    assert.ok(history.rowCount)
    assert.doesNotMatch(JSON.stringify(history.rows), /PART1|BANK-RECON|AT-01/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
