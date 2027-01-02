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
        path.startsWith('me/') ||
        path.startsWith('storefront/') ||
        path.startsWith('approvals/') ||
        path.startsWith('branches/')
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
      note: '=SUM(1,2) "posted"',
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
    const second = await account('Customer')
    const profile = {
      version: 0,
      contact: 'Test Member',
      phone: '077 000 0071',
      address: 'Lake Street',
      consent: true,
    }
    assert.equal((await api(buyer, 'me/profile')).version, 0)
    await api(buyer, 'saveProfile', 200, profile, 'own-profile')
    await api(buyer, 'saveProfile', 409, profile)
    await api(buyer, 'saveProfile', 400, { ...profile, party: second.id })
    assert.equal((await api(buyer, 'me/profile')).contact, profile.contact)
    assert.equal((await api(second, 'me/profile')).address, '')
    await api(buyer, 'me/rewards?party=' + second.id, 400)
    await api(buyer, 'me/statements?party=' + second.id, 400)
    await api(buyer, 'customers', 403)
    await api(buyer, 'rewardSettings', 403)
    await api(buyer, 'customerStatement?party=' + party, 403)
    assert.equal((await api(sales, 'customers?party=' + party)).items.length, 1)
    assert.equal((await api(remote, 'customers?party=' + party)).items.length, 0)
    const planResult = await api(lead, 'rewardSettings')
    assert.equal(planResult.plan.cap, 20)
    const promo = { party, points: 150, note: 'Opening offer', expires: day }
    await api(sales, 'awardPoints', 403, promo)
    await api(lead, 'awardPoints', 200, promo, 'opening-points')
    await api(lead, 'awardPoints', 200, promo, 'opening-points')
    assert.equal((await api(buyer, 'me/rewards')).balance, 150)
    assert.equal((await api(buyer, 'me/rewards')).lifetime, 0)
    await api(buyer, 'preview', 422, {
      lines: checkout.lines.map(({ id, qty }) => ({ id, qty })),
      redeem: 99,
    })
    const discounted = { ...checkout, redeem: 100, expectedTotal: 4000 }
    const parallel = await Promise.all([1, 2].map(() => api(buyer, 'checkout', [201, 422], discounted)))
    assert.deepEqual(parallel.map((r) => r.http).sort(), [201, 422])
    assert.equal((await api(buyer, 'me/rewards')).balance, 50)
    const cancellable = { id: parallel.find((r) => r.http === 201).id, version: 1, reason: 'Replace order' }
    await api(second, 'cancelOrder', 404, cancellable)
    await api(buyer, 'cancelOrder', 200, cancellable)
    await api(buyer, 'cancelOrder', 409, cancellable)
    assert.equal((await api(buyer, 'me/rewards')).balance, 150)
    await api(buyer, 'checkout', 409, { ...discounted, expectedTotal: 3999 })
    assert.equal((await api(buyer, 'me/rewards')).balance, 150)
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
    const pending = await api(buyer, 'checkout', 201, discounted)
    assert.equal(pending.status, 'pending_review')
    assert.equal((await api(buyer, 'me/rewards')).balance, 150)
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
    assert.equal((await api(buyer, 'me/rewards')).balance, 50)
    await api(sales, 'cancel', 200, { id: pending.id, version: 2, reason: 'Cancelled' })
    assert.equal((await api(buyer, 'me/rewards')).balance, 150)
    const receipt = { invoice: posted.invoice, amount: 1500, expectedAvailable: 4100, method: 'Cash' }
    await api(buyer, 'receipt', 403, receipt)
    await api(remote, 'receipt', 409, receipt)
    const payments = await Promise.all([1, 2].map(() => api(sales, 'receipt', [200, 409], receipt)))
    assert.deepEqual(payments.map((p) => p.http).sort(), [200, 409])
    assert.equal((await api(clerk, 'credit?party=' + party)).used, 2600)
    const cheque = {
      ...receipt,
      method: 'Cheque',
      amount: 2600,
      expectedAvailable: 2600,
      reference: 'CH-510',
    }
    const pendingCheque = await api(clerk, 'receipt', 200, cheque, 'cheque1')
    assert.equal((await api(clerk, 'receipt', 200, cheque, 'cheque1')).id, pendingCheque.id)
    assert.equal(pendingCheque.balance, 2600)
    assert.equal(pendingCheque.available, 0)
    assert.equal((await api(clerk, 'credit?party=' + party)).available, 0)
    await api(clerk, 'receipt', 409, { ...cheque, amount: 2500 }, 'cheque1')
    await api(buyer, 'balances?party=' + lead.id, 403)
    await api(buyer, 'statement', 403)
    await api(sales, 'receipt', 403, cheque)
    await api(sales, 'receipt', 409, { ...receipt, expectedAvailable: 2600 })
    assert.equal((await api(buyer, 'me/rewards')).lifetime, 0)
    const clear = { id: pendingCheque.id, version: 1, decision: 'Clear', note: 'Bank confirmed' }
    await api(clerk, 'settle', 403, clear)
    assert.equal((await api(lead, 'settle', 200, clear)).balance, 0)
    assert.equal((await api(buyer, 'me/rewards')).lifetime, 41)
    await api(lead, 'settle', 409, clear)
    assert.equal((await api(clerk, 'credit?party=' + party)).used, 0)
    assert.equal((await api(buyer, 'invoices?id=' + posted.invoice)).balance, 0)
    await api(lead, 'settle', 200, { ...clear, version: 2, decision: 'Reverse', note: 'Bank correction' })
    assert.equal((await api(clerk, 'credit?party=' + party)).used, 2600)
    assert.equal((await api(buyer, 'me/rewards')).lifetime, 0)
    const transfer = { ...cheque, method: 'Bank transfer', reference: 'TX-12' }
    await api(clerk, 'receipt', 200, transfer)
    await api(clerk, 'receipt', 409, { ...transfer, invoice: issued.invoice, expectedAvailable: 4100 })
    assert.equal((await api(buyer, 'balances?invoice=' + posted.invoice)).items[0].balance, 0)
    assert.equal((await api(remote, 'payments?invoice=' + posted.invoice)).items.length, 0)
    assert.equal((await api(buyer, 'payments?invoice=' + posted.invoice)).items.length, 3)
    const returned = await api(clerk, 'receipt', 200, {
      ...cheque,
      invoice: issued.invoice,
      expectedAvailable: 4100,
      reference: 'CH-512',
    })
    await api(lead, 'settle', 200, { ...clear, id: returned.id, decision: 'Return' })
    assert.equal((await api(buyer, 'invoices?id=' + issued.invoice)).available, 4100)
    const courier = await account('Agent')
    const alternate = await account('Agent')
    const directory = (await api(lead, 'me/access')).workflows.agents
    assert.deepEqual(
      directory.map((a: { id: string }) => a.id).sort(),
      [courier.id, alternate.id].sort(),
    )
    assert.deepEqual((await api(courier, 'me/access')).workflows.agents, [])
    assert.deepEqual((await api(remote, 'me/access')).workflows.agents, [])
    await api(lead, 'policy', 200, { version: 5, rules: [], marginBps: 0 })
    await api(lead, 'branches/HQ/opening', 201, {
      sku: 'T1',
      cost: 1000,
      qty: 2,
      place: 'shop',
      reason: 'Dispatch fixture',
    })
    const shipment = await api(buyer, 'checkout', 201, {
      ...repeated,
      delivery: 'Delivery',
      method: 'Pay on delivery',
      address: 'Test Road',
    })
    const stopId = shipment.id
    const assignment = { id: stopId, version: 0, agent: courier.id, area: 'Central', capacity: 1 }
    await api(courier, 'assign', 403, assignment)
    assert.ok((await api(lead, 'dispatchQueue')).items.some((r: { id: string }) => r.id === stopId))
    await api(lead, 'assign', 200, assignment)
    assert.equal((await api(courier, 'me/stops')).items[0].id, stopId)
    await api(courier, 'deliveryHistory?id=' + stopId, 403)
    assert.equal((await api(alternate, 'stops')).items.length, 0)
    const stopPath = 'stops?id=' + stopId
    await api(alternate, stopPath, 404)
    await api(courier, 'invoices', 403)
    assert.equal((await api(courier, stopPath)).address, 'Test Road')
    const visit = (v: number) => ({ id: stopId, version: v })
    await api(courier, 'dispatch', 409, visit(1))
    await api(courier, 'accept', 200, visit(1))
    await api(courier, 'prepare', 200, visit(2))
    await api(courier, 'dispatch', 200, visit(3))
    await api(lead, 'assign', 409, { ...assignment, version: 4, agent: alternate.id })
    await api(courier, 'failDelivery', 200, { ...visit(4), reason: 'Customer away' })
    await api(courier, 'dispatch', 200, visit(5))
    assert.equal((await api(buyer, 'orders?id=' + stopId)).route, 'En route')
    const proof = { signature: 'Received by buyer' }
    await api(courier, 'deliver', 409, { ...visit(6), ...proof, collected: 8200 })
    await api(courier, 'partial', 422, { ...visit(6), ...proof, sku: 'T1', qty: 2 })
    await api(courier, 'partial', 200, { ...visit(6), ...proof, sku: 'T1', qty: 1 })
    assert.equal((await api(courier, stopPath)).lines[0].remaining, 1)
    await api(courier, 'dispatch', 200, visit(7))
    const drop = { ...visit(8), ...proof, collected: 8200 }
    await api(courier, 'deliver', 409, { ...drop, collected: 8199 })
    await api(alternate, 'deliver', 404, drop)
    await api(courier, 'deliver', 200, drop, 'cod-sync')
    await api(courier, 'deliver', 200, drop, 'cod-sync')
    await api(courier, 'deliver', 409, drop)
    assert.equal((await api(clerk, 'cash')).expected, 1500)
    const outstanding = await api(clerk, 'settlements')
    assert.equal(outstanding.items[0].amount, 8200)
    assert.equal(outstanding.items[0].remitted, null)
    const log = await api(lead, 'deliveryHistory?id=' + stopId)
    assert.equal(log.items.length, 9)
    assert.equal(log.items[4].detail.reason, 'Customer away')
    assert.equal((await api(courier, stopPath)).phone, null)
    const deliveredOrder = await api(buyer, 'orders?id=' + stopId)
    assert.equal(deliveredOrder.route, 'Delivered')
    assert.equal(deliveredOrder.balance, 0)
    const collectedPayments = await api(clerk, 'payments?invoice=' + deliveredOrder.invoice)
    assert.equal(collectedPayments.items.length, 1)
    await api(lead, 'settle', 409, {
      id: collectedPayments.items[0].id,
      decision: 'Reverse',
      version: 1,
      note: 'Test reversal',
    })
    const month = day.slice(0, 7)
    const plan = { agent: courier.id, month }
    await api(lead, 'agentPlan', 200, { ...plan, target: 8000, rateBps: 200, bonus: 100, version: 0 })
    const summary = 'earnings?month=' + month + '&agent=' + courier.id
    assert.equal((await api(courier, summary)).balance, 0)
    await api(alternate, summary, 403)
    await api(clerk, 'remit', 409, { ...visit(9), amount: 8100 })
    await api(clerk, 'remit', 200, { ...visit(9), amount: 8200 })
    await api(clerk, 'remit', 409, { ...visit(9), amount: 8200 })
    assert.equal((await api(courier, summary)).balance, 264)
    await api(sales, summary, 403)
    await api(clerk, 'agentPayout', 409, { ...plan, amount: 263 })
    const races = await Promise.all(
      [1, 2].map(() => api(clerk, 'agentPayout', [200, 409], { ...plan, amount: 264 })),
    )
    assert.deepEqual(races.map((record) => record.http).sort(), [200, 409])
    assert.equal((await api(clerk, 'settlements')).payouts[0].amount, 264)
    assert.equal((await api(courier, summary)).balance, 0)
    await api(clerk, 'agentPayout', 409, { ...plan, amount: 264 })
    const cash = await api(clerk, 'cash')
    assert.equal(
      (
        await pool.query(
          "SELECT sum(CASE WHEN debit='Agent cash' THEN amount WHEN credit='Agent cash' THEN -amount ELSE 0 END) AS custody FROM genx.entries WHERE company='INV' AND branch='HQ'",
        )
      ).rows[0].custody,
      '0',
    )
    assert.equal(cash.expected, 9436)
    await api(clerk, 'closeCash', 409, { day: cash.day, counted: 1499 })
    await api(clerk, 'closeCash', 200, { day: cash.day, counted: 9436 })
    await api(sales, 'receipt', 409, { ...receipt, invoice: issued.invoice })
    await assert.rejects(pool.query('DELETE FROM genx.payment_events'), /append only/)
    const supplierBalance = await api(clerk, 'payables?purchase=' + po.id)
    assert.equal(supplierBalance.items[0].balance, 358)
    const supplierPayment = {
      purchase: po.id,
      expectedAvailable: 358,
      amount: 358,
      method: 'Bank transfer',
      reference: 'PO-BT101',
    }
    await api(sales, 'payout', 403, supplierPayment)
    const paidSupplier = await api(clerk, 'payout', 200, supplierPayment)
    assert.equal(paidSupplier.balance, 0)
    await api(clerk, 'payout', 409, { ...supplierPayment, reference: 'PO-BT102' })
    await api(lead, 'settle', 200, {
      id: paidSupplier.id,
      version: 1,
      decision: 'Reverse',
      note: 'Correction',
    })
    assert.equal((await api(clerk, 'payables?purchase=' + po.id)).items[0].balance, 358)
    const journey = 'paymentHistory?id=' + pendingCheque.id
    await api(buyer, journey, 403)
    await api(remote, journey, 404)
    const history = await api(clerk, journey)
    assert.deepEqual(
      history.items.map((e: { state: string }) => e.state),
      ['Pending', 'Cleared', 'Reversed'],
    )
    assert.equal((await api(clerk, 'payments?purchase=' + po.id)).items.length, 1)
    await api(buyer, 'payments?purchase=' + po.id, 400)
    const daily = await api(clerk, 'statement')
    assert.equal(
      daily.items.find((row: { method: string; state: string }) => row.method === 'Cash').receipts,
      '9700',
    )
    assert.equal(
      daily.items.find(
        (row: { method: string; state: string }) => row.method === 'Cheque' && row.state === 'Returned',
      ).count,
      1,
    )
    const paymentRows = await api(clerk, 'payments')
    assert.ok(paymentRows.items.some((item: { purchase: string | null }) => item.purchase === po.id))
    assert.ok(
      (await api(buyer, 'payments')).items.every(
        (item: { reference: string | null; purchase: string | null }) => !item.reference && !item.purchase,
      ),
    )
    const requests = 'branches/HQ/invoices/' + issued.invoice + '/returns'
    const returnBasket = { sku: 'T1', qty: 1, reason: 'Size mismatch', version: issued.version }
    await api(buyer, requests, 403, returnBasket)
    await api(remote, requests, 403, returnBasket)
    await api(sales, requests, 422, { ...returnBasket, qty: 2 })
    const firstRequest = await api(lead, requests, 201, returnBasket)
    const declined = 'branches/HQ/returns/' + firstRequest.id + '/decision'
    await api(lead, declined, 403, { approve: false, version: 1 })
    const requestedReturn = await api(sales, 'requestReturn', 201, {
      ...returnBasket,
      id: posted.invoice,
      version: posted.version,
    })
    const route = 'branches/HQ/returns/' + requestedReturn.id + '/decision'
    const accept = { approve: true, version: 1, restock: false }
    await api(sales, route, 403, accept)
    await api(remote, 'returns?id=' + requestedReturn.id, 404)
    await api(lead, route, 422, { ...accept, serials: ['BAD-ONE'] })
    const issuedUnit = (await api(buyer, 'invoices?id=' + posted.invoice)).document.lines[0].units[0]
    const serials = issuedUnit.serial ? [issuedUnit.serial.toLowerCase()] : []
    const approval = { ...accept, serials, untagged: 1 - serials.length }
    const decisions = await Promise.all([1, 2].map(() => api(lead, route, [200, 409], approval)))
    assert.deepEqual(decisions.map((r) => r.http).sort(), [200, 409])
    const completed = decisions.find((r) => r.http === 200)
    assert.equal(completed.refund, 4100)
    assert.equal(completed.credit, 0)
    const inspected = await api(buyer, 'returns?id=' + requestedReturn.id)
    assert.equal(inspected.details.cost, undefined)
    assert.equal(
      (await pool.query('SELECT held FROM genx.lots WHERE id=$1', [completed.allocations[0].target])).rows[0]
        .held,
      true,
    )
    await api(lead, 'settle', 409, {
      id: (await api(clerk, 'payments?invoice=' + posted.invoice)).items.find(
        (r: { method: string }) => r.method === 'Bank transfer',
      ).id,
      version: 1,
      decision: 'Reverse',
      note: 'Already refunded',
    })
    const payout = {
      id: requestedReturn.id,
      version: 2,
      amount: 4100,
      method: 'Bank transfer',
      reference: 'RET-451',
    }
    await api(sales, 'refund', 403, payout)
    await api(clerk, 'refund', 409, { ...payout, amount: 1 })
    const paidReturn = await api(clerk, 'refund', 201, payout, 'refund-ok')
    assert.equal((await api(clerk, 'refund', 201, payout, 'refund-ok')).payment, paidReturn.payment)
    await api(clerk, 'refund', 409, payout)
    await api(sales, requests, 422, returnBasket)
    const rejection = await api(lead, 'returns?id=' + firstRequest.id)
    assert.equal(rejection.status, 'pending')

    assert.equal((await api(buyer, 'me/orders/' + order.id)).invoice, issued.invoice)
    await api(second, 'me/orders/' + order.id, 404)
    await api(second, 'me/invoices/' + issued.invoice, 404)
    await api(buyer, 'me/orders/' + order.id + '?id=' + order.id, 400)
    const ownedQuote = await api(buyer, 'me/quotes/' + quoted.id)
    assert.equal(ownedQuote.lines[0].price, 4100)
    assert.ok(!('cost' in ownedQuote.lines[0]))
    await api(second, 'me/quotes/' + quoted.id, 404)
    await api(lead, 'me/orders', 403)
    const ticket = { order: order.id, kind: 'Billing', message: 'Please verify the invoice.' }
    await api(second, 'contactShop', 409, ticket)
    const ticketRow = await api(buyer, 'contactShop', 200, ticket)
    await api(buyer, 'contactShop', 409, ticket)
    await api(second, 'me/requests?id=' + ticketRow.id, 404)
    const answer = { id: ticketRow.id, version: 1, reply: 'Invoice verified' }
    await api(buyer, 'replyRequest', 403, answer)
    await api(sales, 'replyRequest', 200, answer)
    await api(sales, 'replyRequest', 409, answer)
    assert.equal((await api(buyer, 'me/requests?id=' + ticketRow.id)).reply, answer.reply)
    assert.equal((await api(buyer, 'me/statements')).closing, 4100)
    assert.equal((await api(second, 'me/statements')).closing, 0)
    const report = await api(clerk, 'customerStatement?party=' + party)
    assert.equal(report.debit - report.credit, 4100)
    const summaryBefore = await api(buyer, 'me/rewards')
    assert.equal(summaryBefore.lifetime, 82)
    assert.equal(summaryBefore.balance, 232)
    const updatedPlan = {
      version: 0,
      plan: { ...planResult.plan, silver: 80, gold: 100 },
      statements: { ...planResult.statements, customer: false },
    }
    await api(lead, 'rewardPlan', 200, updatedPlan)
    await api(lead, 'rewardPlan', 409, updatedPlan)
    await api(buyer, 'me/statements', 403)
    assert.equal((await api(buyer, 'me/rewards')).tier, 'Silver')
    assert.equal((await api(second, 'me/rewards')).balance, 0)
    const goldPromo = {
      ...updatedPlan,
      version: 1,
      plan: { ...updatedPlan.plan, silver: 10, gold: 80 },
      statements: planResult.statements,
    }
    await api(lead, 'rewardPlan', 200, goldPromo)
    const goldWallet = await api(buyer, 'me/rewards')
    assert.equal(goldWallet.tier, 'Gold')
    assert.equal(goldWallet.free, true)
    const freightQuote = await api(sales, 'quote', 201, {
      party,
      freight: 150,
      lines: [{ sku: 'T1', qty: 1 }],
    })
    assert.equal(freightQuote.freight, 0)
    assert.equal(freightQuote.grand, 4100)
    assert.equal((await api(buyer, 'me/quotes?id=' + freightQuote.id)).total, 4100)
    const result = await api(clerk, 'trial')
    const net = await pool.query(
      "SELECT sum(CASE WHEN debit='Receivables' THEN amount WHEN credit='Receivables' THEN -amount ELSE 0 END)::text AS due FROM genx.entries WHERE company='INV' AND branch='HQ'",
    )
    assert.equal(net.rows[0].due, '4100')
    {
      const hrUser = await account('HR')
      const worker = await account('Employee')
      const outsider = await account('Employee')
      const note = 'Payroll test'
      const method = 'Bank transfer'
      const runs = 'branches/HQ/payroll/runs'
      const period = month
      const job = {
        code: 'EMP1',
        name: 'Worker',
        joined: period + '-01',
        from: period,
        login: worker.id,
        department: 'Store',
        site: 'HQ',
        title: 'Assistant',
        contract: 'Permanent',
        basis: 'Monthly',
        salary: 100000,
        rate: 500,
        standard: 8,
        allowance: 5000,
        roster: 'Day',
        note,
      }
      await api(sales, 'saveEmployment', 403, job)
      const employee = (await api(hrUser, 'saveEmployment', 200, job)).id
      await api(remote, 'employees?id=' + employee, 404)
      await api(outsider, 'me/employment', 403)
      await api(worker, 'me/employment')
      const request = await api(worker, 'applyLeave', 200, {
        start: day,
        end: day,
        leaveType: 'Annual',
        reason: note,
      })
      await api(hrUser, 'decideLeave', 200, { id: request.id, version: 1, decision: 'Rejected', note })
      const shift = {
        employee,
        shift: day,
        status: 'Present',
        start: '08:00',
        end: '18:00',
        pause: 60,
        commission: 1000,
      }
      await api(hrUser, 'markShift', 200, shift)
      await api(hrUser, 'markShift', 409, shift)
      await api(clerk, 'staffLoan', 200, {
        employee,
        start: period,
        amount: 12000,
        installment: 5000,
        purpose: 'Staff loan',
        note,
        method,
        reference: 'LOAN01',
      })
      for (const [component, amount] of [
        ['Bonus', 4000],
        ['APIT', 1500],
        ['Deduction', 300],
      ])
        await api(clerk, 'payItem', 200, { employee, period, component, amount, note })
      const components = 'payItems?period=' + period + '&employee=' + employee
      assert.deepEqual((await api(remote, components)).items, [])
      const items = (await api(clerk, components)).items
      assert.equal(items.length, 3)
      assert.ok(items.every((item: {version:number;employee:string})=>item.employee===employee && item.version===1))
      await api(worker, components, 403)
      await api(clerk, components + '&branch=HQ', 400)
      const draft = { period, employees: [employee], confirm: true, note }
      await api(remote, runs, 403, draft)
      await api(clerk, runs, 400, { ...draft, employees: [employee, employee] })
      const rejectedRun = await api(lead, runs, 201, draft)
      const rejectPath = runs + '/' + rejectedRun.id + '/review'
      const reject = { version: 1, decision: 'Rejected', note }
      await api(lead, rejectPath, 403, reject)
      const secondManager = await account('Manager')
      await api(secondManager, rejectPath, 200, reject)
      assert.equal((await api(worker, 'me/payslips')).items.length, 0)
      const prepared = await api(clerk, runs, 201, draft)
      const path = runs + '/' + prepared.id
      const line = prepared.lines[0]
      assert.equal(line.staffEPF, 8480)
      assert.equal(line.employerEPF, 12720)
      assert.equal(line.employerETF, 3180)
      assert.equal(line.overtime, 500)
      assert.equal(line.gross, 110500)
      assert.equal(line.cost, 126400)
      assert.equal(line.net, 95220)
      await api(clerk, runs, 409, draft)
      await api(hrUser, 'payItem', 409, { employee, period, component: 'Bonus', amount: 1, note })
      await api(lead, 'period', 409, { version: 3, through: period + '-01', note })
      await api(hrUser, 'exitEmployee', 409, { id: employee, version: 1, exit: day, note })
      const review = { version: 1, decision: 'Approved', note }
      await api(clerk, path + '/review', 403, review)
      await api(lead, path + '/review', 200, review)
      const pay = { version: 2, method, reference: 'SAL01', expectedNet: 95220 }
      await api(lead, path + '/pay', 403, pay)
      const pair = await Promise.all([1, 2].map(() => api(clerk, path + '/pay', [200, 409], pay)))
      assert.equal(pair.filter((r) => r.version === 3).length, 1)
      assert.equal((await api(clerk, path)).status, 'Paid')
      assert.equal((await api(worker, 'me/payslips')).items.length, 1)
      await api(worker, 'me/payslips/' + line.id)
      await api(outsider, 'me/payslips/' + line.id, 403)
      const dues = await api(clerk, 'liabilities?period=' + period + '&fund=EPF')
      assert.equal(dues.amount, 21200)
      const remit = {
        period,
        fund: 'EPF',
        payments: dues.payments,
        amount: dues.amount,
        method,
        reference: 'EPF01',
        note,
      }
      await api(clerk, 'remitPayroll', 200, remit)
      await api(clerk, 'remitPayroll', 409, remit)
      assert.equal((await api(clerk, 'advances?employee=' + employee)).items[0].balance, 7000)
      const extra = await api(hrUser, 'saveEmployment', 200, { ...job, code: 'EMP2', login: outsider.id })
      await api(outsider, 'me/employment')
      await api(outsider, 'me/payslips/' + line.id, 404)
      const absence = await api(outsider, 'applyLeave', 200, {
        start: day,
        end: day,
        leaveType: 'Annual',
        reason: note,
      })
      const approve = { id: absence.id, version: 1, decision: 'Approved', note }
      await api(hrUser, 'decideLeave', 200, approve)
      await api(hrUser, 'decideLeave', 409, approve)
      assert.equal(
        (await api(hrUser, 'attendance?employee=' + extra.id + '&period=' + period)).items[0].status,
        'Leave',
      )
      await api(hrUser, 'cancelLeave', 200, { id: absence.id, version: 2, note })
      assert.equal(
        (await api(hrUser, 'attendance?employee=' + extra.id + '&period=' + period)).items.length,
        0,
      )
      await api(hrUser, 'exitEmployee', 200, { id: extra.id, version: 1, exit: day, note })
      await api(outsider, 'me/employment', 401)
    }
    {
      const reports = 'branches/HQ/reports'
      const requestReport = (user: typeof lead, query: string, status = 200) =>
        api(user, reports + '?' + query, status)
      for (const type of [
        'credits',
        'settlements',
        'petty',
        'income',
        'agents',
        'sales',
        'tyres',
        'customers',
        'cash',
        'expenses',
        'receivables',
        'payables',
        'stock',
        'batches',
        'reorder',
        'purchases',
        'quotes',
        'returns',
        'movements',
        'ledger',
        'trial',
        'cheques',
        'rewards',
        'taxes',
      ]) {
        const view = await requestReport(lead, 'type=' + type)
        assert.ok(Array.isArray(view.items), type)
        assert.equal(view.type, type)
      }
      const pnl = await requestReport(lead, 'type=income')
      const current = await api(lead, 'trial')
      assert.equal(String(pnl.totals.profit), current.net)
      const ledger = await requestReport(lead, 'type=trial')
      assert.equal(String(ledger.totals.debit), String(current.debit))
      assert.equal(ledger.totals.net, 0)
      await requestReport(lead, 'type=statement', 400)
      await requestReport(lead, 'type=ledger&party=' + party, 400)
      const statementQuery = 'type=statement&party=' + party
      const statementGrid = await requestReport(lead, statementQuery)
      assert.equal(statementGrid.items[0].kind, 'Opening')
      assert.equal(statementGrid.totals.debit - statementGrid.totals.credit, 4100)
      assert.equal(statementGrid.items.at(-1).balance, 4100)
      const grid = await requestReport(lead, 'type=sales&limit=1&sort=gross&direction=desc')
      assert.equal(grid.items.length, 1)
      assert.ok(grid.count > 1)
      assert.equal(grid.nextOffset, 1)
      const more = await requestReport(
        lead,
        'type=sales&limit=1&sort=gross&direction=desc&offset=1&snapshot=' + grid.snapshot,
      )
      assert.notEqual(grid.items[0].id, more.items[0].id)
      assert.equal(grid.totals.gross, more.totals.gross)
      const lotView = await requestReport(lead, 'type=batches')
      const stockView = await requestReport(lead, 'type=stock')
      assert.equal(stockView.totals.value, lotView.totals.value)
      const byItem = await requestReport(lead, 'type=tyres')
      assert.equal(byItem.totals.margin, byItem.totals.revenue - byItem.totals.cost)
      assert.ok(byItem.totals.cost > 0)
      const dueReport = await requestReport(lead, 'type=receivables')
      assert.equal(dueReport.totals.outstanding, 4100)
      const isolated = await api(remote, 'branches/B1/reports?type=sales')
      assert.equal(isolated.items.length, 0)
      assert.equal(isolated.totals.gross, 0)

      const one = grid.items[0]
      const chosen = 'type=sales&columns=id,gross&id=' + one.id
      const preview = await requestReport(lead, chosen)
      assert.deepEqual(preview.items, [{ id: one.id, gross: one.gross }])
      assert.deepEqual(preview.totals, { gross: one.gross })
      await requestReport(buyer, 'type=sales', 403)
      await requestReport(remote, 'type=sales', 403)
      await requestReport(lead, 'type=sales&type=ledger', 400)
      await requestReport(lead, 'type=stock&from=' + day, 400)
      await requestReport(lead, 'type=ledger&columns=id,password', 400)
      await requestReport(lead, 'type=quotes&sort=__proto__', 400)
      await requestReport(lead, 'type=receivables&from=2025-02-30', 400)
      await requestReport(lead, 'type=ledger&from=' + day + '&to=2000-01-01', 400)
      await requestReport(lead, 'type=stock&snapshot=' + 'f'.repeat(64), 409)
      const download = (user: typeof lead, q: string) =>
        fetch(base + reports + '.csv?' + q, { headers: { Authorization: 'Bearer ' + user.token } })
      await requestReport(lead, chosen)
      const mismatched = await download(lead, 'type=sales&snapshot=' + preview.snapshot)
      assert.equal(mismatched.status, 409)
      const changedFields = await download(lead, chosen.replace('id,gross','id') + '&snapshot=' + preview.snapshot)
      assert.equal(changedFields.status, 409)
      const csvResponse = await download(lead, chosen + '&snapshot=' + preview.snapshot)
      assert.equal(csvResponse.status, 200)
      assert.match(csvResponse.headers.get('content-type')!, /^text\/csv/)
      assert.match(csvResponse.headers.get('content-disposition')!, /^attachment/)
      assert.equal(csvResponse.headers.get('cache-control'), 'no-store')
      const [header, detail, total] = (await csvResponse.text()).trim().split('\r\n')
      assert.ok(header!.endsWith('"id","gross"'))
      assert.ok(detail!.includes(preview.snapshotAt))
      assert.ok(detail!.endsWith('"' + one.id + '",' + one.gross))
      assert.ok(total!.endsWith('"total","",' + one.gross))
      assert.equal((await download(lead, 'type=sales&id=' + randomUUID())).status, 403)
      assert.equal((await download(remote, chosen)).status, 403)
      assert.equal((await download(buyer, chosen)).status, 403)
      assert.equal((await download(lead, 'type=sales&limit=1')).status, 400)
      await requestReport(lead, 'type=sales&scope=selected', 400)
      await requestReport(lead, chosen + '&scope=all', 400)
      await requestReport(lead, 'type=ledger&q=%00', 400)
      assert.equal((await download(remote, 'type=sales&snapshot=' + preview.snapshot)).status, 403)
      const all = await download(
        lead,
        'type=sales&scope=all&sort=gross&direction=desc&snapshot=' + grid.snapshot,
      )
      assert.equal(all.status, 200)
      const allLines = (await all.text()).trim().split('\r\n')
      assert.equal(allLines.length, grid.count + 2)
      assert.ok(allLines.at(-1)!.endsWith(',' + grid.totals.gross))
      const scoped = await requestReport(
        lead,
        'type=ledger&from=' + past + '&to=' + past + '&q=SUM%281%2C2%29',
      )
      assert.ok(scoped.items.length > 0 && scoped.items.every((row: { date: string }) => row.date === past))
      const oldQuotes = await requestReport(lead, 'type=quotes')
      await api(sales, 'quote', 201, { party, lines: [{ sku: 'T1', qty: 1 }] })
      assert.equal((await download(lead, 'type=quotes&snapshot=' + oldQuotes.snapshot)).status, 409)
      const guarded = await download(lead, 'type=ledger&columns=note,amount&q=SUM%281%2C2%29')
      assert.equal(guarded.status, 200)
      assert.ok((await guarded.text()).includes(String.fromCharCode(34, 39) + '=SUM(1,2) ""posted""'))
      const restricted = await account('Manager')
      const permittedGrid = await requestReport(restricted, 'type=ledger')
      await pool.query("UPDATE genx.memberships SET denied=ARRAY['exportReports'] WHERE account=$1", [
        restricted.id,
      ])
      assert.equal((await download(restricted, 'type=ledger&snapshot=' + permittedGrid.snapshot)).status, 403)
      await pool.query("UPDATE genx.memberships SET denied=ARRAY['financeRead'] WHERE account=$1", [
        restricted.id,
      ])
      await requestReport(restricted, 'type=ledger', 403)
      assert.equal((await download(restricted, 'type=ledger')).status, 403)
      const logged = await pool.query(
        "SELECT details FROM genx.audit WHERE actor=$1 AND action='report_export' AND target='sales'",
        [lead.id],
      )
      assert.equal(logged.rowCount, 2)
      const details = logged.rows.map((r) => r.details)
      assert.equal(details.find((r) => r.scope === 'selected').count, 1)
      assert.equal(details.find((r) => r.scope === 'all').count, grid.count)
    }
    assert.equal(result.debit, result.credit)
    await assert.rejects(pool.query('DELETE FROM genx.entries'), /append only/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}
