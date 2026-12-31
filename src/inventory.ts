import type { IncomingMessage } from 'node:http'
import { z } from 'zod'
import { readJson, RequestError } from './request.ts'
import { changeStock, ensure, stockSchemas, type Context } from './stock.ts'
import { orderSchemas, purchase } from './purchasing.ts'
import { acceptTransfer, dispatch, transferSchemas } from './transfers.ts'

const schemas = { ...orderSchemas, ...stockSchemas, ...transferSchemas }
const view = [
  'bids',
  'counts',
  'suppliers',
  'purchases',
  'receipts',
  'bills',
  'lots',
  'movements',
  'transfers',
  'balances',
  'units',
]
const prefix = '/api/v1/branches/:branch/'
const documents = ['receipts', 'order', 'cancel', 'close', 'bills', 'recheck', 'correct']
export const inventoryRoutes = new Map<string, string>()
for (const name of view) inventoryRoutes.set(prefix + name, 'GET')
for (const name of Object.keys(schemas)) {
  const route = documents.includes(name)
    ? 'purchases/:id/' + name
    : name === 'accept'
      ? 'transfers/:id/accept'
      : name + '/:command'
  inventoryRoutes.set(prefix + route, 'POST')
}

export function inventoryPath(path: string, method?: string) {
  const match =
    /^\/api\/v1\/branches\/([A-Za-z0-9_-]{1,100})\/([a-z]+)(?:\/([a-f0-9-]{36})\/([a-z]+))?$/.exec(path)
  if (!match) return null
  const [, branch, resource, id, action] = match
  const name = action ?? resource!
  const route =
    prefix + (id ? resource + '/:id/' + action : resource + (method === 'POST' ? '/:command' : ''))
  if (!inventoryRoutes.has(route)) return null
  return { route, branch, name, id }
}

export function inventoryAction(name: string, writing: boolean) {
  if (name === 'close') return 'controlStock'
  if (name === 'reconcile') return 'review'
  if (name === 'balances') return 'checkAvailability'
  if (['bills', 'correct', 'recheck'].includes(name) && writing) return 'matchBill'
  if (!writing)
    return ['bids', 'purchases', 'suppliers', 'receipts', 'bills'].includes(name)
      ? 'purchaseRead'
      : 'stockRead'
  if (['opening', 'remove', 'lot', 'transfers', 'accept', 'reconcile'].includes(name)) return 'controlStock'
  if (Object.hasOwn(stockSchemas, name)) return 'stock'
  return 'Purchase'
}

export async function inventoryInput(req: IncomingMessage) {
  const route = inventoryPath(req.url!.split('?')[0]!, req.method)!
  if (req.method === 'GET') return { ...route, data: null, key: null }
  const key = req.headers['idempotency-key']
  ensure(typeof key === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(key), 'IDEMPOTENCY_KEY_REQUIRED', 400)
  if (route.id) ensure(z.uuid().safeParse(route.id).success, 'INVALID_ID', 400)
  const schema = schemas[route.name as keyof typeof schemas]
  const body = await readJson(req, Object.keys(schema.shape))
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new RequestError(400, 'INVALID_BODY')
  return { ...route, key, data: parsed.data }
}

const queries: Record<string, string> = {
  bids: `SELECT id,sku,supplier,qty,price::float8 AS price,freight::float8 AS freight,(qty*price+freight)::float8 AS landed,
    terms,minimum,arrival::text,expiry::text,purchase,reason FROM genx.bids WHERE company=$1 AND branch=$2
    ORDER BY sku,qty,landed,id`,
  counts: `SELECT id,lot,location,expected,counted,version,operator,reviewer,status,reason,decision_note FROM genx.counts
    WHERE company=$1 AND branch=$2 ORDER BY created_at DESC,id`,
  suppliers:
    'SELECT id,name,phone,email,address,active,version FROM genx.suppliers WHERE company=$1 AND branch=$2 ORDER BY name,id',
  purchases: `SELECT p.id,p.supplier,p.author,p.lines,p.fiscal,p.original,p.close_note,p.total::float8 AS total,p.tax::float8 AS tax,
    p.status,p.version,p.created_at,a.id AS approval,a.status AS review_status FROM genx.purchases p
    LEFT JOIN genx.approvals a ON a.company=p.company AND a.branch=p.branch AND a.reason='Purchase'
      AND a.reference='PO-' || p.id::text
    WHERE p.company=$1 AND p.branch=$2 ORDER BY p.created_at DESC,p.id`,
  receipts: `SELECT id,purchase,actor,lines,net::float8 AS net,input_tax::float8 AS input_tax,extras::float8 AS extras,created_at
    FROM genx.receipts WHERE company=$1 AND branch=$2 ORDER BY created_at DESC,id`,
  bills: `SELECT purchase,bill,sku,qty,price::float8 AS price,matched,qty-matched AS variance
    FROM genx.supplier_bills WHERE company=$1 AND branch=$2 ORDER BY bill,sku,purchase`,
  lots: `SELECT l.id,l.code,l.sku,l.cost::float8 AS cost,l.bin,l.dot,l.held,l.origin,l.receipt,l.version,l.posted,
    count(*) FILTER (WHERE location='shop')::int AS shop,
    count(*) FILTER (WHERE location='depot')::int AS depot,
    count(*) FILTER (WHERE expires_at>now())::int AS reserved,
    count(*) FILTER (WHERE location IN ('shop','depot') AND NOT l.held
      AND (expires_at IS NULL OR expires_at<=now()))::int AS free
    FROM genx.lots l LEFT JOIN genx.units u ON u.company=l.company AND u.branch=l.branch AND u.lot=l.id
    WHERE l.company=$1 AND l.branch=$2 GROUP BY l.company,l.branch,l.id ORDER BY l.posted`,
  movements: `SELECT seq,lot,actor,action,reference,location,delta,reason,created_at FROM genx.movements
    WHERE company=$1 AND branch=$2 ORDER BY seq DESC`,
  transfers: `SELECT source,destination,id,sku,qty,received,qty-received AS remaining,version,created_at,
    CASE WHEN qty=received THEN 'Received' WHEN received=0 THEN 'In transit' ELSE 'Short receipt' END AS status
    FROM genx.transfers WHERE company=$1 AND (source=$2 OR destination=$2) ORDER BY created_at DESC,id`,
  balances: `SELECT sku,on_hand,free FROM genx.stock_levels WHERE company=$1 AND branch=$2 ORDER BY sku`,
  units: `SELECT id,lot,serial,location,transfer,CASE WHEN expires_at>now() THEN reservation END AS reservation,
    CASE WHEN expires_at>now() THEN expires_at END AS expires_at FROM genx.units
    WHERE company=$1 AND branch=$2 AND location <> 'removed' ORDER BY id`,
}

export async function inventory(
  ctx: Context,
  input: Awaited<ReturnType<typeof inventoryInput>>,
  req: IncomingMessage,
  audit: (action: string, target: string, details: object) => Promise<void>,
) {
  const { name, id, data, key } = input
  const { db, scope, actor } = ctx
  if (!data || !key) {
    const query = new URLSearchParams(req.url?.split('?')[1])
    const page = z
      .strictObject({
        offset: z
          .string()
          .regex(/^\d{1,7}$/)
          .optional(),
        limit: z
          .string()
          .regex(/^[1-9]\d?$|^100$/)
          .optional(),
      })
      .safeParse(Object.fromEntries(query))
    ensure(page.success && new Set(query.keys()).size === query.size, 'INVALID_FILTERS', 400)
    const offset = Number(page.data.offset ?? 0)
    const limit = Number(page.data.limit ?? 50)
    const result = await db.query(queries[name] + ' LIMIT $3 OFFSET $4', [...scope, limit + 1, offset])
    return {
      status: 200,
      body: {
        items: result.rows.slice(0, limit),
        nextOffset: result.rows.length > limit ? offset + limit : null,
      },
    }
  }
  // One lock per writing branch. Destination receipts lock the transfer and source lot separately.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)])
  const command = { name, id, data }
  const previously = await db.query(
    `SELECT result, command=$5::jsonb AS same FROM genx.inventory_commands
    WHERE company=$1 AND branch=$2 AND actor=$3 AND key=$4`,
    [...scope, actor, key, command],
  )
  if (previously.rowCount) {
    ensure(previously.rows[0].same, 'KEY_REUSED')
    return previously.rows[0].result
  }
  const body = Object.hasOwn(orderSchemas, name)
    ? await purchase(ctx, name, id, data)
    : name === 'transfers'
      ? await dispatch(ctx, data)
      : name === 'accept'
        ? await acceptTransfer(ctx, id!, data)
        : await changeStock(ctx, name, data)
  const status =
    ['receipts', 'purchases', 'transfers', 'reserve', 'opening', 'bills', 'bids', 'award', 'counts'].includes(
      name,
    ) ||
    (name === 'suppliers' && !('id' in data))
      ? 201
      : 200
  const response = { status, body }
  await audit('inventory_' + name, body.id, {
    bill: 'bill' in body ? body.bill : undefined,
    sku: 'sku' in body ? body.sku : undefined,
    held: 'held' in body ? body.held : undefined,
    bin: 'bin' in body ? body.bin : undefined,
    previous: 'previous' in body ? body.previous : undefined,
    note: 'note' in body ? body.note : undefined,
    approval: 'approval' in body ? body.approval : undefined,
    version: 'version' in body ? body.version : undefined,
    reason: 'reason' in data ? data.reason : undefined,
  })
  await db.query(
    `INSERT INTO genx.inventory_commands(company,branch,actor,key,command,result)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [...scope, actor, key, command, response],
  )
  return response
}
