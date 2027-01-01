import type { PoolClient } from 'pg'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { ensure } from './stock.ts'
import { RequestError } from './request.ts'
import {
  estimate,
  invoiceView,
  monthly,
  plan,
  projection,
  seatRate,
  reportsRate,
  shift,
  status,
  type Assignment,
  type Bill,
  type Book,
  type Payment,
} from './billing-rules.ts'
import { operatorInput, billableRoles, type Change } from './subscription-schema.ts'

type User = { id: string; company: string; branch: string; role: string; readOnly: boolean }
type Agreement = {
  company: string
  owner: string
  desk: string
  mode: 'manual' | 'sandbox'
  starts: string
  revision: number
  expires: string | null
  ceiling: number | null
}
type Clock = { day: string; stamp: Date }
const activePlan = `SELECT coalesce((SELECT reports FROM genx.subscription_terms t
 WHERE t.company=b.company AND effective<=(statement_timestamp() AT TIME ZONE 'Asia/Colombo')::date
 ORDER BY effective DESC LIMIT 1),false) AS reports FROM genx.subscriptions b WHERE b.company=$1`

export async function reportsEnabled(db: PoolClient, company: string) {
  const current = await db.query(activePlan, [company])
  // Existing companies keep Phase 14 access until a verified agreement is provisioned.
  return !current.rowCount || current.rows[0].reports
}

async function clock(db: PoolClient): Promise<Clock> {
  const { rows } = await db.query(
    "SELECT stamp,to_char(stamp AT TIME ZONE 'Asia/Colombo','YYYY-MM-DD') AS day FROM (SELECT clock_timestamp() AS stamp) local_clock",
  )
  return rows[0]
}

async function lock(db: PoolClient, company: string) {
  const agreement = await db.query<Agreement>(
    `SELECT company,owner,desk,mode,starts,revision,expires::text,ceiling::float8 AS ceiling
 FROM genx.subscriptions WHERE company=$1 FOR UPDATE`,
    [company],
  )
  ensure(agreement.rowCount, 'BILLING_NOT_ENROLLED', 404)
  const at = await clock(db)
  return { contract: agreement.rows[0]!, ...at }
}

// One immutable posting per completed service month, even if several HQ sessions arrive at midnight.
async function closePeriods(db: PoolClient, contract: Agreement, day: string) {
  const { company, starts } = contract
  const month = day.slice(0, 7)
  const terms = await db.query<Assignment>(
    'SELECT effective::text AS day,seats,reports FROM genx.subscription_terms WHERE company=$1 ORDER BY effective',
    [company],
  )
  const assignments = terms.rows
  const latest = assignments.at(-1)
  ensure(latest && latest.day <= day && assignments[0]?.day === starts + '-01', 'INVALID_BILLING_DATE')
  const posted = await db.query<{ document: Bill }>(
    'SELECT document FROM genx.subscription_invoices WHERE company=$1 ORDER BY period DESC',
    [company],
  )
  const bills = posted.rows.map((r) => ({ ...r.document, payments: [] as Payment[] }))
  let period = bills.length ? shift(bills[0]!.period, 1) : starts
  ensure(period <= month && period >= shift(month, -120), 'INVALID_BILLING_PERIOD')
  const book: Book = {
    tenant: company,
    group: company + '-G1',
    currency: 'LKR',
    plan,
    revision: contract.revision,
    payer: contract.expires ? { expires: contract.expires, limit: contract.ceiling! } : null,
    assignments,
    bills,
    events: [],
  }
  while (period < month) {
    const bill = estimate(book, period)
    await db.query('INSERT INTO genx.subscription_invoices(company,period,id,document) VALUES($1,$2,$3,$4)', [
      company,
      period,
      bill.id,
      bill,
    ])
    bills.unshift(bill)
    period = shift(period, 1)
  }
  return book
}

async function loadBook(db: PoolClient, contract: Agreement, today: string) {
  const book = await closePeriods(db, contract, today)
  const payments = await db.query<Payment & { invoice: string }>(
    `SELECT p.invoice,p.ref,p.amount::float8 AS amount,p.day::text,
 CASE WHEN r.success THEN 'CONFIRMED' WHEN r.success=false THEN 'FAILED' ELSE 'UNKNOWN' END AS state
 FROM genx.subscription_attempts p LEFT JOIN genx.subscription_results r USING(company,ref)
 WHERE p.company=$1 ORDER BY p.day,p.ref`,
    [contract.company],
  )
  const byId = new Map(book.bills.map((b) => [b.id, b]))
  for (const { invoice, ...attempt } of payments.rows) byId.get(invoice)!.payments.push(attempt)
  // Operator evidence is kept out of the member timeline.
  const events = await db.query(
    `SELECT day::text,CASE WHEN actor=$2 THEN 'admin' ELSE 'accounts' END AS actor,detail,revision
 FROM genx.subscription_events WHERE company=$1 AND actor IS NOT NULL ORDER BY revision DESC LIMIT 100`,
    [contract.company, contract.owner],
  )
  book.events = events.rows
  return book
}

// Count a linked employee login once across branches. Sessions and shifts do not change pricing.
async function capacity(db: PoolClient, company: string, today: string) {
  const { rows } = await db.query(
    `SELECT 5+count(DISTINCT e.login)::int AS seats
 FROM genx.employees e JOIN genx.accounts a ON a.company=e.company AND a.id=e.login
 JOIN genx.memberships m ON (m.company,m.branch,m.account)=(e.company,e.branch,e.login)
 JOIN genx.branches b ON (b.company,b.id)=(e.company,e.branch)
 WHERE e.company=$1 AND e.joined<=$2 AND (e.departed IS NULL OR e.departed>$2)
 AND a.active AND m.employed AND b.active AND a.role=ANY($3::text[])`,
    [company, today, billableRoles],
  )
  return rows[0].seats as number
}

async function eligible(db: PoolClient, company: string, principal: string, role: string) {
  const result = await db.query(
    `SELECT 1 FROM genx.accounts a JOIN genx.memberships m ON m.company=a.company AND m.account=a.id
 JOIN genx.branches b ON b.company=m.company AND b.id=m.branch
 WHERE a.company=$1 AND a.id=$2 AND a.role=$3 AND a.active AND m.employed AND NOT m.read_only AND m.branch='HQ' AND b.active FOR SHARE OF a,m,b`,
    [company, principal, role],
  )
  ensure(result.rowCount, 'INVALID_BILLING_PRINCIPAL', 422)
}

async function attempt(db: PoolClient, company: string, bill: Bill, payment: Payment) {
  await db.query(
    `INSERT INTO genx.subscription_attempts(company,invoice,ref,amount,day) VALUES($1,$2,$3,$4,$5)`,
    [company, bill.id, payment.ref, payment.amount, payment.day],
  )
}

async function reconcile(
  db: PoolClient,
  company: string,
  id: string,
  ref: string,
  success: boolean,
  day: string,
  evidence: string,
  amount: number,
) {
  const posted = await db.query(
    `INSERT INTO genx.subscription_results(company,ref,evidence,success,day)
 SELECT company,ref,$4,$5,$6 FROM genx.subscription_attempts WHERE company=$1 AND invoice=$2 AND ref=$3 AND amount=$7
 ON CONFLICT DO NOTHING RETURNING ref`,
    [company, id, ref, evidence, success, day, amount],
  )
  ensure(posted.rowCount, 'PAYMENT_NOT_PENDING')
}

async function event(
  db: PoolClient,
  contract: Agreement,
  day: string,
  actor: string | null,
  key: string | null,
  command: object,
  detail: string,
) {
  const revision = contract.revision + 1
  await db.query(`UPDATE genx.subscriptions SET revision=$2 WHERE company=$1`, [contract.company, revision])
  await db.query(
    `INSERT INTO genx.subscription_events(company,revision,day,actor,request_key,command,detail)
 VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [contract.company, revision, day, actor, key, command, detail],
  )
  return { revision, day }
}

// Trusted operator entry point. Never register it in the HTTP action map.
export async function operateBilling(db: PoolClient, input: z.infer<typeof operatorInput>) {
  const { company } = input
  if (input.type === 'enable') {
    const { day } = await clock(db)
    const current = day.slice(0, 7)
    const starts = input.start ?? (input.mode === 'sandbox' ? shift(current, -2) : current)
    ensure(starts <= current && starts >= shift(current, -120), 'INVALID_BILLING_PERIOD', 422)
    await eligible(db, company, input.owner, 'Manager')
    await eligible(db, company, input.desk, 'Accounts')
    const created = await db.query(
      `INSERT INTO genx.subscriptions(company,owner,desk,mode,starts) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING company`,
      [company, input.owner, input.desk, input.mode, starts],
    )
    ensure(created.rowCount, 'ALREADY_ENROLLED')
    await db.query(
      'INSERT INTO genx.subscription_terms(company,effective,seats,reports) VALUES($1,$2,5,false)',
      [company, starts + '-01'],
    )
    const { contract } = await lock(db, company)
    const book = await closePeriods(db, contract, day)
    const first = book.bills.at(-1)
    if (input.mode === 'sandbox' && first) {
      const demo = {
        ref: 'DEMO-OPENING',
        day: shift(starts, 1) + '-02',
        amount: first.totalMinor,
        state: 'CONFIRMED',
      } as const
      await attempt(db, company, first, demo)
      await reconcile(db, company, first.id, demo.ref, true, demo.day, 'DEMO-OPENING', demo.amount)
    }
    return { company, mode: contract.mode, starts, revision: 0 }
  }
  const { contract, day } = await lock(db, company)
  if (input.type === 'close') {
    const result = await closePeriods(db, contract, day)
    return { company, day, latestPeriod: result.bills[0]?.period ?? null, invoices: result.bills.length }
  }
  ensure(contract.mode === 'manual', 'MANUAL_ONLY', 403)
  const { id, ref, amount, evidence, success } = input
  await reconcile(db, company, id, ref, success, day, evidence, amount)
  return event(
    db,
    contract,
    day,
    null,
    null,
    { type: 'settle', ref, id, success, amount },
    'Verified ' + (success ? 'receipt' : 'failure') + ' · ' + id,
  )
}

export function billingPath(path: string) {
  const branch = /^\/api\/v1\/branches\/([a-zA-Z0-9_-]{1,100})\/subscription$/.exec(path)
  if (branch) return { route: bookPath, branch: branch[1] }
  const document = /^\/api\/v1\/company\/invoices\/([A-Z0-9_-]{1,80})$/.exec(path)
  if (document) return { route: billPath, id: document[1] }
  return undefined
}
const bookPath = '/api/v1/company/subscription'
const billPath = '/api/v1/company/invoices/:id'
export const billingRoutes = new Map([
  [bookPath, 'GET'],
  [billPath, 'GET'],
  [bookPath + '/change', 'POST'],
])
export const billingFields = ['day', 'revision', 'command']

type Audit = (action: string, target: string, details?: object) => Promise<void>
export async function subscriptionRequest(
  db: PoolClient,
  user: User,
  permitted: string[],
  path: string,
  url: string,
  write: Change | undefined,
  key: string | undefined,
  audit: Audit,
) {
  const { company, id } = user
  const route = billingPath(url.split('?')[0]!)
  ensure(
    user.branch === 'HQ' && !user.readOnly && (!route?.branch || route.branch === user.branch),
    'BILLING_HQ_ONLY',
    403,
  )
  ensure(!url.includes('?'), 'NO_BILLING_FILTERS', 400)
  const owner = user.role === 'Manager' && permitted.includes('ownSubscription')
  const desk = user.role === 'Accounts' && permitted.includes('paySubscription')
  ensure(owner || desk, 'BILLING_PERMISSION', 403)
  const { contract, day, stamp } = await lock(db, company)
  const appointed = !!contract.expires && contract.expires > day
  ensure(owner ? contract.owner === id : contract.desk === id && appointed, 'BILLING_PERMISSION', 403)
  if (write) {
    ensure((write.command.type === 'payer') === owner, 'BILLING_SEPARATION', 403)
    ensure(typeof key === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(key), 'IDEMPOTENCY_KEY_REQUIRED', 400)
    const previous = await db.query(
      'SELECT command,revision,day::text FROM genx.subscription_events WHERE company=$1 AND actor=$2 AND request_key=$3',
      [company, id, key],
    )
    if (previous.rowCount) {
      const saved = previous.rows[0]
      ensure(isDeepStrictEqual(saved.command, write), 'IDEMPOTENCY_MISMATCH')
      return { revision: saved.revision, day: saved.day }
    }
    ensure(write.day === day && write.revision === contract.revision, 'STALE_SUBSCRIPTION')
  }
  const book = await loadBook(db, contract, day)
  if (!write) {
    if (path === billPath) {
      ensure(route?.id, 'INVOICE_NOT_FOUND', 404)
      const view = invoiceView(book, route.id, stamp)
      await audit('billing_invoice', route.id, { revision: book.revision })
      return view
    }
    const eligibleSeats = await capacity(db, company, day)
    const terms = book.assignments.at(-1)!
    await audit('billing_view', book.group, { revision: book.revision })
    return {
      today: day,
      role: owner ? 'owner' : 'payer',
      mode: contract.mode,
      book,
      eligibleSeats,
      rates: { seatRate, reportsRate },
      recurringMinor: monthly(terms),
      estimate: estimate(book, day.slice(0, 7)),
      entitlements: { seats: terms.seats, reports: terms.reports },
      balances: book.bills.map((b) => ({ id: b.id, status: status(b, day), ...projection(b, day) })),
    }
  }
  const cmd = write.command
  let detail: string
  const ceiling = contract.ceiling ?? 0
  if (cmd.type === 'payer') {
    ensure(cmd.enabled !== appointed, 'APPOINTMENT_UNCHANGED')
    if (cmd.enabled) {
      ensure(cmd.expires > day, 'INVALID_EXPIRY', 422)
      await eligible(db, company, contract.desk, 'Accounts')
    }
    await db.query('UPDATE genx.subscriptions SET expires=$2,ceiling=$3 WHERE company=$1', [
      company,
      cmd.enabled ? cmd.expires : null,
      cmd.enabled ? cmd.limit : null,
    ])
    detail = cmd.enabled
      ? 'Payer appointed until ' + cmd.expires + ' · limit LKR ' + (cmd.limit / 100).toFixed(2)
      : 'Payer access revoked'
  } else if (cmd.type === 'seats' || cmd.type === 'addon') {
    const prior = book.assignments.at(-1)!
    const assignment = { ...prior, day }
    if (cmd.type === 'seats') {
      ensure(cmd.count === (await capacity(db, company, day)), 'ROSTER_CHANGED')
      assignment.seats = cmd.count
    } else assignment.reports = cmd.enabled
    ensure(assignment.seats !== prior.seats || assignment.reports !== prior.reports, 'PLAN_UNCHANGED')
    ensure(monthly(assignment) <= ceiling, 'COMMITMENT_LIMIT', 422)
    await db.query(
      `INSERT INTO genx.subscription_terms(company,effective,seats,reports) VALUES($1,$2,$3,$4)
 ON CONFLICT(company,effective) DO UPDATE SET seats=excluded.seats,reports=excluded.reports`,
      [company, day, assignment.seats, assignment.reports],
    )
    detail =
      cmd.type === 'seats'
        ? 'Accepted ' + cmd.count + ' seats'
        : cmd.enabled
          ? 'Reports added'
          : 'Reports removed'
  } else {
    const bill = book.bills.find((b) => b.id === cmd.id)
    ensure(bill, 'INVOICE_NOT_FOUND', 404)
    if (cmd.type === 'pay') {
      const p = projection(bill, day)
      ensure(cmd.amount <= ceiling, 'PAYMENT_LIMIT', 422)
      ensure(!p.exposureMinor, 'PAYMENT_PENDING')
      ensure(cmd.amount <= p.availableMinor, 'OVERPAYMENT', 422)
      ensure(!book.bills.some((b) => b.payments.some((a) => a.ref === cmd.ref)), 'REFERENCE_USED')
      ensure(contract.mode === 'sandbox' || cmd.timeout, 'VERIFICATION_REQUIRED', 403)
      const pending = cmd.timeout
      await attempt(db, company, bill, { day, amount: cmd.amount, ref: cmd.ref, state: 'UNKNOWN' })
      if (!pending) await reconcile(db, company, cmd.id, cmd.ref, true, day, 'demo:' + cmd.ref, cmd.amount)
      detail = pending ? 'Payment under review' : 'Simulated receipt confirmed'
    } else {
      ensure(contract.mode === 'sandbox', 'VERIFICATION_REQUIRED', 403)
      const entry = bill.payments.find((a) => a.ref === cmd.ref && a.state === 'UNKNOWN')
      ensure(entry, 'PAYMENT_NOT_PENDING')
      await reconcile(db, company, cmd.id, cmd.ref, cmd.success, day, 'demo:' + cmd.ref, entry.amount)
      detail = cmd.success ? 'Simulated receipt confirmed' : 'Simulated failure confirmed'
    }
    detail += ' · ' + bill.id + ' · ' + cmd.ref
  }
  const result = await event(db, contract, day, id, key!, write, detail)
  await audit('billing_' + cmd.type, book.group, { revision: result.revision })
  return result
}
