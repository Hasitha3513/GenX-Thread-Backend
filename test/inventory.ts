import type { Pool } from 'pg'
import { once } from 'node:events'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { createApp } from '../src/http.ts'

export async function exerciseInventory(pool: Pool) {
  await pool.query(`INSERT INTO genx.companies(code,name) VALUES ('INV','Inventory');
    INSERT INTO genx.branches(company,id,name,purchase_limit) VALUES ('INV','HQ','Home',2000),('INV','B1','Remote',0);
    INSERT INTO genx.tyre_groups(company,branch,id,name,visible)
      SELECT company,id,'car','Car',true FROM genx.branches WHERE company='INV'`)
  for (const sku of ['T1', 'T2', 'REF']) {
    await pool.query(
      `INSERT INTO genx.tyres(company,branch,id,group_id,slug,vehicle,profile,published)
      SELECT company,id,$1,'car','sample','cars',$2,true FROM genx.branches WHERE company='INV'`,
      [
        sku,
        {
          id: sku,
          brand: 'Test',
          name: 'Sample',
          tyreGroup: 'car',
          category: 'Cars',
          size: '205/55R16',
          construction: 'Radial',
          rating: '8 PR',
          price: 5000,
          availability: 'enquiry',
          reference: sku === 'REF',
          code: '',
          details: {},
          translations: {},
          description: '',
        },
      ],
    )
  }
  async function actor(role: string, branch = 'HQ') {
    const token = randomBytes(32).toString('base64url')
    const { rows } = await pool.query(
      `INSERT INTO genx.accounts(company,name,username,password_hash,role)
      VALUES ('INV',$1,$2,'fixture',$1) RETURNING id`,
      [role, randomUUID()],
    )
    const id = rows[0].id
    await pool.query("INSERT INTO genx.memberships(company,account,branch) VALUES ('INV',$1,$2)", [
      id,
      branch,
    ])
    await pool.query("INSERT INTO genx.sessions(company,account,branch,digest) VALUES ('INV',$1,$2,$3)", [
      id,
      branch,
      createHash('sha256').update(token).digest(),
    ])
    return { id, token, branch }
  }
  const boss = await actor('Manager'),
    inventory = await actor('Inventory'),
    accounts = await actor('Accounts'),
    depot = await actor('Manager', 'B1'),
    sales = await actor('Sales'),
    customer = await actor('Customer')
  const server = createApp(
    async () => {},
    () => {},
    { pool, store: 'INV', branch: 'HQ' },
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/'
    async function api(
      who: typeof boss,
      path: string,
      status: number | number[] = 200,
      data?: object,
      key: string = randomUUID(),
      branch = who.branch,
    ) {
      const direct = path.startsWith('approvals/') || path.startsWith('storefront/')
      const response = await fetch(base + (direct ? '' : 'branches/' + branch + '/') + path, {
        method: data ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + who.token,
          'Content-Type': 'application/json',
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        body: JSON.stringify(data),
      })
      const result = await response.json()
      assert.ok(
        [status].flat().includes(response.status),
        path + ' ' + response.status + ' ' + JSON.stringify(result).slice(0, 165),
      )
      return { ...result, http: response.status }
    }
    const party = { name: 'Test supplier', phone: '077 000 0000' }
    await api(customer, 'balances', 403)
    await api(boss, 'balances', 403, undefined, '', 'B1')
    await api(sales, 'suppliers', 403)
    await api(inventory, 'suppliers', 400, party, '')
    const supplier = await api(inventory, 'suppliers', 201, party, 'supplier-1')
    assert.equal((await api(inventory, 'suppliers', 201, party, 'supplier-1')).id, supplier.id)
    await api(inventory, 'suppliers', 409, { ...party, name: 'Changed' }, 'supplier-1')
    await api(inventory, 'suppliers', 409, { ...party, name: 'TEST SUPPLIER' })
    await api(inventory, 'suppliers', 200, { ...party, id: supplier.id, version: 1 })
    await api(inventory, 'suppliers', 409, { ...party, id: supplier.id, version: 1 })
    const line = { sku: 'T1', qty: 5, price: 1000, taxBps: 1750 }
    const draft = { supplier: supplier.id, lines: [line, { sku: 'T2', qty: 2, price: 2000 }] }
    await api(inventory, 'purchases', 422, { ...draft, lines: [{ ...line, sku: 'REF' }] })
    await api(inventory, 'purchases', 422, { ...draft, lines: [line, line] })
    const po = await api(inventory, 'purchases', 201, draft)
    assert.equal(po.total, 9875)
    const path = 'purchases/' + po.id + '/'
    await api(inventory, path + 'receipts', 409, { version: 1, receipt: { T1: 1 } })
    const pending = await api(inventory, path + 'order', 200, { version: 1 })
    assert.equal(pending.status, 'Pending')
    assert.equal((await api(inventory, 'purchases')).items[0].review_status, 'Pending')
    await api(boss, path + 'order', 409, { version: 1 })
    await api(accounts, path + 'order', 403, { version: 1 })
    await api(inventory, path + 'order', 409, { version: 1 })
    await api(boss, 'approvals/review', 200, {
      id: pending.approval,
      decision: 'Approved',
      note: 'Approved fixture',
    })
    assert.equal((await api(inventory, path + 'order', 200, { version: 1 })).status, 'Ordered')
    await api(inventory, path + 'receipts', 409, { version: 2, receipt: { T1: 6 } })
    await api(inventory, path + 'receipts', 422, {
      version: 2,
      receipt: { T1: 1, T2: 1 },
      batches: { T2: { serials: ['WRONG', 'COUNT'] } },
    })
    assert.equal((await api(boss, 'lots')).items.length, 0)
    const r = {
      version: 2,
      receipt: { T1: 3, T2: 2 },
      weights: { T1: 3, T2: 2 },
      extras: 50001,
      batches: { T1: { code: 'A', bin: 'R1', dot: '1224', serials: ['A1', 'A2', 'A3'] }, T2: { code: 'B' } },
    }
    const [first, retry] = await Promise.all(
      [1, 2].map(() => api(inventory, path + 'receipts', 201, r, 'grn-1')),
    )
    assert.equal(first.receiptId, retry.receiptId)
    assert.equal(first.status, 'Partial')
    assert.equal(first.inputTax, 525)
    assert.equal(
      first.lots.reduce((sum: number, l: { cost: number; qty: number }) => sum + l.cost * l.qty, 0),
      57001,
    )
    assert.equal((await api(boss, 'receipts')).items.length, 1)
    await api(inventory, path + 'receipts', 409, r)
    await api(inventory, path + 'cancel', 409, { version: 3 })
    const billed = await api(accounts, path + 'bills', 201, { sku: 'T1', bill: 'INV-1', qty: 5, price: 1000 })
    assert.equal(billed.matched, 3)
    assert.equal(billed.variance, 2)
    await api(accounts, path + 'bills', 409, { sku: 'T1', bill: 'inv-1', qty: 5, price: 1000 })
    const final = await api(inventory, path + 'receipts', 201, { version: 3, receipt: { T1: 2 } })
    assert.equal(final.status, 'Received')
    assert.equal(final.inputTax + first.inputTax, po.tax)
    await api(inventory, path + 'receipts', 409, { version: 4, receipt: { T1: 1 } })
    assert.equal((await api(accounts, path + 'recheck', 200, { sku: 'T1', bill: 'INV-1' })).matched, 5)
    await api(accounts, path + 'recheck', 409, { sku: 'T1', bill: 'INV-1' })
    assert.equal(
      (await api(accounts, path + 'bills', 201, { bill: 'INV-2', sku: 'T2', price: 2050, qty: 2 })).matched,
      0,
    )
    await api(accounts, path + 'correct', 409, {
      bill: 'INV-2',
      sku: 'T2',
      price: 2000,
      qty: 3,
      note: 'Wrong count',
    })
    assert.equal(
      (
        await api(accounts, path + 'correct', 200, {
          bill: 'INV-2',
          sku: 'T2',
          price: 2000,
          qty: 2,
          note: 'Fixed rate',
        })
      ).matched,
      2,
    )
    const lots = (await api(boss, 'lots')).items
    const lot = lots[0].id
    assert.equal(lots[0].cost, 11000)
    assert.equal((await api(inventory, 'balances')).items[0].free, 5)
    await api(inventory, 'pick', 409, { lot, place: 'depot', bin: 'X' })
    await api(inventory, 'pick', 200, { lot, place: 'depot', bin: 'R1', serial: 'A1' })
    const allocation = { sku: 'T1', qty: 2, place: 'depot', reason: 'hold', minutes: 10 }
    const hold = await api(inventory, 'reserve', 201, allocation)
    assert.equal(hold.allocations[0].lot, lot)
    assert.equal((await api(sales, 'balances')).items[0].free, 3)
    assert.equal((await api(boss, 'storefront/products/T1')).product.stock, 3)
    await api(boss, 'remove', 409, { sku: 'T1', place: 'depot', qty: 4, reason: 'damage' })
    await api(inventory, 'release', 200, { reservation: hold.id })
    await api(inventory, 'move', 200, { sku: 'T1', place: 'depot', qty: 1, reason: 'shelf', serials: ['A3'] })
    const front = (await api(boss, 'storefront/products/T1')).product
    assert.equal(front.stock, 5)
    const dispatch = { lot, version: 3, destination: 'B1', qty: 2 }
    await api(inventory, 'transfers', 403, dispatch)
    const transfer = await api(boss, 'transfers', 201, dispatch)
    const accept = 'transfers/' + transfer.id + '/accept'
    await api(boss, accept, 404, { version: 1, qty: 2 })
    await api(depot, accept, 422, { version: 1, qty: 1 })
    const partial = await api(depot, accept, 200, { version: 1, qty: 1, note: 'One outstanding' })
    assert.equal(partial.remaining, 1)
    await api(depot, accept, 409, { version: 1, qty: 1 })
    await api(boss, 'lot', 200, { lot, version: 4, held: true, reason: 'quality' })
    await api(depot, accept, 409, { version: 2, qty: 1 })
    assert.equal((await api(boss, 'storefront/products/T1')).product.stock, 3)
    await api(boss, 'lot', 200, { lot, version: 5, held: false, reason: 'cleared' })
    await api(depot, accept, 200, { version: 2, qty: 1 })
    await api(depot, accept, 409, { version: 3, qty: 1 })
    assert.equal((await api(depot, 'balances')).items[0].free, 2)
    assert.equal((await api(boss, 'balances')).items[0].free, 3)
    assert.equal((await api(boss, 'storefront/products/T1')).product.stock, 3)
    const opening = { sku: 'T1', cost: 1000, qty: 1, place: 'shop', serials: ['A1'], reason: 'count' }
    await api(boss, 'opening', 409, opening)
    await api(boss, 'opening', 422, { ...opening, dot: '0025' })
    const last = { sku: 'T1', qty: 1, place: 'shop', reason: 'damage' }
    const race = await Promise.all([1, 2].map(() => api(boss, 'remove', [200, 409], last)))
    assert.deepEqual(race.map((r) => r.http).sort(), [200, 409])
    assert.equal((await api(boss, 'balances')).items[0].free, 2)
    for (const report of [
      'units',
      'lots',
      'movements',
      'suppliers',
      'purchases',
      'receipts',
      'bills',
      'transfers',
      'balances',
    ])
      assert.ok((await api(boss, report + '?limit=1')).items.length)
    const future = new Date().getUTCFullYear() + 2
    const quote = {
      supplier: supplier.id,
      sku: 'T2',
      qty: 2,
      minimum: 1,
      terms: 30,
      arrival: future + '-01-01',
      expiry: future - 1 + '-12-01',
      freight: 100,
      price: 800,
    }
    await api(inventory, 'bids', 422, { ...quote, minimum: 3 })
    await api(inventory, 'bids', 422, { ...quote, expiry: '2001-01-01' })
    await api(inventory, 'bids', 201, quote)
    const premium = await api(inventory, 'bids', 201, { ...quote, price: 900 })
    await api(inventory, 'award', 422, { id: premium.id })
    const awarded = await api(inventory, 'award', 201, { id: premium.id, reason: 'Earlier delivery' })
    await api(inventory, 'award', 409, { id: premium.id, reason: 'Repeat' })
    await api(boss, 'purchases/' + awarded.id + '/cancel', 200, { version: 1 })
    assert.equal((await api(accounts, 'bids')).items.length, 2)
    const short = await api(boss, 'purchases', 201, {
      supplier: supplier.id,
      lines: [{ sku: 'T2', qty: 2, price: 850 }],
    })
    const shortPath = 'purchases/' + short.id + '/'
    await api(boss, shortPath + 'order', 200, { version: 1 })
    await api(boss, shortPath + 'receipts', 201, { version: 2, receipt: { T2: 1 } })
    await api(inventory, shortPath + 'close', 403, { version: 3, note: 'Supplier shortage' })
    const closed = await api(boss, shortPath + 'close', 200, { version: 3, note: 'Supplier shortage' })
    assert.equal(closed.total, 850)
    await api(boss, shortPath + 'receipts', 409, { version: 4, receipt: { T2: 1 } })
    const counted = await api(boss, 'opening', 201, { ...opening, sku: 'T2', qty: 4, serials: undefined })
    const count = { lot: counted.id, version: 1, place: 'shop', counted: 3, reason: 'Cycle count' }
    const mismatch = await api(boss, 'counts', 201, count)
    assert.equal(mismatch.status, 'Pending')
    await api(boss, 'reconcile', 403, { id: mismatch.id, approve: true, note: 'Self review' })
    const independent = await actor('Manager')
    await api(independent, 'reconcile', 200, { id: mismatch.id, approve: true, note: 'Verified separately' })
    await api(independent, 'reconcile', 409, { id: mismatch.id, approve: true, note: 'Repeat' })
    const variance = await api(inventory, 'counts', 201, { ...count, version: 2, counted: 5 })
    await api(boss, 'reconcile', 200, { id: variance.id, approve: true, note: 'Second count' })
    assert.equal((await api(boss, 'balances')).items[1].free, 8)
    const outdated = await api(inventory, 'counts', 201, { ...count, version: 3, counted: 6 })
    await api(boss, 'lot', 200, { lot: counted.id, version: 3, held: true, reason: 'Inspect returns' })
    assert.equal((await api(boss, 'storefront/products/T2')).product.stock, 3)
    await api(boss, 'reconcile', 409, { id: outdated.id, approve: true, note: 'Stale count' })
    await api(boss, 'reconcile', 200, { id: outdated.id, approve: false, note: 'Recount required' })
    for (const report of [
      'counts',
      'movements',
      'receipts',
      'bills',
      'units',
      'bids',
      'purchases',
      'lots',
      'suppliers',
      'balances',
      'transfers',
    ])
      assert.ok((await api(boss, report + '?limit=1')).items.length)
    const expiryHold = await api(inventory, 'reserve', 201, {
      sku: 'T2',
      qty: 2,
      place: 'depot',
      reason: 'expire',
      minutes: 1,
    })
    assert.equal((await api(boss, 'balances')).items[1].free, 1)
    await pool.query(
      "UPDATE genx.units SET expires_at=now()-interval '1 minute' WHERE company='INV' AND reservation=$1",
      [expiryHold.id],
    )
    assert.equal((await api(boss, 'balances')).items[1].free, 3)
    const totals = await pool.query(`SELECT l.id FROM genx.lots l
      WHERE l.company='INV' AND (SELECT coalesce(sum(delta),0) FROM genx.movements m WHERE m.company=l.company
        AND m.branch=l.branch AND m.lot=l.id) <> (SELECT count(*) FROM genx.units u
        WHERE u.company=l.company AND u.branch=l.branch AND u.lot=l.id AND u.location IN ('shop','depot'))`)
    assert.equal(totals.rowCount, 0)
    await assert.rejects(pool.query('TRUNCATE genx.movements'), /append only/)
  } finally {
    await new Promise<void>((done) => server.close(() => done()))
  }
}
