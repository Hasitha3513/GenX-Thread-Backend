import { deliveryInputs, deliveryReport, deliver } from './delivery.ts'
import { returnInputs, handleReturn, listReturns, returnPath } from './returns.ts'
import { paymentInputs, pay, paymentReport } from './payments.ts'
import type { IncomingMessage } from 'node:http'
import { orderPath, salesInputs, sell, documents } from './sales.ts'
import { z } from 'zod'
import { readJson } from './request.ts'
import { ensure, type Context } from './stock.ts'
import { availableCredit, commercial, commercialInputs } from './quotes.ts'
import { bookInputs, books, changeBooks, manualAccounts, settings } from './books.ts'

const writes = {
  ...commercialInputs,
  ...bookInputs,
  ...salesInputs,
  ...paymentInputs,
  ...returnInputs,
  ...deliveryInputs,
}
const grants: Record<keyof typeof writes, string> = {
  payout: 'settlePayment',
  receipt: 'receivePayment',
  settle: 'settlePayment',
  closeCash: 'settlePayment',
  assign: 'assignAgent',
  accept: 'runStop',
  prepare: 'runStop',
  dispatch: 'runStop',
  partial: 'runStop',
  failDelivery: 'runStop',
  deliver: 'runStop',
  remit: 'agentBooks',
  agentPlan: 'agentBooks',
  agentPayout: 'agentBooks',
  requestReturn: 'requestReturn',
  resolveReturn: 'resolveReturn',
  refund: 'makeRefund',
  pickupCredit: 'setCredit',
  preview: 'checkout',
  checkout: 'checkout',
  order: 'quotePrice',
  ready: 'quotePrice',
  cancel: 'quotePrice',
  invoice: 'issueInvoice',
  policy: 'setPricing',
  rate: 'setPricing',
  period: 'lockBooks',
  terms: 'setCredit',
  journal: 'makeJournal',
  review: 'checkJournal',
  quote: 'quotePrice',
  allocation: 'quotePrice',
  hold: 'holdCredit',
  release: 'setCredit',
}
const reads = new Map([
  ['paymentHistory', 'financeRead'],
  ['statement', 'financeRead'],
  ['payables', 'financeRead'],
  ['payments', 'viewPayments'],
  ['balances', 'viewPayments'],
  ['dispatchQueue', 'assignAgent'],
  ['deliveryHistory', 'assignAgent'],
  ['settlements', 'agentBooks'],
  ['stops', 'viewStops'],
  ['earnings', 'viewStops'],
  ['cash', 'financeRead'],
  ['returns', 'viewSales'],
  ['orders', 'viewSales'],
  ['invoices', 'viewSales'],
  ['settings', 'financeRead'],
  ['ledger', 'financeRead'],
  ['trial', 'financeRead'],
  ['journals', 'financeRead'],
  ['tax-register', 'financeRead'],
  ['rates', 'setPricing'],
  ['credit', 'creditRead'],
  ['quotes', 'quotePrice'],
  ['exposures', 'financeRead'],
])
const prefix = '/api/v1/finance/'
export const financeRoutes = new Map<string, string>()
financeRoutes.set('/api/v1/me/stops', 'GET')
for (const name of reads.keys()) financeRoutes.set(prefix + name, 'GET')
for (const name of Object.keys(writes)) financeRoutes.set(prefix + name, 'POST')

type Audit = (action: string, target: string, details: object) => Promise<void>
export async function financeInput(name: string, req: IncomingMessage) {
  const query = new URLSearchParams(req.url?.split('?')[1])
  if (reads.has(name)) return { name, query, grant: reads.get(name)!, write: null }
  const op = name as keyof typeof writes
  const schema = writes[op]
  const path = returnPath(req.url ?? '') ?? orderPath(req.url ?? '')
  const fields = Object.keys(schema.shape).filter((key) => !path?.id || key !== 'id')
  const body = await readJson(req, fields)
  const parsed = schema.safeParse(path?.id ? { ...body, id: path.id } : body)
  ensure(parsed.success, 'BAD_FINANCE_DATA', 400)
  ensure(!query.size, 'UNEXPECTED_QUERY', 400)
  const key = req.headers['idempotency-key']
  if (name !== 'allocation' && name !== 'preview')
    ensure(typeof key === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(key), 'IDEMPOTENCY_KEY_REQUIRED', 400)
  return { name, query, grant: grants[op], write: { data: parsed.data, key } }
}

export async function finance(ctx: Context, req: Awaited<ReturnType<typeof financeInput>>, audit: Audit) {
  const { db, scope, actor, role } = ctx
  const { name, query, write } = req
  if (!write) {
    if (['stops', 'earnings', 'dispatchQueue', 'deliveryHistory', 'settlements'].includes(name))
      return deliveryReport(ctx, name, query)
    if (name === 'returns') return listReturns(ctx, query)
    if (['payments', 'balances', 'cash', 'payables', 'statement', 'paymentHistory'].includes(name))
      return paymentReport(ctx, name, query)
    if (name === 'orders' || name === 'invoices') return documents(ctx, name, query)
    if (name === 'settings') {
      ensure(!query.size, 'INVALID_QUERY', 400)
      return { ...(await settings(ctx)), today: ctx.day, accounts: manualAccounts }
    }
    if (name === 'credit') {
      const id = query.get('party')
      ensure(query.size === 1 && id && z.uuid().safeParse(id).success, 'INVALID_CUSTOMER', 400)
      return availableCredit(ctx, id)
    }
    if (name === 'quotes') {
      const id = query.get('id')
      ensure(query.size === 1 && id && z.uuid().safeParse(id).success, 'INVALID_QUOTE', 400)
      const { rows } = await db.query(
        `SELECT e.id,e.actor,e.party,e.valid_until::text AS "validUntil",e.snapshot,
        e.approval,a.status AS decision FROM genx.estimates e LEFT JOIN genx.approvals a
        ON a.company=e.company AND a.branch=e.branch AND a.id=e.approval
        WHERE e.company=$1 AND e.branch=$2 AND e.id=$3 AND ($4::boolean OR e.actor=$5)`,
        [...scope, id, role !== 'Sales', actor],
      )
      ensure(rows[0], 'QUOTE_NOT_FOUND', 404)
      const row = rows[0]
      return {
        ...row,
        snapshot: {
          ...row.snapshot,
          lines: row.snapshot.lines.map(({ cost, ...line }: { cost: unknown }) => line),
        },
      }
    }
    if (name === 'rates' || name === 'exposures') {
      ensure(!query.size, 'INVALID_QUERY', 400)
      const sql =
        name === 'rates'
          ? `SELECT id,kind,party,sku,starts::text,ends::text,price,discount_bps AS "discountBps",active,version
          FROM genx.price_rules WHERE company=$1 AND branch=$2 ORDER BY starts DESC,id LIMIT 501`
          : `SELECT party,estimate,amount::float8 AS amount,outstanding::float8 AS outstanding,due::text,released
          FROM genx.credit_exposure WHERE company=$1 AND branch=$2 ORDER BY due,estimate LIMIT 501`
      const result = await db.query(sql, scope)
      return { items: result.rows.slice(0, 500), more: result.rows.length > 500 }
    }
    return books(ctx, name, query)
  }
  const { data, key } = write
  if (name === 'preview') {
    const { lines, grand, charges, reason } = await sell(ctx, name, data, await settings(ctx))
    return { lines, grand, charges, reason }
  }
  if (name === 'allocation') return commercial(ctx, name, data, await settings(ctx))
  const command = { name, data }
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)])
  const previous = await db.query(
    `SELECT response, command=$5::jsonb AS same FROM genx.finance_commands
    WHERE company=$1 AND branch=$2 AND actor=$3 AND key=$4`,
    [...scope, actor, key, command],
  )
  if (previous.rowCount) {
    ensure(previous.rows[0].same, 'KEY_REUSED')
    return previous.rows[0].response
  }
  const policy = await settings(ctx)
  const result = Object.hasOwn(deliveryInputs, name)
    ? await deliver(ctx, name, data, policy)
    : Object.hasOwn(returnInputs, name)
      ? await handleReturn(ctx, name, data, policy)
      : Object.hasOwn(paymentInputs, name)
        ? await pay(ctx, name, data, policy)
        : Object.hasOwn(salesInputs, name)
          ? await sell(ctx, name, data, policy)
          : Object.hasOwn(bookInputs, name)
            ? await changeBooks(ctx, name, data, policy)
            : await commercial(ctx, name, data, policy)
  await audit(
    'finance_' + name,
    result.id,
    Object.hasOwn(deliveryInputs, name)
      ? { state: result.state, version: result.version, amount: result.amount }
      : Object.hasOwn(returnInputs, name)
        ? { status: result.status, version: result.version }
        : Object.hasOwn(paymentInputs, name)
          ? { method: result.method, amount: result.amount, version: result.version }
          : name === 'checkout'
            ? { total: result.total }
            : name === 'quote'
              ? { total: result.grand, approval: result.approval }
              : data,
  )
  await db.query(
    `INSERT INTO genx.finance_commands(company,branch,actor,key,command,response)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [...scope, actor, key, command, result],
  )
  return result
}
