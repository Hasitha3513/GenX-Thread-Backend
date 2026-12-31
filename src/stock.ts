import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PoolClient } from 'pg'
import type { Scope } from './catalogue.ts'
import { RequestError } from './request.ts'
import { identifier } from './tyres.ts'

export type Context = {
  db: PoolClient
  scope: Scope
  actor: string
  role: string
  day: string
  limit: number
}
export const qty = z.int().min(1).max(9999)
export const version = z.int().positive().max(2147483646)
export const text = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f\x7f]+$/)
export const location = z.enum(['depot', 'shop'])
export const price = z.int().min(1).max(100000000)
const serial = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{1,64}$/)
export const batch = {
  code: text.max(80).optional(),
  bin: text.max(64).optional(),
  dot: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
  serials: z.array(serial).max(500).optional(),
}
export type Batch = { code?: string; bin?: string; dot?: string; serials?: string[]; reason?: string }

export function ensure(ok: unknown, code: string, status = 409): asserts ok {
  if (!ok) throw new RequestError(status, code)
}

export function checkDot(dot: string, day: string) {
  const week = Number(dot.slice(0, 2))
  const year = 2000 + Number(dot.slice(2))
  const jan = new Date(Date.UTC(year, 0, 4))
  const start = new Date(+jan + (7 * (week - 1) - ((jan.getUTCDay() + 6) % 7)) * 86400000)
  ensure(
    week >= 1 &&
      week <= 53 &&
      new Date(+start + 3 * 86400000).getUTCFullYear() === year &&
      start.toISOString().slice(0, 10) <= day,
    'INVALID_DOT',
    422,
  )
}

export async function skuProfile(ctx: Context, sku: string, branch = ctx.scope[1]) {
  const { rows } = await ctx.db.query(
    `SELECT profile,published FROM genx.tyres
    WHERE company=$1 AND branch=$2 AND id=$3 FOR SHARE`,
    [ctx.scope[0], branch, sku],
  )
  const p = rows[0]?.profile
  ensure(
    p && !p.reference && !p.size.startsWith('Ask ') && !p.construction.startsWith('Ask '),
    'CHECK_SKU',
    422,
  )
  return {...p,published:rows[0].published}
}

export async function movement(
  ctx: Context,
  lot: string,
  action: string,
  reference: string,
  place: string,
  delta: number,
  reason = '',
) {
  await ctx.db.query(
    `INSERT INTO genx.movements(company,branch,actor,lot,action,reference,location,delta,reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [...ctx.scope, ctx.actor, lot, action, reference, place, delta, reason],
  )
}

export async function addLot(
  ctx: Context,
  sku: string,
  units: number,
  cost: number,
  place: string,
  data: Batch,
  receipt?: string,
  origin?: string,
) {
  if (data.dot) checkDot(data.dot, ctx.day)
  const id = randomUUID()
  const code = data.code ?? id
  await ctx.db.query(
    `INSERT INTO genx.lots(company,branch,id,sku,code,cost,receipt,origin,dot,bin)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [...ctx.scope, id, sku, code, cost, receipt, origin ?? id, data.dot, data.bin ?? ''],
  )
  if (units) {
    ensure(!data.serials || data.serials.length === units, 'SERIAL_COUNT', 422)
    await ctx.db.query(
      `INSERT INTO genx.units(company,branch,lot,location,serial)
      SELECT $1,$2,$3,$4,($5::text[])[i] FROM generate_series(1,$6::integer) i`,
      [...ctx.scope, id, place, data.serials ?? [], units],
    )
    await movement(ctx, id, receipt ? 'Receipt' : 'Adjustment', receipt ?? id, place, units, data.reason)
  }
  return id
}

export async function lockLot(ctx: Context, id: string, expected: number) {
  const { rows } = await ctx.db.query(
    `SELECT *,cost::float8 AS cost FROM genx.lots
    WHERE company=$1 AND branch=$2 AND id=$3 FOR UPDATE`,
    [...ctx.scope, id],
  )
  const row = rows[0]
  ensure(row, 'UNKNOWN_LOT', 404)
  ensure(row.version === expected, 'STALE_LOT')
  return row
}

export async function selectUnits(
  ctx: Context,
  sku: string,
  place: string,
  count: number,
  lot?: string,
  serials?: string[],
) {
  if (serials) ensure(serials.length === count && new Set(serials).size === count, 'SERIAL_COUNT', 422)
  const { rows } = await ctx.db.query<{ id: string; lot: string; cost: number }>(
    `
    SELECT u.id,l.id AS lot,l.cost::float8 AS cost FROM genx.lots l
    JOIN genx.units u ON u.company=l.company AND u.branch=l.branch AND u.lot=l.id
    WHERE l.company=$1 AND l.branch=$2 AND l.sku=$3 AND u.location=$4 AND NOT l.held
      AND (u.reservation IS NULL OR u.expires_at<=now()) AND ($5::uuid IS NULL OR l.id=$5)
      AND ($6::text[] IS NULL OR u.serial=ANY($6))
    ORDER BY l.posted,u.id LIMIT $7 FOR UPDATE OF l,u`,
    [...ctx.scope, sku, place, lot, serials, count],
  )
  ensure(rows.length === count, 'INSUFFICIENT_STOCK')
  return rows
}

const adjustment = z.strictObject({
  sku: identifier,
  qty,
  place: location,
  cost: price,
  reason: text,
  ...batch,
})
const lotChange = z.strictObject({
  lot: z.uuid(),
  version,
  held: z.boolean().optional(),
  bin: text.max(64).optional(),
  reason: text,
})
const pick = z.strictObject({ lot: z.uuid(), bin: text.max(64), serial: serial.optional(), place: location })
const allocation = z.strictObject({
  sku: identifier,
  qty,
  place: location,
  reason: text,
  lot: z.uuid().optional(),
  serials: z.array(serial).optional(),
  minutes: z.int().min(1).max(1440).optional(),
})
const release = z.strictObject({ reservation: z.uuid() })
const count = z.strictObject({
  lot: z.uuid(),
  version,
  place: location,
  counted: z.int().min(0).max(10000),
  reason: text,
})
const review = z.strictObject({ id: z.uuid(), approve: z.boolean(), note: text })
export const stockSchemas = {
  counts: count,
  reconcile: review,
  opening: adjustment,
  lot: lotChange,
  pick,
  move: allocation.omit({ minutes: true }),
  remove: allocation.omit({ minutes: true }),
  reserve: allocation.required({ minutes: true }),
  release,
}

export async function changeStock(ctx: Context, action: string, raw: unknown) {
  const { db, scope } = ctx
  if (action === 'counts') {
    const input = count.parse(raw)
    await lockLot(ctx, input.lot, input.version)
    const available = await db.query(
      `SELECT count(*)::int AS qty FROM genx.units
      WHERE company=$1 AND branch=$2 AND lot=$3 AND location=$4`,
      [...scope, input.lot, input.place],
    )
    const expected = available.rows[0].qty
    const result = await db.query(
      `INSERT INTO genx.counts(company,branch,lot,location,expected,counted,version,operator,reason,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,status`,
      [
        ...scope,
        input.lot,
        input.place,
        expected,
        input.counted,
        input.version,
        ctx.actor,
        input.reason,
        expected === input.counted ? 'Matched' : 'Pending',
      ],
    )
    return { id: String(result.rows[0].id), status: result.rows[0].status, expected }
  }
  if (action === 'reconcile') {
    const input = review.parse(raw)
    const result = await db.query(
      `SELECT * FROM genx.counts WHERE company=$1 AND branch=$2 AND id=$3
      AND status='Pending' FOR UPDATE`,
      [...scope, input.id],
    )
    const entry = result.rows[0]
    ensure(entry, 'COUNT_CLOSED_OR_UNKNOWN')
    ensure(entry.operator !== ctx.actor, 'INDEPENDENT_REVIEW', 403)
    const difference = entry.counted - entry.expected
    if (input.approve) {
      const lot = await lockLot(ctx, entry.lot, entry.version)
      ensure(!lot.held, 'LOT_HELD')
      if (difference > 0) {
        const tagged = await db.query(
          'SELECT 1 FROM genx.units WHERE company=$1 AND branch=$2 AND lot=$3 AND serial IS NOT NULL LIMIT 1',
          [...scope, entry.lot],
        )
        ensure(!tagged.rowCount, 'SERIAL_RECONCILIATION_REQUIRED')
        await db.query(
          `INSERT INTO genx.units(company,branch,lot,location)
          SELECT $1,$2,$3,$4 FROM generate_series(1,$5::integer)`,
          [...scope, entry.lot, entry.location, difference],
        )
      } else {
        const removed = await db.query(
          `UPDATE genx.units SET location='removed',reservation=null,expires_at=null
          WHERE id IN (SELECT id FROM genx.units WHERE company=$1 AND branch=$2 AND lot=$3 AND location=$4
          AND serial IS NULL AND (expires_at IS NULL OR expires_at<=now()) ORDER BY id LIMIT $5 FOR UPDATE)`,
          [...scope, entry.lot, entry.location, -difference],
        )
        ensure(removed.rowCount === -difference, 'CHECK_SERIALS_AND_HOLDS')
      }
      await db.query('UPDATE genx.lots SET version=version+1 WHERE company=$1 AND branch=$2 AND id=$3', [
        ...scope,
        entry.lot,
      ])
      await movement(ctx, entry.lot, 'Count', input.id, entry.location, difference, input.note)
    }
    const status = input.approve ? 'Approved' : 'Rejected'
    await db.query(
      `UPDATE genx.counts SET status=$4,reviewer=$5,decision_note=$6
      WHERE company=$1 AND branch=$2 AND id=$3`,
      [...scope, input.id, status, ctx.actor, input.note],
    )
    return { id: input.id, status, difference, note: input.note }
  }
  if (action === 'opening') {
    const data = adjustment.parse(raw)
    await skuProfile(ctx, data.sku)
    const id = await addLot(ctx, data.sku, data.qty, data.cost, data.place, data)
    return { id, version: 1, reason: data.reason }
  }
  if (action === 'lot') {
    const data = lotChange.parse(raw)
    ensure(data.held !== undefined || data.bin, 'EMPTY_CHANGE', 400)
    const prior = await lockLot(ctx, data.lot, data.version)
    await db.query(
      `UPDATE genx.lots SET held=coalesce($4,held), bin=coalesce($5,bin),version=version+1
      WHERE company=$1 AND branch=$2 AND id=$3`,
      [...scope, data.lot, data.held, data.bin],
    )
    return {
      ...data,
      id: data.lot,
      previous: { held: prior.held, bin: prior.bin },
      version: data.version + 1,
    }
  }
  if (action === 'pick') {
    const data = pick.parse(raw)
    const result = await db.query(
      `SELECT 1 FROM genx.lots l JOIN genx.units u ON l.company=u.company
      AND l.branch=u.branch AND l.id=u.lot WHERE l.company=$1 AND l.branch=$2 AND l.id=$3 AND l.bin=$4
      AND NOT l.held AND u.location=$5 AND ($6::text IS NULL OR u.serial=$6)
      AND (u.reservation IS NULL OR u.expires_at<=now()) LIMIT 1`,
      [...scope, data.lot, data.bin, data.place, data.serial],
    )
    ensure(result.rowCount, 'PICK_MISMATCH')
    return { id: data.lot, verified: true }
  }
  if (action === 'release') {
    const { reservation } = release.parse(raw)
    const { rows } = await db.query(
      `UPDATE genx.units SET reservation=null,expires_at=null
      WHERE company=$1 AND branch=$2 AND reservation=$3 AND NOT EXISTS (SELECT 1 FROM genx.orders WHERE company=$1 AND branch=$2 AND reservation=$3) RETURNING lot`,
      [...scope, reservation],
    )
    ensure(rows.length, 'UNKNOWN_RESERVATION', 404)
    await db.query(
      'UPDATE genx.lots SET version=version+1 WHERE company=$1 AND branch=$2 AND id=ANY($3::uuid[])',
      [...scope, rows.map((row) => row.lot)],
    )
    return { id: reservation, released: rows.length }
  }
  const data = stockSchemas[action as 'reserve' | 'remove' | 'move'].parse(raw)
  const { sku, qty, place, lot, serials, reason } = data
  const rows = await selectUnits(ctx, sku, place, qty, lot, serials)
  const id = randomUUID()
  const ids = rows.map((r) => r.id)
  const parts = new Map<string, number>()
  for (const row of rows) parts.set(row.lot, (parts.get(row.lot) ?? 0) + 1)
  const destination = place === 'depot' ? 'shop' : 'depot'
  if ('minutes' in data) {
    await db.query(
      `UPDATE genx.units SET reservation=$4,expires_at=now()+$5::int*interval '1 minute'
      WHERE company=$1 AND branch=$2 AND id=ANY($3::bigint[])`,
      [...scope, ids, id, data.minutes],
    )
  } else {
    await db.query(
      `UPDATE genx.units SET location=$4,reservation=null,expires_at=null
      WHERE company=$1 AND branch=$2 AND id=ANY($3::bigint[])`,
      [...scope, ids, action === 'move' ? destination : 'removed'],
    )
  }
  const allocations = []
  for (const [batch, units] of parts) {
    const changed = await db.query(
      `UPDATE genx.lots SET version=version+1 WHERE company=$1 AND branch=$2
      AND id=$3 RETURNING cost::float8 AS cost`,
      [...scope, batch],
    )
    allocations.push({ lot: batch, qty: units, cost: changed.rows[0].cost })
    if (action !== 'reserve') await movement(ctx, batch, action, id, place, -units, reason)
    if (action === 'move') await movement(ctx, batch, action, id, destination, units, reason)
  }
  return { id, allocations, reason }
}
