import { enrollSale, benefits } from './loyalty.ts'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { ensure, skuProfile, selectUnits, movement, qty, version, type Context } from './stock.ts'
import { commercial, availableCredit } from './quotes.ts'
import { lkr } from './pricing.ts'
import type { Policy } from './books.ts'

export const salesMigration = {
  version: 7,
  up: `
CREATE TABLE genx.orders(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 estimate uuid NOT NULL, actor uuid NOT NULL, party uuid, detail jsonb NOT NULL,
 status text NOT NULL DEFAULT 'placed' CHECK(status IN ('pending_review','placed','ready','cancelled','invoiced')),
 version integer NOT NULL DEFAULT 1, reservation uuid NOT NULL DEFAULT gen_random_uuid(),
 created_at timestamptz NOT NULL DEFAULT now(), reason text,
 PRIMARY KEY(company,branch,id), UNIQUE(company,branch,estimate),
 FOREIGN KEY(company,branch,estimate) REFERENCES genx.estimates,
 FOREIGN KEY(company,actor) REFERENCES genx.accounts
);
CREATE TABLE genx.invoices(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 sale uuid NOT NULL,day date NOT NULL,actor uuid NOT NULL,document jsonb NOT NULL,
 PRIMARY KEY(company,branch,id), UNIQUE(company,branch,sale),
 FOREIGN KEY(company,branch,sale) REFERENCES genx.orders,
 FOREIGN KEY(company,actor) REFERENCES genx.accounts
);
CREATE TRIGGER protect_invoices BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.invoices
 FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
DROP TRIGGER movement_posting ON genx.movements;
CREATE TRIGGER movement_posting AFTER INSERT ON genx.movements FOR EACH ROW
 WHEN (NEW.action <> 'Sale') EXECUTE FUNCTION genx.on_movement();
`,
  down: `DROP TABLE genx.invoices,genx.orders;
DROP TRIGGER movement_posting ON genx.movements;
CREATE TRIGGER movement_posting AFTER INSERT ON genx.movements FOR EACH ROW EXECUTE FUNCTION genx.on_movement();`,
}
function cartLines(input: { id: string; qty: number; price?: number }[]) {
  const grouped = new Map<string, { sku: string; qty: number; price?: number }>()
  for (const { id, qty, price } of input) {
    const prior = grouped.get(id)
    ensure(!prior || prior.price === price, 'TOTAL_CHANGED')
    const count = (prior?.qty ?? 0) + qty
    ensure(count <= 9999, 'INVALID_QUANTITY', 422)
    grouped.set(id, { sku: id, qty: count, price })
  }
  return [...grouped.values()]
}
const change = { id: z.uuid(), version }
export function orderPath(url: string) {
  const match =
    /^\/api\/v1\/branches\/([A-Za-z0-9_-]{1,100})\/orders(?:\/([a-f0-9-]{36})\/pickup-credit)?$/.exec(
      url.split('?')[0]!,
    )
  if (!match) return null
  return {
    branch: match[1],
    id: match[2],
    route: '/api/v1/finance/' + (match[2] ? 'pickupCredit' : 'checkout'),
  }
}
const contact = z.string().trim().min(1).max(140)
export const salesInputs = {
  preview: z.strictObject({
    redeem: lkr.default(0),
    lines: z
      .array(z.strictObject({ id: z.string(), qty }))
      .min(1)
      .max(30),
  }),
  checkout: z.strictObject({
    redeem: lkr.default(0),
    name: contact,
    phone: z
      .string()
      .refine((v) => v.replace(/[^0-9]/g, '').length >= 7)
      .regex(/^[+0-9 ()-]{7,25}$/),
    delivery: z.enum(['Pickup', 'Delivery']),
    address: contact.optional(),
    method: z.enum(['Pay on pickup', 'Pay on delivery', 'Transfer pending']),
    lines: z
      .array(z.strictObject({ id: z.string(), qty, price: z.int().positive() }))
      .min(1)
      .max(30),
    expectedTotal: lkr,
  }),
  order: z.strictObject({
    quote: z.uuid(),
    method: z.enum(['Cash', 'Bank transfer', 'Cheque', 'On account']),
  }),
  ready: z.strictObject(change),
  cancel: z.strictObject({ ...change, reason: contact }),
  pickupCredit: z.strictObject({ ...change, balance: lkr.min(1), reason: contact }),
  invoice: z.strictObject({ ...change, expectedTotal: lkr }),
}
export async function documents(ctx: Context, name: string, query: URLSearchParams) {
  const { db, scope, actor, role } = ctx
  const id = query.get('id')
  ensure(
    query.size === 0 || (query.size === 1 && id && z.uuid().safeParse(id).success),
    'INVALID_DOCUMENT',
    400,
  )
  const result = await db.query(
    `SELECT o.id,o.status,o.version,o.detail-'reason'-'operator' AS detail,d.state AS route,d.completed::text AS completed,o.party,o.estimate,e.snapshot->'grand' AS total,
 CASE WHEN $3::uuid IS NULL THEN NULL ELSE (SELECT jsonb_agg(item-'cost'-'below' ORDER BY n)
 FROM jsonb_array_elements(e.snapshot->'lines') WITH ORDINALITY AS line(item,n)) END AS lines,
 e.snapshot->'charges' AS charges,e.snapshot->'freight' AS freight,e.snapshot->'discount' AS discount,
 b.credited::float8 AS credited,b.refundable::float8 AS refunds,(b.total-b.paid)::float8 AS balance,b.pending::float8 AS pending,(b.total-b.paid-b.pending)::float8 AS available,
 i.id AS invoice,CASE WHEN $3::uuid IS NULL THEN null ELSE i.document END AS document
 FROM genx.orders o JOIN genx.estimates e ON (o.company,o.branch,o.estimate)=(e.company,e.branch,e.id)
 LEFT JOIN genx.invoices i ON (i.company,i.branch,i.sale)=(o.company,o.branch,o.id)
 LEFT JOIN genx.deliveries d ON (o.company,o.branch,o.id)=(d.company,d.branch,d.sale)
 LEFT JOIN genx.balances b ON (i.company,i.branch,i.id)=(b.company,b.branch,b.invoice)
 WHERE o.company=$1 AND o.branch=$2 AND ($3::uuid IS NULL OR ${name === 'orders' ? 'o' : 'i'}.id=$3)
 AND ($4::boolean OR o.party=$5) AND ($7::boolean OR o.actor=$5 OR o.actor=o.party) AND ($6::boolean OR i.id IS NOT NULL)
 ORDER BY o.created_at DESC,o.id LIMIT 101`,
    [...scope, id, role !== 'Customer', actor, name === 'orders', role !== 'Sales'],
  )
  if (!id) return { items: result.rows.slice(0, 100), more: result.rows.length > 100 }
  ensure(result.rowCount, 'DOCUMENT_NOT_FOUND', 404)
  return result.rows[0]
}

async function approveCredit(
  ctx: Context,
  order: {
    id: string
    version: number
    party: string | null
    estimate: string
    status: string
    detail: { delivery: string; method: string }
    snapshot: { grand: number }
  },
  policy: Policy,
  data: unknown,
) {
  const { db, scope, actor, day } = ctx
  const { id, version, snapshot } = order
  ensure(
    order.status === 'ready' &&
      order.party &&
      order.detail.delivery === 'Pickup' &&
      order.detail.method === 'Pay on pickup',
    'INVALID_PICKUP',
  )
  ensure(policy.tenders.counter.includes('On account'), 'CREDIT_DISABLED')
  const { balance, reason } = salesInputs.pickupCredit.parse(data)
  ensure(balance === snapshot.grand, 'BALANCE_CHANGED')
  const terms = await availableCredit(ctx, order.party)
  ensure(terms.available >= balance, 'CREDIT_UNAVAILABLE')
  const changed = await db.query(
    `INSERT INTO genx.credit_exposure(company,branch,party,estimate,amount,outstanding,due)
 VALUES($1,$2,$3,$4,$5,$5,$6::date+$7::int) ON CONFLICT DO NOTHING RETURNING due::text`,
    [...scope, order.party, order.estimate, balance, day, terms.days],
  )
  ensure(changed.rowCount, 'HOLD_EXISTS')
  const originalMethod = order.detail.method
  const dueDate = changed.rows[0].due
  await db.query('UPDATE genx.orders SET detail=$4 WHERE company=$1 AND branch=$2 AND id=$3', [
    ...scope,
    id,
    {
      ...order.detail,
      method: 'On account',
      originalMethod,
      dueDate,
      reason,
      operator: actor,
      creditDay: day,
    },
  ])
  return { id, balance, dueDate, originalMethod, version: version + 1 }
}
async function reserve(ctx: Context, reservation: string, lines: { sku: string; qty: number }[]) {
  const { db } = ctx
  for (const line of lines) {
    const product = await skuProfile(ctx, line.sku)
    ensure(product.published && product.availability !== 'unavailable', 'UNAVAILABLE')
    const units = await selectUnits(ctx, line.sku, 'shop', line.qty)
    await db.query(
      `UPDATE genx.units SET reservation=$2,expires_at=now()+interval '24 hours' WHERE id=ANY($1::bigint[])`,
      [units.map((u) => u.id), reservation],
    )
  }
}
export async function sell(ctx: Context, name: string, data: unknown, policy: Policy) {
  const { db, scope, actor, day, role } = ctx
  if (name === 'preview') {
    const { lines, redeem } = salesInputs.preview.parse(data)
    return commercial(
      ctx,
      'preview',
      { party: actor, lines: cartLines(lines).map(({ sku, qty }) => ({ sku, qty })) },
      policy,
      redeem,
    )
  }
  if (name === 'checkout' || name === 'order') {
    let estimate: string
    let detail
    if (name === 'checkout') {
      const { lines, expectedTotal, redeem, ...info } = salesInputs.checkout.parse(data)
      ensure(role === 'Customer', 'CUSTOMER_ONLY', 403)
      ensure(
        policy.tenders.online.includes(info.method) &&
          (info.method === 'Transfer pending' || info.method === 'Pay on ' + info.delivery.toLowerCase()),
        'INVALID_TENDER',
        422,
      )
      ensure(info.delivery === 'Pickup' || info.address, 'ADDRESS_REQUIRED', 422)
      const cart = cartLines(lines)
      const quote = await commercial(
        ctx,
        'quote',
        { party: actor, lines: cart.map(({ sku, qty }) => ({ sku, qty })), expectedTotal },
        policy,
        redeem,
      )
      ensure(
        quote.lines.every((l: { price: number }, i: number) => l.price === cart[i]?.price),
        'TOTAL_CHANGED',
      )
      estimate = quote.id
      detail = info
    } else {
      const input = salesInputs.order.parse(data)
      estimate = input.quote
      ensure(policy.tenders.counter.includes(input.method), 'INVALID_TENDER', 422)
      detail = { delivery: 'Pickup', method: input.method }
    }
    const { rows } = await db.query(
      `SELECT e.*,e.valid_until::text AS expiry,a.status AS decision,a.reviewer FROM genx.estimates e
 LEFT JOIN genx.approvals a ON (a.company,a.branch,a.id)=(e.company,e.branch,e.approval)
 WHERE e.company=$1 AND e.branch=$2 AND e.id=$3`,
      [...scope, estimate],
    )
    const q = rows[0]
    ensure(q && (q.actor === actor || role === 'Manager'), 'UNKNOWN_QUOTE', 404)
    ensure(q.expiry >= day && q.snapshot.policyVersion === policy.version, 'REPRICE_REQUIRED')
    const pending = !!q.approval && q.decision === 'Pending' && name === 'checkout'
    ensure(pending || !q.approval || (q.decision === 'Approved' && q.reviewer !== q.actor), 'REVIEW_REQUIRED')
    const hold = await db.query(
      'SELECT released FROM genx.credit_exposure WHERE company=$1 AND branch=$2 AND estimate=$3',
      [...scope, estimate],
    )
    ensure(q.snapshot.grand > 0, 'INVALID_TOTAL')
    if (q.party) {
      const active = await db.query(
        'SELECT 1 FROM genx.accounts a JOIN genx.memberships m ON a.company=m.company AND a.id=m.account WHERE a.company=$1 AND m.branch=$2 AND a.id=$3 AND a.active AND m.employed FOR SHARE',
        [...scope, q.party],
      )
      ensure(active.rowCount, 'CUSTOMER_UNAVAILABLE')
    }
    const credit = detail.method === 'On account'
    if (credit && !hold.rowCount) await commercial(ctx, 'hold', { id: estimate }, policy)
    else
      ensure(credit ? !hold.rows[0].released : !hold.rowCount || hold.rows[0].released, 'CHECK_CREDIT_HOLD')
    const created = await db.query(
      `INSERT INTO genx.orders(company,branch,estimate,actor,party,detail,status)
 VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id,status,version,reservation`,
      [...scope, estimate, actor, q.party, detail, pending ? 'pending_review' : 'placed'],
    )
    ensure(created.rowCount, 'QUOTE_ALREADY_USED')
    const { reservation, ...order } = created.rows[0]
    if (q.party && !pending) {
      const reward = q.snapshot.benefits
      if (reward) await enrollSale(ctx, order.id, q.party, reward)
    }
    if (!pending) await reserve(ctx, reservation, q.snapshot.lines)
    return { ...order, total: q.snapshot.grand }
  }
  const { id, version } = salesInputs[name as 'ready' | 'cancel' | 'invoice' | 'pickupCredit'].parse(data)
  const result = await db.query(
    `SELECT o.*,e.snapshot,e.valid_until::text AS expiry,e.actor AS requester,a.reviewer,a.status AS decision FROM genx.orders o JOIN genx.estimates e
 ON (o.company,o.branch,o.estimate)=(e.company,e.branch,e.id)
 LEFT JOIN genx.approvals a ON (e.company,e.branch,e.approval)=(a.company,a.branch,a.id) WHERE o.company=$1 AND o.branch=$2 AND o.id=$3 FOR UPDATE OF o`,
    [...scope, id],
  )
  const order = result.rows[0]
  ensure(order, 'ORDER_NOT_FOUND', 404)
  ensure(
    order.version === version && ['pending_review', 'placed', 'ready'].includes(order.status),
    'STALE_ORDER',
  )
  const snapshot = order.snapshot
  const key = [...scope, order.reservation]
  if (role === 'Customer') {
    ensure(name === 'cancel' && order.party === actor && order.actor === actor, 'ORDER_NOT_FOUND', 404)
    ensure(['placed', 'pending_review'].includes(order.status), 'CANCELLATION_LOCKED')
    const assigned = await db.query(
      'SELECT 1 FROM genx.deliveries WHERE company=$1 AND branch=$2 AND sale=$3',
      [...scope, id],
    )
    ensure(!assigned.rowCount, 'DISPATCH_ASSIGNED')
  }
  if (order.detail.method === 'On account' && name !== 'cancel')
    ensure(role === 'Accounts' || role === 'Manager', 'CREDIT_REVIEW_REQUIRED', 403)
  ensure(role !== 'Sales' || order.actor === actor || order.actor === order.party, 'ORDER_NOT_FOUND', 404)
  if (name === 'pickupCredit') ensure(order.status === 'ready', 'NOT_READY')
  const status = name === 'cancel' ? 'cancelled' : name === 'invoice' ? 'invoiced' : 'ready'
  const reason = name === 'cancel' ? salesInputs.cancel.parse(data).reason : null
  const response = { id, status, version: version + 1, total: snapshot.grand }
  await db.query(
    'UPDATE genx.orders SET status=$4,version=version+1,reason=$5 WHERE company=$1 AND branch=$2 AND id=$3',
    [...scope, id, status, reason],
  )
  if (name === 'cancel') {
    await db.query(
      'UPDATE genx.units SET reservation=null,expires_at=null WHERE company=$1 AND branch=$2 AND reservation=$3',
      key,
    )
    await db.query(
      'UPDATE genx.credit_exposure SET released=true WHERE company=$1 AND branch=$2 AND estimate=$3',
      [...scope, order.estimate],
    )
    return response
  }
  if (order.status === 'pending_review') {
    const fresh = await commercial(
      ctx,
      'preview',
      {
        party: order.party,
        discount: snapshot.discount,
        freight: snapshot.freight,
        lines: snapshot.lines.map((line: { sku: string; qty: number }) => ({ sku: line.sku, qty: line.qty })),
      },
      policy,
    )
    ensure(
      fresh.grand === snapshot.grand &&
        fresh.lines.every((line: { price: number }, i: number) => line.price === snapshot.lines[i].price),
      'REPRICE_REQUIRED',
    )
    ensure(
      name === 'ready' && order.decision === 'Approved' && order.reviewer !== order.requester,
      'REVIEW_REQUIRED',
    )
    ensure(order.expiry >= day && snapshot.policyVersion === policy.version, 'REPRICE_REQUIRED')
    if (order.party && snapshot.benefits?.rule) {
      // Orders awaiting review don't hold points. Recheck the wallet at acceptance.
      const allowance = await benefits(ctx, order.party, snapshot.base, snapshot.benefits.redeem)
      ensure(allowance.rule, 'REWARD_PLAN_CHANGED')
      await enrollSale(ctx, id, order.party, snapshot.benefits)
    }
    await reserve(ctx, order.reservation, snapshot.lines)
  }
  const stock = await db.query(
    `SELECT u.id,u.lot,u.serial,l.sku,l.cost::float8 AS cost,l.code FROM genx.units u JOIN genx.lots l
 ON (u.company,u.branch,u.lot)=(l.company,l.branch,l.id)
 WHERE u.company=$1 AND u.branch=$2 AND u.reservation=$3 AND u.expires_at>now() AND NOT l.held AND u.location='shop'
 ORDER BY l.posted,u.id FOR UPDATE OF l,u`,
    key,
  )
  type Line = { sku: string; qty: number; net: number; cost: number | null; below: boolean }
  ensure(
    stock.rows.length === snapshot.lines.reduce((n: number, item: Line) => n + item.qty, 0),
    'RESERVATION_LOST',
  )
  const lines = snapshot.lines.map(({ cost, below, ...line }: Line) => {
    const units = stock.rows.filter((u) => u.sku === line.sku)
    ensure(units.length === line.qty, 'RESERVATION_LOST')
    const actual = units.reduce((sum, u) => sum + u.cost, 0)
    ensure(
      !snapshot.marginBps ||
        actual === cost ||
        BigInt(line.net) * BigInt(10000 - snapshot.marginBps) >= BigInt(actual) * 10000n,
      'MARGIN_CHANGED',
    )
    return { ...line, units: units.map((u) => ({ lot: u.lot, serial: u.serial, code: u.code })) }
  })
  if (name === 'pickupCredit') return approveCredit(ctx, order, policy, data)
  if (name === 'ready') {
    ensure(order.status !== 'ready', 'ALREADY_READY')
    return response
  }
  ensure(order.status === 'ready', 'NOT_READY')
  ensure(snapshot.grand === salesInputs.invoice.parse(data).expectedTotal, 'TOTAL_CHANGED')
  ensure(!policy.through || day > policy.through, 'PERIOD_CLOSED')
  const invoice = randomUUID()
  await db.query(
    'UPDATE genx.lots SET version=version+1 WHERE company=$1 AND branch=$2 AND id=ANY($3::uuid[])',
    [...scope, stock.rows.map((u) => u.lot)],
  )
  let due = null
  if (order.detail.method === 'On account') {
    const terms = await availableCredit(ctx, order.party)
    ensure(
      policy.tenders.counter.includes('On account') &&
        terms.enabled &&
        !terms.overdue &&
        !terms.uncleared &&
        terms.used <= terms.limit,
      'CREDIT_UNAVAILABLE',
    )
    const exposure = await db.query(
      'SELECT due::text FROM genx.credit_exposure WHERE company=$1 AND branch=$2 AND estimate=$3 AND NOT released AND due>=$4',
      [...scope, order.estimate, day],
    )
    ensure(exposure.rowCount, 'INVALID_HOLD')
    due = exposure.rows[0].due
  }
  const { reason: internalReason, operator, ...contactDetails } = order.detail
  const { marginBps, reason: approvalReason, ...publicSnapshot } = snapshot
  const document = {
    ...publicSnapshot,
    lines,
    company: scope[0],
    branch: scope[1],
    day,
    quoted: snapshot.day,
    invoice,
    order: id,
    party: order.party,
    ...contactDetails,
    due,
    balance: snapshot.grand,
  }
  await db.query(
    'INSERT INTO genx.invoices(company,branch,id,sale,day,actor,document) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [...scope, invoice, id, day, actor, document],
  )
  await db.query(
    "UPDATE genx.units SET location='removed',reservation=null,expires_at=null WHERE company=$1 AND branch=$2 AND reservation=$3",
    key,
  )
  const lots = new Map<string, number>()
  for (const unit of stock.rows) lots.set(unit.lot, (lots.get(unit.lot) ?? 0) + 1)
  for (const [lot, count] of lots) await movement(ctx, lot, 'Sale', invoice, 'shop', -count)
  async function post(debit: string, credit: string, amount: number) {
    if (amount)
      await db.query(
        `INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
 VALUES($1,$2,$3,$4,'Invoice',$5,$6,$7,$8,'Sale')`,
        [...scope, day, actor, invoice, debit, credit, amount],
      )
  }
  await post('Receivables', 'Sales', snapshot.merchandise + snapshot.freight)
  await post('Receivables', 'Output tax', snapshot.tax)
  await post('Levy expense', 'Levy payable', snapshot.levy)
  await post(
    'Cost of sales',
    'Inventory',
    stock.rows.reduce((sum, u) => sum + u.cost, 0),
  )
  return { ...response, invoice, due, balance: snapshot.grand }
}
