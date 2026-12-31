import { settings } from './books.ts'
import { bill as calculateBill, lineShare } from './pricing.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { identifier } from './tyres.ts'
import {
  ensure,
  addLot,
  location,
  price,
  qty,
  text,
  version,
  skuProfile,
  batch,
  type Context,
} from './stock.ts'

const uuid = z.uuid()
const supplier = z.strictObject({
  id: uuid.optional(),
  version: z.int().nonnegative().default(0),
  name: text.max(100),
  phone: z
    .string()
    .trim()
    .regex(/^[+0-9 ()-]{6,32}$/),
  email: z.union([z.email().max(150), z.literal('')]).default(''),
  address: text.or(z.literal('')).default(''),
  active: z.boolean().default(true),
})
const line = z.strictObject({ sku: identifier, qty, price, taxBps: z.int().min(0).max(10000).optional() })
const draft = z.strictObject({ supplier: uuid, lines: z.array(line).min(1).max(40) })
const transition = z.strictObject({ version })
const receipt = z.strictObject({
  version,
  receipt: z.record(identifier, z.int().min(0).max(9999)),
  place: location.default('depot'),
  batches: z.record(identifier, z.strictObject(batch)).default({}),
  extras: z.int().nonnegative().max(1000000000).default(0),
  weights: z.record(identifier, z.int().min(1).max(1000000)).optional(),
})
const billIdentity = z.strictObject({ bill: text.max(80).toUpperCase(), sku: identifier })
const bill = billIdentity.extend({ qty, price })
const correct = bill.extend({ note: text })
const recheck = billIdentity
const bid = z.strictObject({
  supplier: uuid,
  sku: identifier,
  qty,
  price,
  minimum: qty,
  terms: z.int().min(0).max(365),
  freight: z.int().nonnegative().max(1000000000),
  arrival: z.iso.date(),
  expiry: z.iso.date(),
})
const award = z.strictObject({ id: uuid, reason: text.optional() })
export const orderSchemas = {
  bids: bid,
  award,
  suppliers: supplier,
  purchases: draft,
  order: transition,
  cancel: transition,
  close: transition.extend({ note: text }),
  receipts: receipt,
  bills: bill,
  correct,
  recheck,
}
type Line = z.infer<typeof line> & { received: number; tax: number }
type PO = {
  id: string
  supplier: string
  author: string
  lines: Line[]
  total: number
  tax: number
  version: number
  status: string
}

async function saveSupplier(ctx: Context, raw: unknown) {
  const data = supplier.parse(raw)
  const { db, scope } = ctx
  if (!data.id) {
    ensure(data.version === 0, 'STALE_SUPPLIER')
    const created = await db.query(
      `INSERT INTO genx.suppliers(company,branch,name,phone,email,address,active)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,version`,
      [...scope, data.name, data.phone, data.email, data.address, data.active],
    )
    return created.rows[0]
  }
  const result = await db.query(
    `UPDATE genx.suppliers SET name=$4,phone=$5,email=$6,address=$7,active=$8,version=version+1
    WHERE company=$1 AND branch=$2 AND id=$3 AND version=$9 RETURNING id,version`,
    [...scope, data.id, data.name, data.phone, data.email, data.address, data.active, data.version],
  )
  ensure(result.rowCount, 'STALE_SUPPLIER')
  return result.rows[0]
}

function validateLineItems(lines: { sku: string; qty: number }[]) {
  ensure(new Set(lines.map((x) => x.sku)).size === lines.length, 'DUPLICATE_SKU', 422)
  ensure(lines.reduce((sum, x) => sum + x.qty, 0) <= 10000, 'TOO_MANY_UNITS', 422)
}

async function newOrder(ctx: Context, raw: unknown) {
  const data = draft.parse(raw)
  validateLineItems(data.lines)
  const party = await ctx.db.query(
    'SELECT 1 FROM genx.suppliers WHERE company=$1 AND branch=$2 AND id=$3 AND active FOR SHARE',
    [...ctx.scope, data.supplier],
  )
  ensure(party.rowCount, 'UNKNOWN_SUPPLIER', 404)
  for (const item of data.lines) await skuProfile(ctx, item.sku)
  const policy = await settings(ctx)
  const basis = data.lines.reduce((sum,item)=>sum+item.qty*item.price,0)
  const snapshot=calculateBill(basis, policy.rules, ctx.day, true)
  // Old branches retain their separately agreed supplier rates until a policy is saved.
  const lines=data.lines.map(item=>{
    const net=item.qty*item.price
    const tax=policy.version===0 ? share(net,item.taxBps??0,10000) :
      snapshot.charges.reduce((sum,c)=>sum+lineShare(data.lines,item.sku,c.amount,0,item.qty),0)
    if (policy.version>0 && item.taxBps!==undefined)
      ensure(share(net,item.taxBps,10000)===tax,'TAX_CHANGED')
    return {...item,received:0,tax,taxBps:item.taxBps??0}
  })
  const tax=lines.reduce((sum,line)=>sum+line.tax,0)
  const total=basis+tax
  const fiscal=policy.version ? {...snapshot,version:policy.version,day:ctx.day} : null
  const result = await ctx.db.query(
    `INSERT INTO genx.purchases(company,branch,supplier,author,lines,total,tax,status,fiscal)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'Draft',$8) RETURNING id,status,version`,
    [...ctx.scope, data.supplier, ctx.actor, JSON.stringify(lines), total, tax, fiscal],
  )
  return { ...result.rows[0], total, tax, lines, fiscal }
}

async function submit(ctx: Context, po: PO) {
  ensure(po.status === 'Draft', 'NOT_DRAFT')
  const supplier = await ctx.db.query(
    'SELECT 1 FROM genx.suppliers WHERE company=$1 AND branch=$2 AND id=$3 AND active',
    [...ctx.scope, po.supplier],
  )
  ensure(supplier.rowCount, 'SUPPLIER_DISABLED')
  for (const l of po.lines) await skuProfile(ctx, l.sku)
  const previous = await ctx.db.query(
    `SELECT status,requester,reviewer,amount FROM genx.approvals
    WHERE company=$1 AND branch=$2 AND reason='Purchase' AND reference=$3 FOR SHARE`,
    [...ctx.scope, 'PO-' + po.id],
  )
  if (previous.rowCount) {
    const review = previous.rows[0]
    ensure(
      review.status === 'Approved' &&
        Number(review.amount) === po.total &&
        review.reviewer !== po.author &&
        review.reviewer !== ctx.actor,
      'APPROVAL_REQUIRED',
    )
  } else if (ctx.role !== 'Manager' && ctx.limit && po.total > ctx.limit) {
    const reference = 'PO-' + po.id
    const pending = await ctx.db.query(
      `INSERT INTO genx.approvals(company,branch,requester,requester_role,reason,reference,amount,note)
      VALUES ($1,$2,$3,$4,'Purchase',$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
      [...ctx.scope, ctx.actor, ctx.role, reference, po.total, 'Purchase order ' + po.id],
    )
    ensure(pending.rowCount, 'APPROVAL_REQUIRED')
    return { id: po.id, version: po.version, status: 'Pending', approval: pending.rows[0].id }
  }
  return advance(ctx, po, 'Ordered')
}

async function advance(ctx: Context, po: PO, status: string) {
  await ctx.db.query(
    `UPDATE genx.purchases SET lines=$4,status=$5,version=version+1
    WHERE company=$1 AND branch=$2 AND id=$3`,
    [...ctx.scope, po.id, JSON.stringify(po.lines), status],
  )
  if(status==='Received'){
    await ctx.db.query('SELECT genx.post_purchase(p,$4::date,$5::uuid) FROM genx.purchases p WHERE company=$1 AND branch=$2 AND id=$3',
      [...ctx.scope,po.id,ctx.day,ctx.actor])
  }
  return { id: po.id, total: po.total, version: po.version + 1, status }
}

// Round cumulative allocations so split postings retain the original whole-LKR total.
function share(value: number, units: number, whole: number) {
  const divisor = BigInt(whole)
  return Number((BigInt(value) * BigInt(units) + divisor / 2n) / divisor)
}

async function receive(ctx: Context, po: PO, raw: unknown) {
  const data = receipt.parse(raw)
  ensure(po.version === data.version, 'STALE_ORDER')
  ensure(['Ordered', 'Partial'].includes(po.status), 'NOT_OUTSTANDING')
  const quantities = new Map(Object.entries(data.receipt))
  const posting = po.lines.filter((l) => quantities.get(l.sku))
  ensure(
    posting.length && [...quantities.keys()].every((sku) => po.lines.some((l) => l.sku === sku)),
    'INVALID_RECEIPT',
    422,
  )
  const selected = posting.map((l) => l.sku)
  ensure(
    Object.keys(data.batches).every((k) => selected.includes(k)) &&
      (!data.weights ||
        (Object.keys(data.weights).length === selected.length &&
          selected.every((s) => Object.hasOwn(data.weights!, s)))),
    'INVALID_ALLOCATION',
    422,
  )
  const lines = []
  let net = 0,
    inputTax = 0,
    basis = 0
  for (const l of posting) {
    const units = quantities.get(l.sku)!
    ensure(l.received + units <= l.qty, 'OVER_RECEIPT')
    await skuProfile(ctx, l.sku)
    const tax = share(l.tax, l.received + units, l.qty) - share(l.tax, l.received, l.qty)
    const value = units * l.price
    const weight = data.weights?.[l.sku] ?? value
    lines.push({ sku: l.sku, qty: units, price: l.price, tax, weight, value })
    basis += weight
    net += value
    inputTax += tax
    l.received += units
  }
  const id = randomUUID()
  let cursor = 0
  const allocations = lines.map((l) => {
    const extra = share(data.extras, cursor + l.weight, basis) - share(data.extras, cursor, basis)
    cursor += l.weight
    return { ...l, extra, landed: l.value + extra }
  })
  await ctx.db.query(
    `INSERT INTO genx.receipts(company,branch,id,purchase,actor,lines,net,input_tax,extras)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...ctx.scope, id, po.id, ctx.actor, JSON.stringify(allocations), net, inputTax, data.extras],
  )
  const lots = []
  for (const l of allocations) {
    const info = data.batches[l.sku] ?? {}
    ensure(!info.serials || info.serials.length === l.qty, 'SERIAL_COUNT', 422)
    const cost = Math.floor(l.landed / l.qty)
    const remainder = l.landed % l.qty
    const low = l.qty - remainder
    const lot = await addLot(
      ctx,
      l.sku,
      low,
      cost,
      data.place,
      { ...info, serials: info.serials?.slice(0, low) },
      id,
    )
    lots.push({ sku: l.sku, lot, qty: low, cost })
    if (remainder) {
      const second = await addLot(
        ctx,
        l.sku,
        remainder,
        cost + 1,
        data.place,
        { ...info, code: info.code ? info.code + '-R' : undefined, serials: info.serials?.slice(low) },
        id,
        lot,
      )
      lots.push({ sku: l.sku, lot: second, qty: remainder, cost: cost + 1 })
    }
  }
  const status = po.lines.every((l) => l.qty === l.received) ? 'Received' : 'Partial'
  return { ...(await advance(ctx, po, status)), receiptId: id, net, inputTax, extras: data.extras, lots }
}

export async function purchase(ctx: Context, action: string, id: string | undefined, raw: unknown) {
  if (action === 'bids') {
    const data = bid.parse(raw)
    ensure(data.qty >= data.minimum && data.arrival >= ctx.day && data.expiry >= ctx.day, 'INVALID_BID', 422)
    await skuProfile(ctx, data.sku)
    const created = await ctx.db.query(
      `INSERT INTO genx.bids
      (company,branch,supplier,sku,qty,price,minimum,terms,freight,arrival,expiry)
      SELECT company,branch,id,$4,$5,$6,$7,$8,$9,$10,$11 FROM genx.suppliers
      WHERE company=$1 AND branch=$2 AND id=$3 AND active RETURNING id`,
      [
        ...ctx.scope,
        data.supplier,
        data.sku,
        data.qty,
        data.price,
        data.minimum,
        data.terms,
        data.freight,
        data.arrival,
        data.expiry,
      ],
    )
    ensure(created.rowCount, 'UNKNOWN_SUPPLIER', 404)
    return { id: created.rows[0].id, landed: data.qty * data.price + data.freight }
  }
  if (action === 'award') {
    const data = award.parse(raw)
    const { rows } = await ctx.db.query(
      `SELECT b.supplier,b.sku,b.qty,b.price::float8 AS price,
      EXISTS(SELECT 1 FROM genx.bids x JOIN genx.suppliers s ON s.company=x.company AND s.branch=x.branch AND s.id=x.supplier
        WHERE x.company=b.company AND x.branch=b.branch AND x.sku=b.sku AND x.qty=b.qty AND x.expiry>=$4
        AND s.active AND x.purchase IS NULL AND x.price*x.qty+x.freight<b.price*b.qty+b.freight) AS cheaper
      FROM genx.bids b WHERE b.company=$1 AND b.branch=$2 AND b.id=$3
        AND b.expiry>=$4 AND b.purchase IS NULL FOR UPDATE OF b`,
      [...ctx.scope, data.id, ctx.day],
    )
    const row = rows[0]
    ensure(row, 'BID_UNAVAILABLE')
    ensure(!row.cheaper || data.reason, 'AWARD_REASON_REQUIRED', 422)
    const po = await newOrder(ctx, {
      supplier: row.supplier,
      lines: [{ sku: row.sku, qty: row.qty, price: row.price }],
    })
    await ctx.db.query(
      'UPDATE genx.bids SET purchase=$4,reason=$5 WHERE company=$1 AND branch=$2 AND id=$3',
      [...ctx.scope, data.id, po.id, data.reason],
    )
    return { ...po, bid: data.id }
  }
  if (action === 'suppliers') return saveSupplier(ctx, raw)
  if (action === 'purchases') return newOrder(ctx, raw)
  const result = await ctx.db.query<PO>(
    `SELECT id,supplier,author,lines,total::float8 AS total,tax::float8 AS tax,
    version,status FROM genx.purchases WHERE company=$1 AND branch=$2 AND id=$3 FOR UPDATE`,
    [...ctx.scope, id],
  )
  const po = result.rows[0]
  ensure(po, 'UNKNOWN_PURCHASE', 404)
  if (action === 'receipts') return receive(ctx, po, raw)
  if (action === 'bills' || action === 'correct' || action === 'recheck') {
    const input = orderSchemas[action].parse(raw)
    const line = po.lines.find((l) => l.sku === input.sku)
    ensure(line?.received, 'GOODS_REQUIRED')
    const params = [...ctx.scope, po.id, input.sku, input.bill]
    const current = await ctx.db.query(
      `SELECT qty,price::float8 AS price,matched FROM genx.supplier_bills
      WHERE company=$1 AND branch=$2 AND purchase=$3 AND sku=$4 AND bill=$5 FOR UPDATE`,
      params,
    )
    const previous = current.rows[0]
    if (action === 'bills') ensure(!previous, 'DUPLICATE_BILL')
    else ensure(previous && previous.matched < previous.qty, 'NO_BILL_VARIANCE')
    const available = await ctx.db.query(
      `SELECT coalesce(sum(matched),0)::int AS used FROM genx.supplier_bills
      WHERE company=$1 AND branch=$2 AND purchase=$3 AND sku=$4 AND bill<>$5`,
      params,
    )
    const terms = 'price' in input ? input : previous
    const matched =
      terms.price === line.price ? Math.min(terms.qty, line.received - available.rows[0].used) : 0
    if (action === 'bills') {
      await ctx.db.query(
        `INSERT INTO genx.supplier_bills(company,branch,purchase,sku,bill,qty,price,matched,supplier)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [...params, terms.qty, terms.price, matched, po.supplier],
      )
    } else {
      if (action === 'correct') ensure(matched === terms.qty, 'BILL_DISCREPANCY')
      else ensure(matched > previous.matched, 'NO_NEW_MATCH')
      await ctx.db.query(
        `UPDATE genx.supplier_bills SET qty=$6,price=$7,matched=$8
        WHERE company=$1 AND branch=$2 AND purchase=$3 AND sku=$4 AND bill=$5`,
        [...params, terms.qty, terms.price, matched],
      )
    }
    return {
      id: po.id,
      bill: input.bill,
      sku: input.sku,
      matched,
      variance: terms.qty - matched,
      previous,
      note: 'note' in input ? input.note : undefined,
    }
  }
  if (action === 'close') {
    const input = orderSchemas.close.parse(raw)
    ensure(input.version === po.version, 'STALE_ORDER')
    ensure(po.status === 'Partial' && !po.tax && po.lines.every((l) => !l.taxBps), 'SHORT_CLOSE_BLOCKED')
    const open = await ctx.db.query(
      `SELECT 1 FROM genx.supplier_bills
      WHERE company=$1 AND branch=$2 AND purchase=$3 AND matched<>qty LIMIT 1`,
      [...ctx.scope, po.id],
    )
    ensure(!open.rowCount, 'OPEN_BILL_VARIANCE')
    const before = { lines: po.lines, total: po.total }
    po.lines = po.lines.filter((l) => l.received).map((l) => ({ ...l, qty: l.received }))
    po.total = po.lines.reduce((total, line) => total + line.qty * line.price, 0)
    const closed = await advance(ctx, po, 'Received')
    await ctx.db.query(
      'UPDATE genx.purchases SET original=$4,close_note=$5 WHERE company=$1 AND branch=$2 AND id=$3',
      [...ctx.scope, po.id, before, input.note],
    )
    return { ...closed, note: input.note }
  }
  const { version } = transition.parse(raw)
  ensure(version === po.version, 'STALE_ORDER')
  if (action === 'order') return submit(ctx, po)
  ensure(['Draft', 'Ordered'].includes(po.status), 'CANNOT_CANCEL')
  return advance(ctx, po, 'Cancelled')
}
