import { reconcile } from './loyalty.ts'
import { hrInputs, hrReads, hrGrants } from './hr-schema.ts'
import { hr, hrReport, hrPath } from './hr.ts'
import { memberInputs, memberReads, changeMember, memberReport } from './customers.ts'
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
  cancelOrder: salesInputs.cancel,
  ...hrInputs,
  ...memberInputs,
  ...commercialInputs,
  ...bookInputs,
  ...salesInputs,
  ...paymentInputs,
  ...returnInputs,
  ...deliveryInputs,
}
const grants: Record<keyof typeof writes, string> = {
  ...hrGrants,
  payout: 'settlePayment',
  receipt: 'receivePayment',
  settle: 'settlePayment',
  closeCash: 'settlePayment',
  cancelOrder: 'editMember',
  saveProfile: 'editMember',
  contactShop: 'editMember',
  replyRequest: 'customerDesk',
  rewardPlan: 'manageRewards',
  awardPoints: 'manageRewards',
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
  ...hrReads,
  ...memberReads,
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
financeRoutes.set('/api/v1/me/quotes', 'GET')
for (const route of ['employment', 'leave', 'payslips']) financeRoutes.set('/api/v1/me/' + route, 'GET')
financeRoutes.set('/api/v1/me/stops', 'GET')
for (const name of [
  'orders',
  'invoices',
  'balances',
  'payments',
  'returns',
  'profile',
  'statements',
  'requests',
  'rewards',
])
  financeRoutes.set('/api/v1/me/' + name, 'GET')
for (const name of reads.keys()) financeRoutes.set(prefix + name, 'GET')
for (const name of Object.keys(writes)) financeRoutes.set(prefix + name, 'POST')

type Audit = (action: string, target: string, details: object) => Promise<void>
export async function financeInput(name: string, req: IncomingMessage) {
  const query = new URLSearchParams(req.url?.split('?')[1])
  const ownerPath = req.url?.split('?')[0] ?? ''
  if (ownerPath === '/api/v1/me/quotes' || ownerPath.startsWith('/api/v1/me/quotes/')) name = 'myQuotes'
  const item = /^\/api\/v1\/me\/(orders|invoices|requests|returns|quotes)\/([a-f0-9-]{36})$/.exec(
    req.url?.split('?')[0] ?? '',
  )
  if (item) {
    ensure(!query.size, 'INVALID_FILTER', 400)
    query.set('id', item[2]!)
  }
  const payroll = hrPath(req.url ?? '', req.method)
  if (payroll?.id && reads.has(name)) {
    ensure(!query.size, 'INVALID_FILTER', 400)
    query.set('id', payroll.id)
  }
  if (reads.has(name)) return { name, query, grant: reads.get(name)!, write: null }
  const op = name as keyof typeof writes
  const schema = writes[op]
  const path = payroll ?? returnPath(req.url ?? '') ?? orderPath(req.url ?? '')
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
    if (hrReads.has(name)) return hrReport(ctx, name, query, await settings(ctx))
    if (memberReads.has(name)) return memberReport(ctx, name, query)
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
    const { lines, grand, charges, reason, benefits } = await sell(ctx, name, data, await settings(ctx))
    return { lines, grand, charges, reason, benefits }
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
  if (name === 'cancelOrder') ensure(role === 'Customer', 'CUSTOMER_ONLY', 403)
  const operation = name === 'cancelOrder' ? 'cancel' : name
  const handler = Object.hasOwn(hrInputs, name)
    ? hr
    : Object.hasOwn(memberInputs, name)
      ? changeMember
      : Object.hasOwn(deliveryInputs, name)
        ? deliver
        : Object.hasOwn(returnInputs, name)
          ? handleReturn
          : Object.hasOwn(paymentInputs, name)
            ? pay
            : Object.hasOwn(salesInputs, operation)
              ? sell
              : Object.hasOwn(bookInputs, name)
                ? changeBooks
                : commercial
  const result = await handler(ctx, operation, data, policy)
  await reconcile(ctx, operation, result)
  // Keep personal contact information, messages and payment references out of the audit log.
  function auditDetails() {
    if (handler === hr) return { version: result.version, status: result.status }
    if (handler === changeMember || name === 'cancelOrder')
      return { version: result.version, amount: result.amount }
    if (handler === deliver) return { state: result.state, version: result.version, amount: result.amount }
    if (handler === handleReturn) return { status: result.status, version: result.version }
    if (handler === pay) return { method: result.method, amount: result.amount, version: result.version }
    if (name === 'checkout') return { total: result.total }
    if (name === 'quote') return { total: result.grand, approval: result.approval }
    return data
  }
  await audit('finance_' + name, result.id, auditDetails())
  await db.query(
    `INSERT INTO genx.finance_commands(company,branch,actor,key,command,response)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [...scope, actor, key, command, result],
  )
  return result
}
