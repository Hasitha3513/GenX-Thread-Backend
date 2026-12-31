import type { Pool } from 'pg'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createApp } from '../src/http.ts'
import { bill, lineShare, type Tax } from '../src/pricing.ts'

export async function exerciseFinance(pool: Pool) {
  // Inventory fixture has already completed supplier receipts, holds and transfers here.
  const scope = ['INV', 'HQ']
  async function account(role: string, branch = 'HQ') {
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
    return { id, token }
  }
  const lead = await account('Manager'),
    clerk = await account('Accounts'),
    sales = await account('Sales'),
    buyer = await account('Customer'),
    remote = await account('Manager', 'B1'),
    inventory = await account('Inventory')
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
      user: typeof lead,
      path: string,
      status: number | number[] = 200,
      body?: object,
      key: string = randomUUID(),
    ) {
      const direct =
        path.startsWith('storefront/') || path.startsWith('approvals/') || path.startsWith('branches/')
      const res = await fetch(base + (direct ? '' : 'finance/') + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: 'Bearer ' + user.token,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify(body),
      })
      const data = await res.json()
      assert.ok(
        [status].flat().includes(res.status),
        path + ' ' + res.status + ' ' + JSON.stringify(data).slice(0, 180),
      )
      return { ...data, http: res.status }
    }
    await api(buyer, 'ledger', 403)
    await api(sales, 'settings', 403)
    const setup = await api(clerk, 'settings')
    assert.equal(setup.version, 0)
    const day = setup.today
    assert.ok(setup.rules.every((r: Tax) => !r.enabled))
    const rules: Tax[] = [
      { name: 'VAT', kind: 'Both', rate: 1800, base: 10000, enabled: true },
      { name: 'SSCL', kind: 'Levy', rate: 250, base: 5000, enabled: true },
    ]
    const sale = bill(303, rules, day, false, 2)
    assert.deepEqual([sale.tax, sale.levy, sale.grand], [54, 4, 355])
    assert.equal(bill(303, rules, day, true).levy, 0)
    const shares = (sum: number) =>
      [0, 1, 2].map((n) => lineShare([{ sku: 'ONE', qty: 3, price: 101 }], 'ONE', sum, n, 1))
    assert.deepEqual(shares(sale.discount), [1, 0, 1])
    assert.deepEqual(shares(sale.tax), [18, 18, 18])
    const setupRules = { version: 0, rules, marginBps: 0 }
    await api(clerk, 'policy', 403, setupRules)
    await api(lead, 'policy', 400, { ...setupRules, rules: [...rules, { ...rules[0], name: 'V A T' }] })
    await api(lead, 'policy', 400, { ...setupRules, tenders: { ...setup.tenders, receipts: ['Cheque'] } })
    await api(lead, 'policy', 200, setupRules)
    await api(lead, 'policy', 409, setupRules)
    assert.equal((await api(remote, 'settings')).version, 0)
    const party = buyer.id
    const dates = { starts: day, ends: day, version: 0 }
    const rate = await api(lead, 'rate', 200, { ...dates, party, kind: 'Dealer', discountBps: 1000 })
    await api(lead, 'rate', 409, { ...dates, id: rate.id, party, kind: 'Dealer', discountBps: 500 })
    await api(lead, 'rate', 200, { ...dates, kind: 'Offer', sku: 'T1', price: 4300 })
    await api(lead, 'rate', 200, { ...dates, party, kind: 'Contract', sku: 'T1', price: 4100 })
    assert.equal((await api(buyer, 'storefront/products/T1')).product.price, 4300)
    const basket = { lines: [{ sku: 'T1', qty: 3 }], party, freight: 200, discount: 2 }
    await api(sales, 'quote', 409, { ...basket, expectedTotal: 1 })
    await api(sales, 'quote', 400, { lines: [{ sku: 'T1', price: 1, qty: 3 }] })
    const q = await api(sales, 'quote', 201, basket, 'demo-quote')
    assert.equal(q.id, (await api(sales, 'quote', 201, basket, 'demo-quote')).id)
    await api(sales, 'quote', 409, { ...basket, freight: 300 }, 'demo-quote')
    assert.equal(q.lines[0].price, 4100)
    assert.equal(q.lines[0].source, 'Contract')
    assert.equal(q.tax, 2214)
    assert.equal(q.grand, 14712)
    assert.equal(q.levy, 154)
    assert.ok(q.approval)
    assert.ok(!('cost' in q.lines[0]))
    await api(remote, 'quotes?id=' + q.id, 404)
    await api(lead, 'terms', 200, { party, enabled: true, limit: 16000, days: 30, version: 0 })
    await api(sales, 'hold', 409, { id: q.id })
    await api(lead, 'approvals/review', 200, {
      id: q.approval,
      decision: 'Approved',
      note: 'Verified amount',
    })
    assert.equal((await api(sales, 'hold', 201, { id: q.id })).remaining, 1288)
    assert.equal((await api(sales, 'credit?party=' + party)).used, q.grand)
    await api(lead, 'release', 200, { id: q.id, note: 'Withdrawn' })
    const fresh = await Promise.all(
      [1, 2].map(() => api(sales, 'quote', 201, { party, lines: basket.lines })),
    )
    const race = await Promise.all(fresh.map((row) => api(sales, 'hold', [201, 409], { id: row.id })))
    assert.deepEqual(race.map((r) => r.http).sort(), [201, 409])
    const held = race.find((x) => x.http === 201)
    await pool.query(
      `UPDATE genx.credit_exposure SET due=current_date-2 WHERE company=$1 AND branch=$2
      AND estimate=$3`,
      [...scope, held.id],
    )
    assert.equal((await api(clerk, 'credit?party=' + party)).available, 0)
    await api(clerk, 'release', 200, { id: held.id, note: 'Cancelled' })
    const reviewed = await api(lead, 'policy', 200, { version: 1, rules: [], marginBps: 3000 })
    assert.equal(reviewed.version, 2)
    assert.equal((await api(sales, 'quotes?id=' + q.id)).snapshot.tax, 2214)
    const refunds = await Promise.all(
      [0, 1, 2].map((start) => api(sales, 'allocation', 200, { id: q.id, sku: 'T1', start, qty: 1 })),
    )
    assert.equal(
      refunds.reduce((sum, x) => sum + x.refund, 0),
      q.grand - 200,
    )
    await api(sales, 'allocation', 422, { id: q.id, sku: 'T1', start: 3, qty: 1 })
    const below = await api(sales, 'quote', 201, { lines: [{ sku: 'T2', qty: 500 }] })
    assert.equal(below.reason, 'Margin')
    const past = '2001-12-31'
    const pair = {
      date: past,
      debit: 'Operating expenses',
      credit: 'Accrued expenses',
      amount: 3000,
      note: 'Accrual',
    }
    await api(clerk, 'journal', 422, { ...pair, opening: true })
    const opening = await api(clerk, 'journal', 201, {
      ...pair,
      opening: true,
      debit: 'Equipment',
      credit: 'Owner equity',
    })
    await api(lead, 'review', 200, { id: opening.id, approve: true, note: 'Verified' })
    const journal = await api(clerk, 'journal', 201, pair)
    const decision = { id: journal.id, approve: true, note: 'Reviewed' }
    await api(clerk, 'review', 403, decision)
    const self = await api(lead, 'journal', 201, pair)
    await api(lead, 'review', 403, { ...decision, id: self.id })
    await api(lead, 'period', 200, { version: 0, through: past, note: 'Month close' })
    await api(lead, 'review', 409, decision)
    await api(clerk, 'journal', 409, pair)
    await api(lead, 'period', 200, { version: 1, through: null, note: 'Corrections authorized' })
    const approvals = await Promise.all([1, 2].map(() => api(lead, 'review', [200, 409], decision)))
    assert.deepEqual(approvals.map((a) => a.http).sort(), [200, 409])
    await api(lead, 'period', 200, { version: 2, through: past, yearEnd: true, note: 'Close prior year' })
    await api(lead, 'period', 409, { version: 3, through: null, note: 'Invalid reopening' })
    const trial = await api(clerk, 'trial?from=' + past + '&to=' + past)
    assert.equal(trial.net, '-3000')
    assert.equal(trial.debit, '6000')
    assert.equal(trial.balanced, true)
    const register = await api(clerk, 'tax-register')
    assert.equal(register.inputTax, 875)
    assert.ok((await api(clerk, 'ledger')).items.some((p: { source: string }) => p.source === 'Receipt'))
    assert.equal((await api(lead, 'trial')).balanced, true)
    const supplier = (await api(inventory, 'branches/HQ/suppliers')).items[0].id
    await api(lead, 'policy', 200, { version: 2, rules, marginBps: 0 })
    const draft = { supplier, lines: [{ sku: 'T1', price: 101, qty: 3 }] }
    await api(inventory, 'branches/HQ/purchases', 409, {
      ...draft,
      lines: [{ ...draft.lines[0], taxBps: 0 }],
    })
    const po = await api(inventory, 'branches/HQ/purchases', 201, draft)
    assert.equal(po.tax, 55)
    await api(lead, 'policy', 200, { version: 3, rules: [], marginBps: 0 })
    const path = 'branches/HQ/purchases/' + po.id + '/'
    await api(inventory, path + 'order', 200, { version: 1 })
    await api(inventory, path + 'receipts', 201, { version: 2, receipt: { T1: 3 } })
    assert.equal((await api(clerk, 'tax-register')).inputTax, 930)
    await api(lead, 'branches/HQ/opening', 201, {
      sku: 'T1',
      cost: 1000,
      qty: 4,
      place: 'shop',
      reason: 'Invoice fixture',
    })
    const checkout = {
      name: 'Test',
      phone: '077 000 0011',
      delivery: 'Pickup',
      method: 'Pay on pickup',
      lines: [{ id: 'T1', qty: 1, price: 4100 }],
      expectedTotal: 4100,
    }
    const preview = await api(buyer, 'preview', 200, { lines: [{ id: 'T1', qty: 1 }] })
    assert.equal(preview.grand, 4100)
    assert.ok(!('cost' in preview.lines[0]))
    await api(buyer, 'checkout', 409, { ...checkout, expectedTotal: 1 })
    await api(buyer, 'branches/OTHER/orders', 403, checkout)
    const order = await api(buyer, 'branches/HQ/orders', 201, checkout, 'pickup-order')
    assert.equal((await api(buyer, 'checkout', 201, checkout, 'pickup-order')).id, order.id)
    const ref = { id: order.id, version: 1 }
    await api(buyer, 'ready', 403, ref)
    await api(sales, 'invoice', 409, { ...ref, expectedTotal: 4100 })
    await api(sales, 'ready', 200, ref)
    await api(sales, 'cancel', 409, { ...ref, reason: 'Late' })
    const issue = { id: order.id, version: 2, expectedTotal: 4100 }
    await api(sales, 'invoice', 409, { ...issue, expectedTotal: 1 })
    const replies = await Promise.all([1, 2].map(() => api(sales, 'invoice', [201, 409], issue)))
    assert.deepEqual(replies.map((r) => r.http).sort(), [201, 409])
    const issued = replies.find((r) => r.http === 201)
    const document = (await api(buyer, 'invoices?id=' + issued.invoice)).document
    assert.equal(document.balance, 4100)
    assert.equal(document.branch, 'HQ')
    assert.ok(document.lines[0].size)
    const postings = await pool.query(
      "SELECT debit,credit,amount FROM genx.entries WHERE source='Invoice' AND ref=$1",
      [issued.invoice],
    )
    assert.equal(postings.rows.find((row) => row.credit === 'Sales').amount, '4100')
    assert.ok(postings.rows.some((row) => row.debit === 'Cost of sales' && row.credit === 'Inventory'))
    assert.equal(
      (
        await pool.query("SELECT count(*) AS n FROM genx.movements WHERE action='Sale' AND reference=$1", [
          issued.invoice,
        ])
      ).rows[0].n,
      '1',
    )
    assert.equal(document.lines[0].units.length, 1)
    assert.ok(!('cost' in document.lines[0]))
    await api(remote, 'invoices?id=' + issued.invoice, 404)
    await assert.rejects(pool.query('DELETE FROM genx.invoices'), /append only/)
    const quoted = await api(sales, 'quote', 201, { lines: [{ sku: 'T1', qty: 1 }], party })
    const counter = { quote: quoted.id, method: 'On account' }
    const saleOrder = await api(sales, 'order', 201, counter)
    await api(sales, 'order', 409, counter)
    await api(clerk, 'release', 409, { id: quoted.id, note: 'Invalid' })
    await api(sales, 'cancel', 200, { id: saleOrder.id, version: 1, reason: 'Withdrawn' })
    assert.equal((await api(clerk, 'credit?party=' + party)).used, 0)
    const creditOrder = await api(buyer, 'checkout', 201, checkout)
    await api(sales, 'ready', 200, { id: creditOrder.id, version: 1 })
    const creditPath = 'branches/HQ/orders/' + creditOrder.id + '/pickup-credit'
    const requestTerms = { version: 2, balance: 4100, reason: 'Fleet account' }
    await api(sales, creditPath, 403, requestTerms)
    await api(clerk, creditPath, 409, { ...requestTerms, balance: 4099 })
    const termsResult = await api(clerk, creditPath, 200, requestTerms)
    assert.equal(termsResult.originalMethod, checkout.method)
    const posted = await api(clerk, 'invoice', 201, { id: creditOrder.id, version: 3, expectedTotal: 4100 })
    assert.equal(posted.due, termsResult.dueDate)
    assert.equal((await api(clerk, 'credit?party=' + party)).used, 4100)
    const repeated = { ...checkout, lines: [...checkout.lines, ...checkout.lines], expectedTotal: 8200 }
    const heldOrder = await api(buyer, 'checkout', 201, repeated)
    assert.equal((await api(buyer, 'orders?id=' + heldOrder.id)).lines[0].qty, 2)
    await pool.query(
      "UPDATE genx.units SET expires_at=now()-interval '1 second' WHERE reservation=(SELECT reservation FROM genx.orders WHERE id=$1)",
      [heldOrder.id],
    )
    await api(sales, 'ready', 409, { id: heldOrder.id, version: 1 })
    await api(sales, 'cancel', 200, { id: heldOrder.id, version: 1, reason: 'Expired' })
    await api(lead, 'policy', 200, { version: 4, rules: [], marginBps: 9900 })
    const pending = await api(buyer, 'checkout', 201, checkout)
    assert.equal(pending.status, 'pending_review')
    const reviewOrder = { id: pending.id, version: 1 }
    await api(sales, 'ready', 409, reviewOrder)
    const request = await pool.query(
      'SELECT e.approval,(SELECT count(*) FROM genx.units WHERE reservation=o.reservation) AS held FROM genx.orders o JOIN genx.estimates e ON o.estimate=e.id WHERE o.id=$1',
      [pending.id],
    )
    assert.equal(request.rows[0].held, '0')
    await api(lead, 'approvals/review', 200, {
      id: request.rows[0].approval,
      decision: 'Approved',
      note: 'Clearance',
    })
    await api(sales, 'ready', 200, reviewOrder)
    await api(sales, 'cancel', 200, { id: pending.id, version: 2, reason: 'Cancelled' })
    const result = await api(clerk, 'trial')
    assert.equal(result.debit, result.credit)
    await assert.rejects(pool.query('DELETE FROM genx.entries'), /append only/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
