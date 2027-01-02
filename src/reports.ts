import { memberReport } from './customers.ts'
import { createHash, randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { RequestError } from './request.ts'

export const reportRoute = '/api/v1/branches/:branch/reports'
export function reportPath(path: string) {
  return /^\/api\/v1\/branches\/([a-zA-Z0-9_-]{1,100})\/reports(\.csv)?$/.exec(path.split('?')[0]!)
}

type Definition = { sql: string; amounts: string[]; numeric?: string[]; grants: string[]; snapshot?: boolean }
const finance = ['financeRead']
const stock = ['stockRead']
const sales = ['viewSales', 'financeRead']
const scoped = 'JOIN scope s USING(company,branch)'
const windowDay = 'BETWEEN s.first_day AND s.last_day'
const localDate = '(p.created_at AT TIME ZONE s.zone)::date'
const inPeriod = 'day BETWEEN s.first_day AND s.last_day'
const lotCounts = `SELECT l.sku,l.id,l.code,l.held,l.cost,
 count(*) FILTER(WHERE u.location='shop') AS shop,count(*) FILTER(WHERE u.location='depot') AS depot,
 count(*) FILTER(WHERE u.location IN ('shop','depot') AND NOT l.held AND (u.expires_at IS NULL OR u.expires_at<=now())) AS available
 FROM genx.lots l ${scoped} LEFT JOIN genx.units u ON (u.company,u.branch,u.lot)=(l.company,l.branch,l.id)
 GROUP BY l.company,l.branch,l.id`

// Only fixed queries and column names are used. Every data source joins the authenticated scope.
const definitions: Record<string, Definition> = {
  credits: {
    grants: [...sales, 'customerDesk', 'creditRead'],
    amounts: ['amount', 'outstanding'],
    snapshot: true,
    sql: `SELECT estimate AS id,party AS customer,due::text AS due,amount,outstanding,
      CASE WHEN due<s.today THEN 'Overdue' ELSE 'Current' END AS status
      FROM genx.credit_exposure e ${scoped} WHERE NOT released AND outstanding>0`,
  },
  settlements: {
    grants: ['financeRead', 'viewPayments'],
    amounts: ['receipts', 'payouts'],
    sql: `SELECT p.id::text||':'||e.version AS id,e.day::text AS date,p.method,e.state AS status,p.invoice,p.purchase,
      CASE WHEN p.invoice IS NOT NULL THEN p.amount ELSE 0 END AS receipts,
      CASE WHEN p.purchase IS NOT NULL THEN p.amount ELSE 0 END AS payouts
      FROM genx.payment_events e ${scoped}
      JOIN genx.payments p ON (p.company,p.branch,p.id)=(e.company,e.branch,e.payment)
      WHERE e.${inPeriod}`,
  },
  statement: {
    numeric: ['balance', 'ordinal'],
    grants: ['financeRead', 'customerDesk', 'creditRead'],
    amounts: ['debit', 'credit'],
    sql: `SELECT id,position AS ordinal,day AS date,kind,invoice,debit,credit,balance FROM jsonb_to_recordset($10::jsonb)
      AS statement_lines(id text,position int,day text,kind text,invoice uuid,debit bigint,credit bigint,balance bigint)`,
  },
  petty: {
    grants: ['financeRead', 'Expense'],
    amounts: ['amount'],
    sql: `
 SELECT id,(created_at AT TIME ZONE s.zone)::date::text AS date,department,reference,status,amount,note
 FROM genx.approvals p ${scoped} WHERE p.reason='Expense' AND (created_at AT TIME ZONE s.zone)::date ${windowDay}`,
  },
  income: {
    grants: finance,
    amounts: ['income', 'expenses', 'profit'],
    sql: `
 SELECT account AS id,CASE WHEN earning THEN sum(value) ELSE 0 END AS income,
 CASE WHEN earning THEN 0 ELSE -sum(value) END AS expenses,sum(value) AS profit
 FROM (SELECT account,account IN ('Other income','Sales') AS earning,value
 FROM genx.entries e ${scoped}
 CROSS JOIN LATERAL (VALUES (e.debit,-e.amount),(e.credit,e.amount)) sides(account,value)
 WHERE e.${inPeriod} AND account IN ('Other income','Sales','Operating expenses','Depreciation expense','Stock write-offs','Cost of sales','Levy expense')) flow
 GROUP BY account,earning`,
  },
  agents: {
    grants: ['agentBooks', 'financeRead'],
    amounts: ['amount', 'commission', 'incentive'],
    sql: `SELECT id,agent,month,day::text AS date,
 (snapshot->>'commission')::bigint AS commission,(snapshot->>'incentive')::bigint AS incentive,amount FROM genx.agent_payouts p ${scoped} WHERE p.${inPeriod}`,
  },
  sales: {
    grants: sales,
    amounts: ['gross'],
    sql: `SELECT i.id,i.day::text AS date,o.party AS customer,
 (i.document->>'balance')::bigint AS gross FROM genx.invoices i ${scoped} JOIN genx.orders o
 ON (o.company,o.branch,o.id)=(i.company,i.branch,i.sale) WHERE NOT (i.document ? 'opening') AND i.${inPeriod}`,
  },
  tyres: {
    grants: [...sales, 'stockRead'],
    amounts: ['units', 'revenue', 'cost', 'margin'],
    sql: `
 SELECT sku AS id, sum(qty) AS units,sum(net) AS revenue,sum(cost) AS cost,sum(net-cost) AS margin
 FROM (SELECT line->>'sku' AS sku,(line->>'qty')::bigint AS qty,(line->>'net')::bigint AS net,
 (SELECT sum(l.cost) FROM jsonb_array_elements(line->'units') u JOIN genx.lots l
 ON l.company=i.company AND l.branch=i.branch AND l.id=(u->>'lot')::uuid) AS cost
 FROM genx.invoices i ${scoped} CROSS JOIN LATERAL jsonb_array_elements(i.document->'lines') line
 WHERE NOT (i.document ? 'opening') AND i.${inPeriod}) sold GROUP BY sku`,
  },
  customers: {
    grants: [...sales, 'customerDesk'],
    amounts: ['orders', 'units', 'gross'],
    sql: `
 SELECT coalesce(o.party::text,'Walk-in') AS id,count(*) AS orders,
 sum((SELECT sum((l->>'qty')::int) FROM jsonb_array_elements(i.document->'lines') l)) AS units,
 sum((i.document->>'balance')::bigint) AS gross
 FROM genx.invoices i ${scoped} JOIN genx.orders o ON (o.company,o.branch,o.id)=(i.company,i.branch,i.sale)
 WHERE NOT (i.document ? 'opening') AND i.${inPeriod} GROUP BY o.party`,
  },
  cash: {
    grants: finance,
    amounts: ['entries', 'inflow', 'outflow', 'net'],
    sql: `
 SELECT source AS id,count(*) AS entries,sum(CASE WHEN debit='Cash' THEN amount ELSE 0 END) AS inflow,
 sum(CASE WHEN credit='Cash' THEN amount ELSE 0 END) AS outflow,
 sum(CASE WHEN debit='Cash' THEN amount ELSE -amount END) AS net
 FROM genx.entries e ${scoped} WHERE e.${inPeriod} AND (debit='Cash' OR credit='Cash') GROUP BY source`,
  },
  expenses: {
    grants: finance,
    amounts: ['amount'],
    sql: `
 SELECT seq::text AS id,day::text AS date,source,ref,note,
 CASE WHEN debit='Operating expenses' THEN amount ELSE -amount END AS amount
 FROM genx.entries e ${scoped} WHERE e.${inPeriod} AND 'Operating expenses' IN (debit,credit)`,
  },
  receivables: {
    snapshot: true,
    grants: [...sales, 'creditRead'],
    amounts: ['total', 'paid', 'pending', 'outstanding'],
    sql: `
 SELECT invoice AS id,day::text AS date,party AS customer,total,paid,pending,total-paid AS outstanding
 FROM genx.balances b ${scoped} WHERE total>paid`,
  },
  payables: {
    snapshot: true,
    grants: [...finance, 'purchaseRead'],
    amounts: ['total', 'paid', 'pending', 'outstanding'],
    sql: `
 SELECT b.purchase AS id,v.name AS supplier,b.total,b.paid,b.pending,b.total-b.paid AS outstanding
 FROM genx.payables b ${scoped} JOIN genx.suppliers v ON (v.company,v.branch,v.id)=(b.company,b.branch,b.supplier)
 WHERE b.total>b.paid`,
  },
  stock: {
    snapshot: true,
    grants: stock,
    amounts: ['shop', 'depot', 'available', 'value'],
    sql: `
 SELECT sku AS id,sum(shop) AS shop,sum(depot) AS depot,sum(available) AS available,sum((shop+depot)*cost) AS value
 FROM (${lotCounts}) batches GROUP BY sku`,
  },
  batches: {
    numeric: ['cost'],
    snapshot: true,
    grants: stock,
    amounts: ['shop', 'depot', 'available', 'value'],
    sql: `
 SELECT id,sku,code,CASE WHEN held THEN 'Held' ELSE 'Released' END AS status,shop,depot,available,cost,
 (shop+depot)*cost AS value FROM (${lotCounts}) batches`,
  },
  reorder: {
    snapshot: true,
    grants: stock,
    amounts: ['available'],
    sql: `
 SELECT p.id,p.profile->>'name' AS name,coalesce(l.free,0) AS available
 FROM genx.tyres p ${scoped} LEFT JOIN genx.stock_levels l ON (l.company,l.branch,l.sku)=(p.company,p.branch,p.id)
 WHERE coalesce(l.free,0)<=s.threshold AND NOT coalesce((p.profile->>'reference')::boolean,false)`,
  },
  purchases: {
    grants: ['purchaseRead'],
    amounts: ['total'],
    sql: `
 SELECT p.id,${localDate}::text AS date,v.name AS supplier,p.status,p.total
 FROM genx.purchases p ${scoped} JOIN genx.suppliers v ON (v.company,v.branch,v.id)=(p.company,p.branch,p.supplier)
 WHERE ${localDate} ${windowDay} AND p.status<>'Cancelled' AND p.lines<>'[]'::jsonb`,
  },
  quotes: {
    grants: ['quotePrice', 'financeRead'],
    amounts: ['quoted'],
    sql: `
 SELECT q.id,(q.snapshot->>'day') AS date,q.party AS customer,q.valid_until::text AS expiry,
 CASE WHEN o.id IS NOT NULL THEN 'Converted' WHEN a.status IN ('Rejected','Pending') THEN a.status
 WHEN q.valid_until<s.today THEN 'Expired' ELSE 'Open' END AS status,(q.snapshot->>'grand')::bigint AS quoted
 FROM genx.estimates q ${scoped} LEFT JOIN genx.orders o ON (o.company,o.branch,o.estimate)=(q.company,q.branch,q.id)
 LEFT JOIN genx.approvals a ON (a.company,a.branch,a.id)=(q.company,q.branch,q.approval)
 WHERE NOT (q.snapshot ? 'opening') AND (q.snapshot->>'day')::date ${windowDay}`,
  },
  returns: {
    grants: [...sales, 'resolveReturn'],
    amounts: ['qty', 'credit', 'refund'],
    sql: `
 SELECT id,requested::text AS date,invoice,sku,status,qty,credit,refund FROM genx.returns r ${scoped}
 WHERE requested ${windowDay}`,
  },
  movements: {
    grants: stock,
    amounts: ['delta'],
    sql: `
 SELECT m.seq::text AS id,(m.created_at AT TIME ZONE s.zone)::date::text AS date,l.sku,l.code,m.location,m.action,m.delta,m.reason,m.reference
 FROM genx.movements m ${scoped} JOIN genx.lots l ON (l.company,l.branch,l.id)=(m.company,m.branch,m.lot)
 WHERE (m.created_at AT TIME ZONE s.zone)::date ${windowDay}`,
  },
  ledger: {
    grants: finance,
    amounts: ['amount'],
    sql: `SELECT seq::text AS id,day::text AS date,source,ref,debit,credit,amount,note
 FROM genx.entries e ${scoped} WHERE e.${inPeriod}`,
  },
  trial: {
    grants: finance,
    amounts: ['debit', 'credit', 'net'],
    sql: `
 SELECT account AS id,sum(d) AS debit,sum(c) AS credit,sum(d-c) AS net FROM genx.entries e ${scoped}
 CROSS JOIN LATERAL (VALUES(e.debit,e.amount,0),(e.credit,0,e.amount)) t(account,d,c)
 WHERE e.${inPeriod} GROUP BY account`,
  },
  cheques: {
    grants: ['financeRead', 'viewPayments'],
    amounts: ['amount'],
    sql: `
 SELECT id,day::text AS date,invoice,purchase,reference,state AS status,amount FROM genx.current_payments p ${scoped}
 WHERE method='Cheque' AND p.${inPeriod}`,
  },
  rewards: {
    grants: ['customerDesk', 'financeRead'],
    amounts: ['points'],
    sql: `
 SELECT seq::text AS id,day::text AS date,party AS customer,sale,kind,points FROM genx.reward_events e ${scoped}
 WHERE e.${inPeriod}`,
  },
  taxes: {
    grants: finance,
    amounts: ['amount'],
    sql: `
 SELECT purchase::text||':'||n AS id,purchase,day::text AS date,charge->>'name' AS tax,
 (charge->>'amount')::bigint AS amount FROM genx.tax_register r ${scoped}
 CROSS JOIN LATERAL jsonb_array_elements(r.charges) WITH ORDINALITY a(charge,n) WHERE r.${inPeriod}`,
  },
}

// Navigation uses the same grants and date rules as report execution.
export function availableReports(actions: string[]) {
  return Object.entries(definitions)
    .filter(([, report]) => report.grants.every((grant) => actions.includes(grant)))
    .map(([type, report]) => ({ type, snapshot: !!report.snapshot }))
}

const options = z.strictObject({
  type: z.string(),
  party: z.uuid().optional(),
  scope: z.enum(['all', 'selected']).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  q: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((v) => !v.includes(String.fromCharCode(0)))
    .optional(),
  status: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((v) => !v.includes(String.fromCharCode(0)))
    .optional(),
  sort: z.string().min(1).optional(),
  direction: z.enum(['asc', 'desc']).default('asc'),
  columns: z.string().max(300).optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/)
    .optional(),
  offset: z
    .string()
    .regex(/^\d{1,5}$/)
    .optional(),
  threshold: z
    .string()
    .regex(/^\d{1,6}$/)
    .optional(),
  snapshot: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
})
type Item = Record<string, string | number | null>
function valid(ok: unknown): asserts ok {
  if (!ok) throw new RequestError(400, 'INVALID_REPORT_FILTER')
}

export function cell(value: Item[string]) {
  if (typeof value === 'number') return String(value)
  const raw = value ?? ''
  const safe = /^[\s\u0000-\u001f\u200b\u200e\u200f]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(raw) ? "'" + raw : raw
  return '"' + safe.replaceAll('"', '""') + '"'
}
function csv(columns: string[], rows: Item[], totals: Record<string, number>, stamp: string) {
  const lines = [['snapshotAt', 'row', ...columns].map(cell).join(',')]
  for (const row of rows) lines.push([stamp, 'detail', ...columns.map((k) => row[k]!)].map(cell).join(','))
  lines.push([stamp, 'total', ...columns.map((k) => totals[k] ?? null)].map(cell).join(','))
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n')
}

type Session = { role: string; id: string; company: string; branch: string; day: string; timezone: string }
function prepareRows(rows: Item[], report: Definition, sort: string, direction: 'asc' | 'desc') {
  // Unit cost and running balance sort numerically but must never be summed.
  const numeric = [...report.amounts, ...(report.numeric ?? [])]
  for (const row of rows) {
    for (const field of numeric) {
      const value = Number(row[field])
      if (row[field] == null || !Number.isSafeInteger(value))
        throw new RequestError(422, 'UNSAFE_REPORT_AMOUNT')
      row[field] = value
    }
  }
  function compare(a: Item, b: Item, k: string) {
    const x = a[k] ?? '',
      y = b[k] ?? ''
    return x === y ? 0 : x < y ? -1 : 1
  }
  rows.sort((a, b) => (direction === 'asc' ? 1 : -1) * compare(a, b, sort) || compare(a, b, 'id'))
}

// The audit event stores only the digest and time, never a downloadable copy.
async function snapshotStamp(
  db: PoolClient,
  user: Session,
  type: string,
  token: string | undefined,
  dataHash: string,
  captured: string,
): Promise<string> {
  if (!token) return captured
  const prior = await db.query(
    `SELECT details->>'snapshotAt' AS stamp,details->>'dataHash' AS digest FROM genx.audit WHERE company=$1 AND branch=$2 AND actor=$3
 AND action='report_view' AND target=$4 AND details->>'snapshot'=$5 ORDER BY seq DESC LIMIT 1`,
    [user.company, user.branch, user.id, type, token],
  )
  if (!prior.rowCount) throw new RequestError(409, 'RELOAD_REPORT')
  if (prior.rows[0].digest !== dataHash) throw new RequestError(409, 'REPORT_CHANGED')
  return prior.rows[0].stamp
}

export async function readReport(
  db: PoolClient,
  user: Session,
  url: string,
  download: boolean,
  permitted: string[],
) {
  const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '')
  const ids = query.getAll('id')
  query.delete('id')
  const parsed = options.safeParse(Object.fromEntries(query))
  valid(
    parsed.success &&
      query.size === new Set(query.keys()).size &&
      ids.length <= 100 &&
      ids.every((v) => v.length > 0 && v.length <= 128) &&
      new Set(ids).size === ids.length,
  )
  const args = parsed.data
  valid(!args.scope || args.scope === (ids.length ? 'selected' : 'all'))
  valid(Object.hasOwn(definitions, args.type))
  const report = definitions[args.type]!
  if (!report.grants.every((action) => permitted.includes(action)))
    throw new RequestError(403, 'ACCESS_DENIED')
  valid(!download || (!args.limit && !args.offset))
  valid(!report.snapshot || (!args.from && !args.to))
  valid(!args.threshold || args.type === 'reorder')
  const from = args.from ?? '0001-01-01',
    to = args.to ?? user.day
  valid(from >= '0001-01-01' && from <= to && to <= user.day)
  valid((args.type === 'statement') === !!args.party)
  // Reuse the member statement's policy, opening balance and payment/return ordering.
  const extra: string[] = []
  if (args.party) {
    const query = new URLSearchParams({ party: args.party, from, to })
    const statement = await memberReport(
      { db, scope: [user.company, user.branch], actor: user.id, role: user.role, day: user.day, limit: 0 },
      'customerStatement',
      query,
    )
    const lines = [
      {
        id: 'opening',
        position: 0,
        day: from,
        kind: 'Opening',
        debit: 0,
        credit: 0,
        balance: statement.opening,
      },
      ...statement.items.map((item: Item, index: number) => ({
        ...item,
        id: item.kind + ':' + item.id,
        position: index + 1,
      })),
    ]
    extra.push(JSON.stringify(lines))
  }
  const sql = `WITH scope AS (SELECT $1::text company,$2::text branch,$3::date first_day,$4::date last_day,$5::text zone,$6::int threshold,$7::date today)
 SELECT * FROM (${report.sql}) dataset
 WHERE ($8::text IS NULL OR to_jsonb(dataset)->>'status'=$8)
 AND ($9::text IS NULL OR EXISTS(SELECT FROM jsonb_each_text(to_jsonb(dataset)) col WHERE strpos(lower(col.value),lower($9))>0)) LIMIT 10001`
  const captured = new Date().toISOString()
  const result = await db.query<Item>(sql, [
    user.company,
    user.branch,
    from,
    to,
    user.timezone,
    Number(args.threshold ?? 0),
    user.day,
    args.status ?? null,
    args.q ?? null,
    ...extra,
  ])
  if (result.rows.length > 10000) throw new RequestError(422, 'NARROW_REPORT')
  const fields = result.fields.map((f) => f.name)
  const columns = args.columns?.split(',') ?? fields
  const sort = args.sort ?? (args.type === 'statement' ? 'ordinal' : fields.includes('date') ? 'date' : 'id')
  valid(
    columns.length > 0 &&
      new Set(columns).size === columns.length &&
      columns.every((k) => fields.includes(k)) &&
      fields.includes(sort),
  )
  valid(!args.status || fields.includes('status'))
  const rows = result.rows
  prepareRows(rows, report, sort, args.direction)
  const dataHash = createHash('sha256')
    .update(
      JSON.stringify([
        user.company,
        user.branch,
        user.id,
        args.type,
        args.party,
        fields,
        columns,
        [...ids].sort(),
        from,
        to,
        args.q,
        args.status,
        args.threshold,
        sort,
        args.direction,
        rows,
      ]),
    )
    .digest('hex')
  // An opaque review token references metadata only. Always rerun the authorized query.
  const snapshot = args.snapshot ?? randomBytes(32).toString('hex')
  const selection = new Set(ids)
  const selected = ids.length ? rows.filter((row) => selection.has(String(row.id))) : rows
  if (ids.length !== 0 && selected.length !== ids.length) throw new RequestError(403, 'SELECTION_DENIED')
  const totals: Record<string, number> = {}
  for (const field of report.amounts)
    if (columns.includes(field)) {
      const total = selected.reduce((n, row) => n + BigInt(row[field]!), 0n)
      if (!Number.isSafeInteger(Number(total))) throw new RequestError(422, 'UNSAFE_REPORT_TOTAL')
      totals[field] = Number(total)
    }
  const snapshotAt = await snapshotStamp(db, user, args.type, args.snapshot, dataHash, captured)
  const offset = Number(args.offset ?? 0),
    limit = Number(args.limit ?? 25)
  const view = {
    company: user.company,
    branch: user.branch,
    timezone: user.timezone,
    mode: download ? 'csv' : 'json',
    party: args.party,
    scope: ids.length ? 'selected' : 'all',
    threshold: args.type === 'reorder' ? Number(args.threshold ?? 0) : undefined,
    type: args.type,
    from: report.snapshot ? null : from,
    to: report.snapshot ? null : to,
    status: args.status,
    sort,
    direction: args.direction,
    columns,
    snapshot,
    selected: ids.length,
    count: selected.length,
    snapshotAt,
  }
  const details = {
    ...view,
    dataHash,
    selectionDigest: ids.length ? createHash('sha256').update(JSON.stringify(ids)).digest('hex') : undefined,
    queryDigest: args.q ? createHash('sha256').update(args.q).digest('hex') : undefined,
  }
  if (download) {
    const body = csv(columns, selected, totals, snapshotAt)
    if (body.length > 16_000_000) throw new RequestError(422, 'NARROW_REPORT')
    return { details, body }
  }
  const items = selected
    .slice(offset, offset + limit)
    .map((row) => Object.fromEntries(columns.map((k) => [k, row[k]])))
  return {
    details,
    body: {
      ...view,
      fields,
      ids: selected.slice(offset, offset + limit).map((row) => row.id),
      items,
      totals,
      nextOffset: offset + items.length < selected.length ? offset + items.length : null,
    },
  }
}
