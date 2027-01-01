import { randomUUID } from 'node:crypto'
import { benefits } from './loyalty.ts'
import { z } from 'zod'
import { ensure, price, qty, skuProfile, type Context } from './stock.ts'
import { groupTree, identifier } from './tyres.ts'
import { readGroups } from './catalogue.ts'
import { bill, lineShare, lowestPrice, lkr, type Tax } from './pricing.ts'
import type { Policy } from './books.ts'

const positive = lkr.min(1)
const party = z.uuid()
const version = z.int().nonnegative().max(2147483645)
const priceRule = z
  .strictObject({
    id: z.uuid().optional(),
    version,
    kind: z.enum(['Dealer', 'Contract', 'Offer']),
    party: party.optional(),
    sku: identifier.optional(),
    starts: z.iso.date(),
    ends: z.iso.date(),
    price: price.optional(),
    discountBps: z.int().min(1).max(10000).optional(),
    active: z.boolean().default(true),
  })
  .refine(
    (r) =>
      r.starts <= r.ends &&
      (r.kind === 'Offer') === !r.party &&
      (r.kind === 'Dealer' ? !!r.discountBps && !r.sku && !r.price : !!r.sku && !!r.price && !r.discountBps),
  )
const lines = z
  .array(z.strictObject({ sku: identifier, qty }))
  .min(1)
  .max(30)
export const commercialInputs = {
  rate: priceRule,
  terms: z.strictObject({ party, version, enabled: z.boolean(), limit: lkr, days: z.int().min(1).max(365) }),
  quote: z.strictObject({
    lines,
    party: party.optional(),
    discount: lkr.default(0),
    freight: lkr.default(0),
    expectedTotal: positive.optional(),
    validUntil: z.iso.date().optional(),
  }),
  allocation: z.strictObject({ id: z.uuid(), sku: identifier, start: z.int().nonnegative().default(0), qty }),
  hold: z.strictObject({ id: z.uuid() }),
  release: z.strictObject({ id: z.uuid(), note: z.string().trim().min(1).max(200) }),
}

async function customer(ctx: Context, account: string) {
  const row = await ctx.db.query(
    `SELECT 1 FROM genx.accounts a JOIN genx.memberships m
    ON m.company=a.company AND m.account=a.id WHERE a.company=$1 AND m.branch=$2
    AND a.id=$3 AND a.role='Customer' AND a.active AND m.employed FOR SHARE`,
    [...ctx.scope, account],
  )
  ensure(row.rowCount, 'CUSTOMER_NOT_FOUND', 404)
}

export async function availableCredit(ctx: Context, id: string) {
  await customer(ctx, id)
  const { rows } = await ctx.db.query(
    `SELECT c.enabled,c.ceiling::float8 AS "limit",c.days,c.version,
      coalesce(sum(e.outstanding),0)::float8 AS used,coalesce(bool_or(e.due<$4),false) AS overdue
    FROM genx.credit_terms c LEFT JOIN genx.credit_exposure e ON e.company=c.company AND e.branch=c.branch
      AND e.party=c.party AND NOT e.released AND e.outstanding>0
    WHERE c.company=$1 AND c.branch=$2 AND c.party=$3 GROUP BY c.company,c.branch,c.party`,
    [...ctx.scope, id, ctx.day],
  )
  const pending = await ctx.db.query(
    `SELECT EXISTS(SELECT 1 FROM genx.balances WHERE company=$1 AND branch=$2 AND party=$3 AND pending>0) AS blocked`,
    [...ctx.scope, id],
  )
  const uncleared = pending.rows[0].blocked
  const terms = rows[0] ?? { enabled: false, limit: 0, days: 30, version: 0, used: 0, overdue: false }
  return {
    party: id,
    ...terms,
    uncleared,
    available: terms.enabled && !terms.overdue && !uncleared ? Math.max(0, terms.limit - terms.used) : 0,
  }
}

async function buildQuote(ctx: Context, raw: unknown, policy: Policy, preview = false, redeem = 0) {
  const input = commercialInputs.quote.parse(raw)
  const { db, scope, actor, day } = ctx
  const expiry = input.validUntil ?? day
  ensure(expiry >= day && Date.parse(expiry) - Date.parse(day) <= 90 * 86400000, 'BAD_EXPIRY', 422)
  ensure(new Set(input.lines.map((l) => l.sku)).size === input.lines.length, 'DUPLICATE_SKU', 422)
  if (input.party) await customer(ctx, input.party)
  const { rows } = await db.query(
    `SELECT id,kind,sku,price,discount_bps,ends::text AS ends FROM genx.price_rules
    WHERE company=$1 AND branch=$2 AND active AND starts<=$3 AND ends>=$3 AND (party IS NULL OR party=$4)
    ORDER BY kind,id`,
    [...scope, day, input.party],
  )
  const tree = groupTree(await readGroups(db, scope))
  const lines: {
    sku: string
    qty: number
    brand: string
    name: string
    size: string
    price: number
    source: string
    list: number
    cost: number | null
  }[] = []
  for (const item of input.lines) {
    const product = await skuProfile(ctx, item.sku)
    const list = product.price
    ensure(
      product.published &&
        tree.get(product.tyreGroup)?.every((g) => g.visible) &&
        product.availability !== 'unavailable' &&
        Number.isSafeInteger(list) &&
        list > 0 &&
        list <= 100000000,
      'NOT_PRICED',
      422,
    )
    const eligible = rows.filter((r) => !r.sku || r.sku === item.sku)
    const terms = lowestPrice(list, eligible)
    if (!policy.marginBps) {
      lines.push({
        ...item,
        brand: product.brand,
        name: product.name,
        size: product.size,
        ...terms,
        list,
        cost: null,
      })
      continue
    }
    const lots = await db.query(
      `SELECT l.cost::float8 AS cost,count(*)::int AS qty FROM genx.lots l JOIN genx.units u
      ON l.company=u.company AND l.branch=u.branch AND l.id=u.lot
      WHERE l.company=$1 AND l.branch=$2 AND l.sku=$3 AND u.location IN ('shop','depot')
        AND NOT l.held AND (u.expires_at IS NULL OR u.expires_at<=now())
      GROUP BY l.posted,l.cost ORDER BY l.posted`,
      [...scope, item.sku],
    )
    let needed = item.qty,
      cost = 0
    for (const lot of lots.rows) {
      const take = Math.min(lot.qty, needed)
      cost += take * lot.cost
      needed -= take
      if (!needed) break
    }
    lines.push({
      ...item,
      brand: product.brand,
      name: product.name,
      size: product.size,
      ...terms,
      list,
      cost: needed ? null : cost,
    })
  }
  const base = lines.reduce((value, x) => value + x.qty * x.price, 0)
  const reward = input.party ? await benefits(ctx, input.party, base, redeem) : null
  ensure(!redeem || (reward && input.party === actor && ctx.role === 'Customer'), 'CUSTOMER_ONLY', 403)
  const discount = input.discount + redeem
  const invoice = bill(base, policy.rules, day, false, discount)
  const freight = reward?.free ? 0 : input.freight
  const grand = invoice.grand + freight
  ensure(grand <= 1e12, 'TOTAL_TOO_LARGE', 422)
  ensure(input.expectedTotal === undefined || input.expectedTotal === grand, 'TOTAL_CHANGED')
  const priced = lines.map((l) => {
    const net = l.price * l.qty - lineShare(lines, l.sku, discount, 0, l.qty)
    const below =
      policy.marginBps > 0 &&
      (l.cost === null || BigInt(net) * BigInt(10000 - policy.marginBps) < BigInt(l.cost) * 10000n)
    return { ...l, net, below }
  })
  const id = randomUUID()
  const reason = priced.some((l) => l.below) ? 'Margin' : input.discount ? 'Discount' : null
  let approval: string | null = null
  if (reason && !preview) {
    const review = await db.query(
      `INSERT INTO genx.approvals(company,branch,requester,requester_role,reason,reference,amount,note)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [...scope, actor, ctx.role, reason, 'QT-' + id, grand, 'Check ' + reason + ' for quote ' + id],
    )
    approval = review.rows[0].id
  }
  const snapshot = {
    ...invoice,
    benefits: reward,
    grand,
    freight,
    day,
    lines: priced,
    policyVersion: policy.version,
    marginBps: policy.marginBps,
    reason,
  }
  if (!preview)
    await db.query(
      `INSERT INTO genx.estimates(company,branch,id,actor,party,valid_until,snapshot,approval)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [...scope, id, actor, input.party, expiry, snapshot, approval],
    )
  return { id, ...snapshot, lines: priced.map(({ cost, ...line }) => line), validUntil: expiry, approval }
}

export async function commercial(ctx: Context, name: string, data: unknown, policy: Policy, redeem = 0) {
  const { db, scope, day, actor } = ctx
  if (name === 'quote' || name === 'preview') return buildQuote(ctx, data, policy, name === 'preview', redeem)
  if (name === 'rate') {
    const row = priceRule.parse(data)
    if (row.party) await customer(ctx, row.party)
    if (row.sku) await skuProfile(ctx, row.sku)
    const result = await db.query(
      `INSERT INTO genx.price_rules(company,branch,id,kind,party,sku,starts,ends,price,discount_bps,active)
      SELECT $1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11 WHERE $12::int=0 OR EXISTS
        (SELECT 1 FROM genx.price_rules WHERE company=$1 AND branch=$2 AND id=$3 AND version=$12)
      ON CONFLICT(company,branch,id) DO UPDATE SET starts=$7,ends=$8,price=$9,discount_bps=$10,active=$11,
        version=genx.price_rules.version+1 WHERE genx.price_rules.version=$12 AND genx.price_rules.kind=$4
        AND genx.price_rules.party IS NOT DISTINCT FROM $5 AND genx.price_rules.sku IS NOT DISTINCT FROM $6
      RETURNING id,version`,
      [
        ...scope,
        row.id ?? randomUUID(),
        row.kind,
        row.party,
        row.sku,
        row.starts,
        row.ends,
        row.price,
        row.discountBps,
        row.active,
        row.version,
      ],
    )
    ensure(result.rowCount, 'STALE_OR_CHANGED_RULE')
    return result.rows[0]
  }
  if (name === 'terms') {
    const input = commercialInputs.terms.parse(data)
    const current = await availableCredit(ctx, input.party)
    ensure(current.version === input.version, 'STALE_CREDIT')
    await db.query(
      `INSERT INTO genx.credit_terms(company,branch,party,enabled,ceiling,days)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(company,branch,party) DO UPDATE SET
        enabled=$4,ceiling=$5,days=$6,version=genx.credit_terms.version+1`,
      [...scope, input.party, input.enabled, input.limit, input.days],
    )
    return { id: input.party, ...(await availableCredit(ctx, input.party)) }
  }
  if (name === 'release') {
    const input = commercialInputs.release.parse(data)
    const changed = await db.query(
      `UPDATE genx.credit_exposure SET released=true
      WHERE company=$1 AND branch=$2 AND estimate=$3 AND NOT released AND outstanding=amount AND NOT EXISTS (SELECT 1 FROM genx.orders WHERE company=$1 AND branch=$2 AND estimate=$3)`,
      [...scope, input.id],
    )
    ensure(changed.rowCount, 'HOLD_UNAVAILABLE')
    return { id: input.id, released: true }
  }
  const { id } = commercialInputs.hold.parse(
    name === 'allocation' ? { id: commercialInputs.allocation.parse(data).id } : data,
  )
  const { rows } = await db.query(
    `SELECT q.snapshot,q.actor,q.party,q.valid_until::text AS until,a.status,a.reviewer
    FROM genx.estimates q LEFT JOIN genx.approvals a ON a.company=q.company AND a.branch=q.branch AND a.id=q.approval
    WHERE q.company=$1 AND q.branch=$2 AND q.id=$3`,
    [...scope, id],
  )
  const q = rows[0]
  ensure(q && (q.actor === actor || ctx.role !== 'Sales'), 'UNKNOWN_QUOTE', 404)
  const snapshot = q.snapshot
  if (name === 'allocation') {
    const { sku, start, qty } = commercialInputs.allocation.parse(data)
    const slice = (amount: number) => lineShare(snapshot.lines, sku, amount, start, qty)
    const discount = slice(snapshot.discount)
    const charges = snapshot.charges.map((x: Tax & { amount: number }) => ({ ...x, amount: slice(x.amount) }))
    const gross = snapshot.lines.find((l: { sku: string }) => l.sku === sku).price * qty
    const tax = charges.reduce(
      (n: number, x: Tax & { amount: number }) => n + (x.kind === 'Levy' ? 0 : x.amount),
      0,
    )
    return { id, sku, start, qty, gross, discount, charges, tax, refund: gross - discount + tax }
  }
  ensure(q.party && q.until >= day, 'INVALID_CREDIT_QUOTE')
  ensure(!snapshot.reason || (q.status === 'Approved' && q.reviewer !== q.actor), 'REVIEW_REQUIRED')
  ensure(snapshot.policyVersion === policy.version, 'REPRICE_REQUIRED')
  ensure(policy.tenders.counter.includes('On account'), 'CREDIT_DISABLED')
  const existing = await db.query(
    'SELECT 1 FROM genx.orders WHERE company=$1 AND branch=$2 AND estimate=$3 UNION ALL SELECT 1 FROM genx.credit_exposure WHERE company=$1 AND branch=$2 AND estimate=$3',
    [...scope, id],
  )
  ensure(!existing.rowCount, 'QUOTE_ALREADY_USED')
  const terms = await availableCredit(ctx, q.party)
  ensure(snapshot.grand <= terms.available, 'CREDIT_UNAVAILABLE')
  const result = await db.query(
    `INSERT INTO genx.credit_exposure(company,branch,party,estimate,amount,outstanding,due)
    VALUES($1,$2,$3,$4,$5,$5,$6::date+$7::int) RETURNING due::text`,
    [...scope, q.party, id, snapshot.grand, day, terms.days],
  )
  return { id, due: result.rows[0].due, amount: snapshot.grand, remaining: terms.available - snapshot.grand }
}
