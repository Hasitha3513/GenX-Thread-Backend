import { z } from 'zod'
import { ensure, type Context } from './stock.ts'
const limit = z.int().min(1).max(1000000000)
export const planShape = z
  .strictObject({
    active: z.boolean(),
    unit: limit,
    minimum: limit,
    cap: limit.max(100),
    silver: limit,
    gold: limit,
    silverBonus: z.int().min(0).max(500),
    goldBonus: z.int().min(0).max(500),
    freeDelivery: z.boolean(),
  })
  .refine((p) => p.gold > p.silver)
const defaults = {
  version: 0,
  plan: {
    active: true,
    unit: 100,
    minimum: 100,
    cap: 20,
    silver: 5000,
    gold: 15000,
    silverBonus: 25,
    goldBonus: 50,
    freeDelivery: true,
  },
  statements: { customer: true, sales: true, accounts: true, days: 0 },
}
export async function settings(ctx: Context): Promise<typeof defaults> {
  const result = await ctx.db.query(
    'SELECT version,plan,statements FROM genx.customer_settings WHERE company=$1 AND branch=$2',
    ctx.scope,
  )
  return result.rows[0] ?? defaults
}

type Rule = { unit: number; bonus: number; tier: string }
type Event = {
  points: number
  kind: string
  sale: string | null
  day: string
  expires: string | null
  reminder: string | null
}
export function wallet(events: Event[], plan: typeof defaults.plan, day: string) {
  // Restore the original expiry when a redemption is cancelled or returned.
  type Grant = { left: number; until: string; reminder: string }
  const grants: Grant[] = []
  const uses = new Map<string, { grant: Grant; used: number }[]>()
  let balance = 0,
    lifetime = 0
  for (const e of events) {
    let points = e.points
    if (e.kind === 'Earned' || e.kind === 'Adjustment') lifetime += points
    if (e.expires) {
      grants.push({ left: points, until: e.expires, reminder: e.reminder ?? e.expires })

      continue
    }
    if (e.kind === 'Redeemed' && e.sale) {
      const allocations = []
      grants.sort((a, b) => a.until.localeCompare(b.until))
      for (const g of grants) {
        if (!points) break
        if (g.until < e.day || !g.left) continue
        const used = Math.min(g.left, -points)
        g.left -= used
        points += used
        allocations.push({ grant: g, used })
      }
      uses.set(e.sale, allocations)
    }
    if (e.kind === 'Restored' && e.sale) {
      for (const allocation of uses.get(e.sale) ?? []) {
        const back = Math.min(points, allocation.used)
        allocation.grant.left += back
        allocation.used -= back
        points -= back
      }
    }
    balance += points
  }
  const active = grants.filter((g) => g.left && g.until >= day)
  balance += active.reduce((sum, g) => sum + g.left, 0)
  ensure(Number.isSafeInteger(balance) && Number.isSafeInteger(lifetime), 'POINTS_RANGE')
  const tier = lifetime >= plan.gold ? 'Gold' : lifetime >= plan.silver ? 'Silver' : 'Member'
  const bonus = tier === 'Gold' ? plan.goldBonus : tier === 'Silver' ? plan.silverBonus : 0
  return {
    balance,
    lifetime,
    tier,
    bonus,
    unit: plan.unit,
    free: plan.active && plan.freeDelivery && tier === 'Gold',
    next: tier === 'Gold' ? null : tier === 'Silver' ? plan.gold : plan.silver,
    expiring: active.filter((g) => g.reminder <= day).map(({ left, until }) => ({ left, until })),
  }
}
export async function history(ctx: Context, party: string) {
  const result = await ctx.db.query<Event>(
    `SELECT sale,day::text,kind,points::float8 AS points,note,expires::text,reminder::text FROM genx.reward_events
 WHERE company=$1 AND branch=$2 AND party=$3 ORDER BY seq`,
    [...ctx.scope, party],
  )
  return result.rows
}
export async function benefits(ctx: Context, party: string, base: number, redeem: number) {
  const { plan } = await settings(ctx)
  const info = wallet(await history(ctx, party), plan, ctx.day)
  ensure(Number.isSafeInteger(base) && base > 0, 'INVALID_BASKET', 422)
  const maximum = plan.active ? Math.min(info.balance, Math.floor((base * plan.cap) / 100), base - 1) : 0
  const available = maximum >= plan.minimum ? maximum : 0
  ensure(!redeem || (redeem >= plan.minimum && redeem <= available), 'CHECK_REDEMPTION', 422)
  return {
    rule: plan.active ? { tier: info.tier, unit: info.unit, bonus: info.bonus } : null,
    redeem,
    available,
    free: info.free,
  }
}
async function points(
  ctx: Context,
  party: string,
  sale: string | null,
  kind: string,
  value: number,
  note: string,
  expires?: string,
  reminder?: string,
) {
  if (value)
    await ctx.db.query(
      `INSERT INTO genx.reward_events(company,branch,party,actor,day,sale,kind,points,note,expires,reminder)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [...ctx.scope, party, ctx.actor, ctx.day, sale, kind, value, note, expires, reminder],
    )
}
export async function enrollSale(
  ctx: Context,
  id: string,
  party: string,
  reward: { rule: Rule | null; redeem: number },
) {
  if (!reward.rule) return
  await ctx.db.query(
    'INSERT INTO genx.member_sales(company,branch,sale,party,rule,redeemed) VALUES($1,$2,$3,$4,$5,$6)',
    [...ctx.scope, id, party, reward.rule, reward.redeem],
  )
  await points(ctx, party, id, 'Redeemed', -reward.redeem, 'Order redemption')
}
// Reconcile the affected sale in the finance transaction after each financial or fulfilment change.
export async function reconcile(
  ctx: Context,
  name: string,
  result: { id?: string; invoice?: string; status?: string },
) {
  let field = 'm.sale'
  let id = result.id
  if (name === 'receipt' || name === 'settle' || name === 'invoice') {
    field = 'i.id'
    id = result.invoice
  } else if (name === 'resolveReturn' && result.status === 'approved') field = 'r.id'
  else if (name !== 'deliver' && name !== 'cancel') return
  if (!id) return
  const { rows } = await ctx.db.query(
    `SELECT m.sale,m.party,m.rule,m.redeemed::float8 AS redeemed,o.status,i.id AS invoice,i.document,d.state,
 b.total=b.paid AS paid,
 (SELECT coalesce(sum((a.details->>'net')::numeric),0)::float8 FROM genx.returns a WHERE a.company=m.company AND a.branch=m.branch AND a.invoice=i.id AND a.status='approved') AS returned,
 (SELECT coalesce(sum((a.details->>'discount')::numeric),0)::float8 FROM genx.returns a WHERE a.company=m.company AND a.branch=m.branch AND a.invoice=i.id AND a.status='approved') AS restored,
 (SELECT coalesce(sum(v.points),0)::float8 FROM genx.reward_events v WHERE v.company=m.company AND v.branch=m.branch AND v.sale=m.sale AND v.kind IN ('Earned','Adjustment')) AS earned,
 (SELECT coalesce(sum(v.points),0)::float8 FROM genx.reward_events v WHERE v.company=m.company AND v.branch=m.branch AND v.sale=m.sale AND v.kind='Restored') AS restored_before
 FROM genx.member_sales m JOIN genx.orders o ON (m.company,m.branch,m.sale)=(o.company,o.branch,o.id)
 LEFT JOIN genx.invoices i ON (o.company,o.branch,o.id)=(i.company,i.branch,i.sale)
 LEFT JOIN genx.balances b ON (b.company,b.branch,b.invoice)=(i.company,i.branch,i.id)
 LEFT JOIN genx.deliveries d ON (d.company,d.branch,d.sale)=(o.company,o.branch,o.id)
 LEFT JOIN genx.returns r ON (r.company,r.branch,r.invoice)=(i.company,i.branch,i.id) AND r.id=$3::uuid
 WHERE m.company=$1 AND m.branch=$2 AND ${field}=$3 AND (r.id IS NULL OR r.id=$3)`,
    [...ctx.scope, id],
  )
  const entry = rows[0]
  if (!entry) return
  const restored = entry.status === 'cancelled' ? entry.redeemed : Math.min(entry.redeemed, entry.restored)
  await points(ctx, entry.party, entry.sale, 'Restored', restored - entry.restored_before, 'Points returned')
  if (!entry.invoice) return
  const complete = entry.paid && (entry.document.delivery !== 'Delivery' || entry.state === 'Delivered')
  const net = Math.max(0, entry.document.merchandise - entry.returned)
  const earned = complete
    ? Number((BigInt(net) * BigInt(100 + entry.rule.bonus)) / (100n * BigInt(entry.rule.unit)))
    : 0
  await points(
    ctx,
    entry.party,
    entry.sale,
    entry.earned ? 'Adjustment' : 'Earned',
    earned - entry.earned,
    entry.earned ? 'Sales adjustment' : 'Purchase earned',
  )
}

export function grantPoints(
  ctx: Context,
  party: string,
  amount: number,
  note: string,
  expires?: string,
  reminder?: string,
) {
  return points(ctx, party, null, 'Award', amount, note, expires, reminder)
}
