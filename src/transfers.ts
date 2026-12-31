import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  addLot,
  movement,
  lockLot,
  ensure,
  qty,
  selectUnits,
  skuProfile,
  version,
  type Context,
} from './stock.ts'

export const transferSchemas = {
  transfers: z.strictObject({
    destination: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    lot: z.uuid(),
    version,
    qty,
    serials: z.array(z.string().trim().toUpperCase().min(1).max(64)).max(500).optional(),
  }),
  accept: z.strictObject({ version, qty, note: z.string().trim().max(200).default('') }),
}

async function checkDestination(ctx: Context, sku: string, destination: string) {
  const source = await skuProfile(ctx, sku)
  const target = await skuProfile(ctx, sku, destination)
  for (const key of ['brand', 'name', 'size', 'construction', 'rating', 'loadIndex', 'speedSymbol', 'rim'])
    ensure(source[key] === target[key], 'DESTINATION_SPEC_MISMATCH')
}

export async function dispatch(ctx: Context, raw: unknown) {
  const data = transferSchemas.transfers.parse(raw)
  const { db, scope } = ctx
  const [company, branch] = scope
  ensure(data.destination !== branch, 'SAME_BRANCH', 422)
  const dest = await db.query('SELECT 1 FROM genx.branches WHERE company=$1 AND id=$2 AND active FOR SHARE', [
    company,
    data.destination,
  ])
  ensure(dest.rowCount, 'UNKNOWN_DESTINATION', 404)
  const lot = await lockLot(ctx, data.lot, data.version)
  await checkDestination(ctx, lot.sku, data.destination)
  const units = await selectUnits(ctx, lot.sku, 'depot', data.qty, data.lot, data.serials)
  const id = randomUUID()
  await db.query(
    `INSERT INTO genx.transfers(company,source,destination,id,lot,sku,qty)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [...scope, data.destination, id, data.lot, lot.sku, data.qty],
  )
  await db.query(
    `UPDATE genx.units SET location='transit',transfer=$4,reservation=null,expires_at=null
    WHERE company=$1 AND branch=$2 AND id=ANY($3::bigint[])`,
    [...scope, units.map((u) => u.id), id],
  )
  await db.query('UPDATE genx.lots SET version=version+1 WHERE company=$1 AND branch=$2 AND id=$3', [
    ...scope,
    data.lot,
  ])
  await movement(ctx, data.lot, 'Dispatch', id, 'depot', -data.qty)
  return { id, version: 1, status: 'In transit', remaining: data.qty }
}

export async function acceptTransfer(ctx: Context, id: string, raw: unknown) {
  const data = transferSchemas.accept.parse(raw)
  const { db, scope } = ctx
  const result = await db.query(
    `SELECT x.*,l.cost::float8 AS original_cost,l.dot,l.held,l.origin
    FROM genx.transfers x JOIN genx.lots l ON l.company=x.company AND l.branch=x.source AND l.id=x.lot
    WHERE x.company=$1 AND x.destination=$2 AND x.id=$3 FOR UPDATE OF x,l`,
    [...scope, id],
  )
  const row = result.rows[0]
  ensure(row, 'UNKNOWN_TRANSFER', 404)
  ensure(!row.held, 'ORIGIN_ON_HOLD')
  ensure(row.version === data.version, 'STALE_TRANSFER')
  ensure(data.qty <= row.qty - row.received, 'EXCESS_TRANSFER')
  const remaining = row.qty - row.received - data.qty
  ensure(!remaining || data.note, 'SHORT_NOTE_REQUIRED', 422)
  await checkDestination({ ...ctx, scope: [scope[0], row.source] }, row.sku, scope[1])
  const lot = await addLot(
    ctx,
    row.sku,
    0,
    row.original_cost,
    'depot',
    { dot: row.dot },
    undefined,
    row.origin,
  )
  const moved = await db.query(
    `UPDATE genx.units SET branch=$2,lot=$3,location='depot',transfer=null
    WHERE id IN (SELECT id FROM genx.units WHERE company=$1 AND transfer=$4 AND location='transit'
      ORDER BY id LIMIT $5 FOR UPDATE)`,
    [...scope, lot, id, data.qty],
  )
  ensure(moved.rowCount === data.qty, 'TRANSIT_MISMATCH')
  await db.query(
    `UPDATE genx.transfers SET received=received+$4,version=version+1
    WHERE company=$1 AND destination=$2 AND id=$3`,
    [...scope, id, data.qty],
  )
  await movement(ctx, lot, 'Transfer in', id, 'depot', data.qty, data.note)
  return { id, lot, version: row.version + 1, status: remaining ? 'Short receipt' : 'Received', remaining }
}
