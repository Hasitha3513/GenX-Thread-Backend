import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Pool } from 'pg'

export const stagingMigration = {
  version: 13,
  up: `
 CREATE TABLE genx.workspace_imports(
 company text REFERENCES genx.companies,digest text CHECK(digest ~ '^[a-f0-9]{64}$'),
 created timestamptz NOT NULL DEFAULT now(),report jsonb NOT NULL,
 PRIMARY KEY(company,digest));
 CREATE TABLE genx.workspace_records(
 company text NOT NULL,digest text NOT NULL,branch text NOT NULL,collection text NOT NULL,
 ordinal integer NOT NULL,legacy text,target uuid,disposition text NOT NULL,issues jsonb NOT NULL,
 payload jsonb,links jsonb NOT NULL,controls jsonb NOT NULL,
 PRIMARY KEY(company,digest,branch,collection,ordinal),
 FOREIGN KEY(company,digest) REFERENCES genx.workspace_imports,
 FOREIGN KEY(company,branch) REFERENCES genx.branches,
 CHECK(disposition IN ('staged','conflict','excluded','quarantined')),
 CHECK((disposition='staged')=(target IS NOT NULL)),
 UNIQUE(company,digest,branch,collection,legacy), UNIQUE(target));`,
  down: 'DROP TABLE genx.workspace_records,genx.workspace_imports;',
}

type Row = Record<string, unknown>
type RecordEntry = {
  branch: string
  collection: string
  ordinal: number
  legacy: string | null
  target: string | null
  disposition: string
  issues: string[]
  payload: unknown
  links: Record<string, string>
  controls: Record<string, number>
}
const object = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x)
const id = (x: unknown): x is string => typeof x === 'string' && x.length <= 200 && x.trim() === x && !!x
const integer = (x: unknown): x is number => Number.isSafeInteger(x)
const required = ['products', 'customers', 'docs', 'cash', 'history']
const supported = new Set([...required, 'suppliers', 'returns', 'batches', 'journals', 'points', 'ops'])
const operations = new Set(['unit', 'employee', 'payroll', 'slip', 'payRun', 'opening'])
const date = z.iso.date()
const period = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code)
}

// JSON.parse silently overwrites duplicate properties. Inspect object keys before using the decoded tree.
function parse(raw: Buffer) {
  check(raw.length <= 32_000_000, 'EXPORT_TOO_LARGE')
  const source = new TextDecoder('utf8', { fatal: true }).decode(raw)
  const root: unknown = JSON.parse(source, (_key: string, value: unknown, ctx?: unknown) => {
    if (typeof value === 'number') {
      check(
        Number.isFinite(value) && String(value) === (ctx as { source: string }).source,
        'NON_CANONICAL_NUMBER',
      )
    }
    return value
  })
  const stack: Set<string>[] = []
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token.endsWith(':')) {
      const keys = stack.at(-1)!
      const field = JSON.parse(token.slice(0, -1))
      check(!keys.has(field), 'DUPLICATE_JSON_KEY')
      keys.add(field)
    }
    if (token === '{') stack.push(new Set())
    if (token === '}') stack.pop()
  }
  check(object(root), 'INVALID_WORKSPACE')
  return root
}
function add(totals: Record<string, number>, key: string, value: number) {
  const n = (totals[key] ?? 0) + value
  check(integer(n), 'UNSAFE_TOTAL')
  totals[key] = n
}
function sum(rows: RecordEntry[], includeConflicts = false) {
  const totals: Record<string, number> = {
    receivables: 0,
    payables: 0,
    debit: 0,
    credit: 0,
    points: 0,
    gross: 0,
    net: 0,
    cost: 0,
  }
  for (const row of rows)
    if (includeConflicts || row.disposition === 'staged')
      for (const [k, v] of Object.entries(row.controls)) add(totals, k, v)
  return totals
}

// Preserve record location and issue codes without copying browser credentials into staging.
function identityFields(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(identityFields)
  if (!object(value)) return false
  return Object.entries(value).some(
    ([key, child]) =>
      /^(password(hash)?|session|token|accessToken|refreshToken|permissions|credentials)$/i.test(key) ||
      identityFields(child),
  )
}

function convert(data: Row, branch: string) {
  check(object(data.settings) && integer(data.revision) && data.revision >= 0, 'INVALID_BRANCH')
  const rows: RecordEntry[] = []
  const index = new Map<string, RecordEntry>()
  const key = (collection: string, value: string) => JSON.stringify([collection, value])
  for (const field of required) check(Array.isArray(data[field]), 'MISSING_' + field)
  for (const [collection, raw] of Object.entries(data)) {
    if (['branchId', 'branches', 'revision'].includes(collection)) continue
    const known = supported.has(collection)
    if (known) check(Array.isArray(raw), 'INVALID_' + collection)
    const list = Array.isArray(raw) ? raw : [raw]
    for (const [ordinal, value] of list.entries()) {
      const r = object(value) ? value : {}
      const generated = collection === 'points' && r.id === undefined
      const legacy = generated ? '@index:' + ordinal : id(r.id) ? r.id : null
      const entry: RecordEntry = {
        branch,
        collection,
        ordinal,
        legacy,
        target: null,
        disposition: 'staged',
        issues: [],
        payload: value,
        links: {},
        controls: {},
      }
      rows.push(entry)
      if (!known || (collection === 'ops' && id(r.kind) && !operations.has(r.kind))) {
        entry.disposition =
          collection === 'settings' || ['sessions', 'users', 'accounts', 'permissions'].includes(collection)
            ? 'excluded'
            : 'quarantined'
        entry.issues.push(entry.disposition === 'excluded' ? 'LOCAL_OR_IDENTITY' : 'UNREVIEWED')
        entry.payload = null
        entry.legacy = null
        continue
      }
      if (!legacy) {
        entry.payload = null
        entry.disposition = 'conflict'
        entry.issues.push('MISSING_ID')
        continue
      }
      check(!index.has(key(collection, legacy)), 'DUPLICATE_ID')
      index.set(key(collection, legacy), entry)
      entry.target = randomUUID()
      if (generated) entry.issues.push('POSITIONAL_ID')
    }
  }
  const edges = new Map<RecordEntry, RecordEntry[]>()
  const serials = new Map<string, RecordEntry>()
  const payroll = new Map<string, RecordEntry>()
  const lots = new Map<RecordEntry, RecordEntry[]>()
  const tags = new Map<RecordEntry, RecordEntry[]>()
  const returns = new Map<string, { qty: number; limit: number; rows: RecordEntry[] }>()
  const productCodes = new Set<string>()
  const batchCodes = new Map<string, RecordEntry>()
  for (const row of rows)
    if (row.collection === 'products' && object(row.payload)) {
      for (const value of [row.legacy, row.payload.code, row.payload.barcode])
        if (id(value)) productCodes.add(value.toUpperCase())
    }
  const issued = new Map<string, { doc: string; sku: string; path: string }>()
  function conflict(row: RecordEntry, reason: string) {
    row.disposition = 'conflict'
    row.target = null
    if (!row.issues.includes(reason)) row.issues.push(reason)
  }
  function unique(map: Map<string, RecordEntry>, value: string, row: RecordEntry, reason: string) {
    const prior = map.get(value)
    if (prior) {
      conflict(prior, reason)
      conflict(row, reason)
    }
    map.set(value, row)
  }
  for (const row of rows) {
    if (!row.target) continue
    const r = row.payload as Row
    const fail = (reason: string) => conflict(row, reason)
    function ref(field: string, collection: string, value: unknown, kind?: string) {
      const other = id(value) ? index.get(key(collection, value)) : undefined
      if (!other || (kind && (other.payload as Row).kind !== kind)) {
        fail('INVALID_LINK:' + field)
        return
      }
      const links = edges.get(row) ?? []
      links.push(other)
      edges.set(row, links)
      if (other.target) row.links[field] = other.target
      return other
    }
    function number(value: unknown, field: string, min = 0) {
      if (!integer(value) || value < min) {
        fail('INVALID_INTEGER:' + field)
        return 0
      }
      return value
    }
    const c = row.controls
    if (r.currency != null && r.currency !== 'LKR') fail('WRONG_CURRENCY')
    if (r.doc !== undefined && row.collection !== 'returns') ref('doc', 'docs', r.doc)
    if (r.customerId !== undefined) ref('customerId', 'customers', r.customerId)
    if (r.supplierId !== undefined) ref('supplierId', 'suppliers', r.supplierId)
    for (const field of [
      'date',
      'expires',
      'dueDate',
      'receivedOn',
      'completed',
      'joined',
      'start',
      'end',
      'until',
    ]) {
      const value = r[field]
      if (value != null && value !== '' && !date.safeParse(value).success) fail('INVALID_DATE:' + field)
    }
    if (identityFields(r)) {
      row.payload = null
      fail('IDENTITY_FIELD')
      continue
    }
    if (r.branchId != null && r.branchId !== branch) fail('WRONG_BRANCH')

    if (r.period !== undefined && (typeof r.period !== 'string' || !period.test(r.period)))
      fail('INVALID_PERIOD')
    switch (row.collection) {
      case 'products':
      case 'batches': {
        for (const field of ['shop', 'depot', 'cost']) number(r[field], field)
        if (row.collection === 'products') {
          if (r.price !== undefined) number(r.price, 'price')
        } else {
          const product = ref('sku', 'products', r.sku)
          if (product) {
            const reverse = edges.get(product) ?? []
            reverse.push(row)
            edges.set(product, reverse)
            if (id(r.code))
              unique(batchCodes, key(String(r.sku), r.code.toUpperCase()), row, 'DUPLICATE_BATCH_CODE')
            const group = lots.get(product) ?? []
            group.push(row)
            lots.set(product, group)
          }
          if (!r.date && !String(row.legacy).startsWith('OPEN-') && r.code !== 'Opening')
            fail('MISSING_BATCH_DATE')
          c['lot:' + row.legacy + ':shop'] = number(r.shop, 'shop')
          c['lot:' + row.legacy + ':depot'] = number(r.depot, 'depot')
        }
        break
      }
      case 'docs': {
        const sale = r.type === 'Sale'
        if (r.source) {
          const source = ref('source', 'docs', r.source)?.payload as Row | undefined
          if (source?.type !== 'Quote' || source.party !== r.party || source.invoice !== row.legacy)
            fail('INVALID_DOCUMENT_SOURCE')
        }
        if (r.invoice) {
          const invoice = ref('invoice', 'docs', r.invoice)?.payload as Row | undefined
          if (r.type !== 'Quote' || invoice?.source !== row.legacy || invoice?.party !== r.party)
            fail('INVALID_CONVERSION')
        }
        if (!sale && r.type !== 'Purchase' && r.type !== 'Quote') fail('UNKNOWN_DOCUMENT')
        ref('party', r.type === 'Purchase' ? 'suppliers' : 'customers', r.party)
        if (!date.safeParse(r.date).success || !id(r.status)) fail('INCOMPLETE_DOCUMENT')
        const total = number(r.total, 'total'),
          paid = number(r.paid, 'paid')
        if (paid > total) fail('OVERPAID')
        if (object(r.bill) && r.bill.grand !== undefined) {
          const fee = number(r.fee ?? 0, 'fee')
          if (number(r.bill.grand, 'grand') + fee !== total) fail('DOCUMENT_AMOUNT')
        }
        if (r.status !== 'Cancelled' && r.type !== 'Quote')
          c[sale ? 'receivables' : 'payables'] = total - paid
        if (r.quote) {
          const quote = ref('quote', 'docs', r.quote)?.payload as Row | undefined
          if (quote?.type !== 'Quote' || quote.party !== r.party) fail('QUOTE_OWNER')
        }
        if (!Array.isArray(r.lines) || !r.lines.length) {
          fail('NO_LINES')
          break
        }
        for (const [i, line] of r.lines.entries()) {
          if (!object(line)) {
            fail('INVALID_LINE')
            continue
          }
          ref('lines.' + i, 'products', line.id)
          const qty = number(line.qty, 'qty', 1)
          for (const field of ['price', 'cost', 'issueCost'])
            if (line[field] != null) number(line[field], field)
          if (line.parts != null) {
            if (!Array.isArray(line.parts)) {
              fail('INVALID_LOT_LINES')
              continue
            }
            let allocated = 0
            for (const [j, part] of line.parts.entries()) {
              if (!object(part)) {
                fail('INVALID_ALLOCATION')
                continue
              }
              const lot = ref('lines.' + i + '.parts.' + j, 'batches', part.batch)?.payload as Row | undefined
              if (lot?.sku !== line.id || !['shop', 'depot'].includes(String(part.place))) fail('LOT_OWNER')
              allocated += number(part.qty, 'part.qty', 1)
              if (lot?.cost !== part.cost) fail('LOT_COST')
              number(part.cost, 'part.cost')
            }
            if (allocated !== qty) fail('LOT_QUANTITY')
          }
          if (line.serials != null) {
            if (!Array.isArray(line.serials) || line.serials.length > qty) {
              fail('INVALID_SERIAL_COUNT')
              continue
            }
            for (const tag of line.serials) {
              if (!id(tag)) {
                fail('INVALID_SERIAL')
                continue
              }
              const prior = issued.get(tag)
              if (prior) {
                conflict(index.get(key('docs', prior.doc))!, 'DUPLICATE_LINE_SERIAL')
                fail('DUPLICATE_LINE_SERIAL')
                continue
              }
              issued.set(tag, {
                doc: row.legacy!,
                sku: String(line.id),
                path: 'lines.' + i + '.serials.' + line.serials.indexOf(tag),
              })
            }
          }
        }
        break
      }
      case 'returns': {
        const invoice = ref('doc', 'docs', r.doc)?.payload as Row | undefined
        ref('sku', 'products', r.sku)
        const line = Array.isArray(invoice?.lines)
          ? invoice.lines.find((x) => object(x) && x.id === r.sku)
          : null
        if (!line || invoice?.type !== 'Sale' || !r.date) fail('INVALID_RETURN')
        const qty = number(r.qty, 'qty', 1)
        if (r.party != null && invoice?.party !== r.party) fail('RETURN_OWNER')
        if (line && r.status !== 'Rejected') {
          const k = key(String(r.doc), String(r.sku))
          const group = returns.get(k) ?? { qty: 0, limit: line.qty, rows: [] as RecordEntry[] }
          group.qty += qty
          group.rows.push(row)
          returns.set(k, group)
        }
        if (
          r.serials != null &&
          (!Array.isArray(r.serials) ||
            r.serials.length > qty ||
            new Set(r.serials).size !== r.serials.length ||
            r.serials.some((tag) => !line?.serials?.includes?.(tag)))
        )
          fail('RETURN_SERIAL')
        break
      }
      case 'journals':
        if (
          !id(r.debit) ||
          !id(r.credit) ||
          r.debit === r.credit ||
          !r.date ||
          !['Posted', 'Pending', 'Rejected'].includes(String(r.status))
        )
          fail('INVALID_JOURNAL')
        if (r.status === 'Posted') c.debit = c.credit = number(r.amount, 'amount', 1)
        else number(r.amount, 'amount', 1)
        break
      case 'points':
        ref('party', 'customers', r.party)
        if ((ref('ref', 'docs', r.ref)?.payload as Row | undefined)?.party !== r.party) fail('POINTS_OWNER')
        c.points = number(r.points, 'points', Number.MIN_SAFE_INTEGER)
        if (!r.date) fail('MISSING_DATE')
        break
      case 'history':
      case 'cash': {
        if (row.collection === 'cash') c.cashMovement = number(r.amount, 'amount', Number.MIN_SAFE_INTEGER)
        if (!r.date) fail('MISSING_DATE')
        if (r.ref) {
          const candidates = ['docs', 'returns', 'ops'].filter((name) => index.has(key(name, String(r.ref))))
          if (candidates.length === 1) ref('ref', candidates[0]!, r.ref)
          else fail('UNRESOLVED_REFERENCE')
        }
        break
      }
      case 'ops': {
        if (!id(r.kind)) {
          fail('MISSING_OPERATION_KIND')
          break
        }
        if (r.kind === 'unit') {
          const batch = ref('batch', 'batches', r.batch)
          ref('sku', 'products', r.sku)
          if (!id(r.serial) || !/^[A-Z0-9-]{2,45}$/.test(r.serial)) {
            fail('INVALID_SERIAL')
            break
          }
          if (productCodes.has(r.serial)) fail('PRODUCT_CODE_SERIAL')
          unique(serials, r.serial, row, 'DUPLICATE_SERIAL')
          if (batch && (batch.payload as Row).sku !== r.sku) fail('WRONG_LOT')
          if (
            !['In stock', 'Issued', 'Quarantined', 'Retired', 'Replaced', 'Returned'].includes(
              String(r.status),
            )
          )
            fail('INVALID_UNIT_STATUS')
          if (r.status === 'In stock' && r.invoice) fail('STOCK_ALREADY_ISSUED')
          if (r.status === 'In stock' && batch) {
            const units = tags.get(batch) ?? []
            units.push(row)
            tags.set(batch, units)
          } else if (r.invoice) {
            const invoice = ref('invoice', 'docs', r.invoice)?.payload as Row | undefined
            const line = issued.get(r.serial)
            if (
              !invoice ||
              invoice.type !== 'Sale' ||
              invoice.party !== r.party ||
              line?.doc !== r.invoice ||
              line?.sku !== r.sku
            )
              fail('SERIAL_OWNER')
          } else if (r.status !== 'Retired') fail('MISSING_INVOICE')
        } else if (r.kind === 'opening') {
          if (
            !r.asOf ||
            !date.safeParse(r.asOf).success ||
            !id(r.debit) ||
            !id(r.credit) ||
            r.debit === r.credit
          )
            fail('INVALID_OPENING')
          c.debit = c.credit = number(r.amount, 'amount', 1)
        } else if (r.kind !== 'employee') {
          if (!r.period) fail('MISSING_PERIOD')
          if (r.kind === 'payRun') {
            if (!Array.isArray(r.slips) || !r.slips.length || new Set(r.slips).size !== r.slips.length)
              fail('INVALID_RUN')
            else
              for (const [i, value] of r.slips.entries())
                if (
                  (ref('slips.' + i, 'ops', value, 'slip')?.payload as Row | undefined)?.period !== r.period
                )
                  fail('SLIP_PERIOD')
          } else {
            ref('employee', 'ops', r.employee, 'employee')
            const net = number(r.net, 'net', 1)
            if (r.kind === 'payroll') {
              if (!date.safeParse(r.date).success) fail('INVALID_PAY_DATE')
              unique(payroll, key(String(r.period), String(r.employee)), row, 'DUPLICATE_SALARY')
              const slip = ref('slip', 'ops', r.slip, 'slip')?.payload as Row | undefined
              if (
                slip?.employee !== r.employee ||
                slip?.period !== r.period ||
                slip?.net !== net ||
                slip?.status !== 'Paid'
              )
                fail('SLIP_MISMATCH')
              c.net = net
              c.gross = number(r.gross, 'gross', net)
              c.cost = number(r.cost, 'cost', c.gross)
              const staff = number(r.staffEPF, 'staffEPF')
              const employer = number(r.employerEPF, 'employerEPF')
              const etf = number(r.employerETF, 'employerETF')
              const deductions =
                number(r.apit, 'apit') + number(r.deduction, 'deduction') + number(r.recovery, 'recovery')
              if (c.cost !== c.gross + employer + etf || net !== c.gross - staff - deductions)
                fail('SALARY_RECONCILIATION')
              if (
                object(slip?.base) &&
                ['gross', 'staffEPF', 'employerEPF', 'employerETF', 'cost'].some(
                  (field) => slip.base && (slip.base as Row)[field] !== r[field],
                )
              )
                fail('SLIP_COMPONENTS')
            }
          }
        }
        break
      }
    }
  }
  for (const group of returns.values())
    if (group.qty > group.limit) for (const row of group.rows) conflict(row, 'RETURN_QUANTITY')
  for (const [tag, line] of issued) {
    const unit = serials.get(tag)
    const doc = index.get(key('docs', line.doc))!
    if (!unit || (unit.payload as Row).sku !== line.sku || (unit.payload as Row).invoice !== line.doc)
      conflict(doc, 'SERIAL_LINK')
    else {
      edges.get(doc)!.push(unit)
      if (unit.target) doc.links[line.path] = unit.target
    }
  }
  for (const [batch, units] of tags) {
    const b = batch.payload as Row
    if (units.length > Number(b.shop) + Number(b.depot)) conflict(batch, 'EXCESS_SERIALS')
  }
  for (const row of rows)
    if (row.collection === 'products' && row.target) {
      const batches = lots.get(row) ?? []
      for (const place of ['shop', 'depot']) {
        const qty = (row.payload as Row)[place]
        if (!batches.length && Array.isArray(data.batches) && Number(qty) > 0) conflict(row, 'MISSING_LOT')
        else if (!batches.length) row.controls['opening:' + row.legacy + ':' + place] = Number(qty)
        else if (batches.reduce((n, b) => n + Number((b.payload as Row)[place]), 0) !== qty)
          conflict(row, 'LOT_MISMATCH')
      }
    }
  const dependents = new Map<RecordEntry, RecordEntry[]>()
  for (const [row, refs] of edges)
    for (const target of refs) {
      const list = dependents.get(target) ?? []
      list.push(row)
      dependents.set(target, list)
    }
  for (const row of rows)
    if (row.collection === 'batches' && row.target) {
      const lot = row.payload as Row
      const value = (Number(lot.shop) + Number(lot.depot)) * Number(lot.cost)
      if (integer(value)) row.controls['lot:' + row.legacy + ':value'] = value
      else conflict(row, 'INVALID_STOCK_VALUE')
    }
  const queue = rows.filter((row) => row.disposition === 'conflict')
  for (const bad of queue)
    for (const row of dependents.get(bad) ?? [])
      if (row.target) {
        conflict(row, 'BLOCKED_REFERENCE')
        queue.push(row)
      }
  for (const row of queue) {
    row.payload = null
    row.links = {}
  }
  return rows
}

export function previewWorkspace(raw: Buffer) {
  const root = parse(raw)
  check([undefined, null, '', 'HQ'].includes(root.branchId as string), 'INVALID_ROOT')
  check(root.branches === undefined || Array.isArray(root.branches), 'INVALID_BRANCHES')
  const seen = new Set<string>()
  const records: RecordEntry[] = []
  const branches = [root, ...((root.branches as unknown[]) ?? [])].map((data, i) => {
    check(
      object(data) &&
        (!i || data.branches === undefined || (Array.isArray(data.branches) && !data.branches.length)),
      'NESTED_BRANCH',
    )
    const branch = i ? data.branchId : 'HQ'
    check(id(branch) && /^[A-Za-z0-9_-]{1,100}$/.test(branch) && !seen.has(branch), 'INVALID_BRANCH_ID')
    seen.add(branch)
    const rows = convert(data, branch)
    records.push(...rows)
    const counts = new Map<string, number>()
    for (const row of rows) counts.set(row.collection, (counts.get(row.collection) ?? 0) + 1)
    const emptyCollections = Object.keys(data).filter(
      (name) => name !== 'branches' && Array.isArray(data[name]) && data[name].length === 0,
    )
    const issues = rows
      .filter((r) => r.issues.length)
      .map(({ collection, ordinal, disposition, issues }) => ({ collection, ordinal, disposition, issues }))
    return {
      branch,
      revision: data.revision,
      counts: Object.fromEntries(counts),
      emptyCollections,
      staged: rows.filter((r) => r.target).length,
      issues,
      sourceControls: sum(rows, true),
      totals: sum(rows),
      reconciled: !rows.some((row) => row.disposition === 'conflict' || row.disposition === 'quarantined'),
    }
  })
  return { records, report: { sha256: createHash('sha256').update(raw).digest('hex'), branches } }
}

export async function stageWorkspace(pool: Pool, company: string, raw: Buffer, review: unknown) {
  const { records, report } = previewWorkspace(raw)
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query("SET LOCAL statement_timeout='30s'")
    const key = [company, report.sha256]
    check(object(review) && review.company === company, 'REVIEW_COMPANY')
    const approved = review.report
    const prior = await db.query(
      'SELECT report FROM genx.workspace_imports WHERE company=$1 AND digest=$2',
      key,
    )
    if (prior.rowCount) {
      check(isDeepStrictEqual(prior.rows[0].report, approved), 'REVIEW_CHANGED')
      await db.query('COMMIT')
      return { replay: true, report: prior.rows[0].report }
    }
    check(isDeepStrictEqual(report, approved), 'REVIEW_CHANGED')
    const allowed = await db.query(
      `SELECT b.id FROM genx.branches b JOIN genx.companies c ON b.company=c.code
 WHERE b.company=$1 AND b.id=ANY($2) AND b.active AND c.active FOR SHARE`,
      [company, report.branches.map((b) => b.branch)],
    )
    check(allowed.rowCount === report.branches.length, 'CHECK_COMPANY_AND_BRANCHES')
    const created = await db.query(
      'INSERT INTO genx.workspace_imports(company,digest,report) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING digest',
      [...key, report],
    )
    if (!created.rowCount) {
      const winner = await db.query(
        'SELECT report FROM genx.workspace_imports WHERE company=$1 AND digest=$2',
        key,
      )
      check(isDeepStrictEqual(winner.rows[0].report, approved), 'REVIEW_CHANGED')
      await db.query('COMMIT')
      return { replay: true, report }
    }
    for (let i = 0; i < records.length; i += 500) {
      await db.query(
        `INSERT INTO genx.workspace_records(company,digest,branch,collection,ordinal,legacy,target,disposition,issues,payload,links,controls)
 SELECT $1,$2,branch,collection,ordinal,legacy,target,disposition,issues,payload,links,controls
 FROM jsonb_to_recordset($3) AS r(branch text,collection text,ordinal int,legacy text,target uuid,disposition text,issues jsonb,payload jsonb,links jsonb,controls jsonb)`,
        [...key, JSON.stringify(records.slice(i, i + 500))],
      )
    }
    const missing = await db.query(
      `SELECT 1 FROM genx.workspace_records r CROSS JOIN LATERAL jsonb_each_text(r.links) link
 LEFT JOIN genx.workspace_records t ON t.target=link.value::uuid AND t.company=r.company AND t.digest=r.digest AND t.branch=r.branch
 WHERE r.company=$1 AND r.digest=$2 AND t.target IS NULL LIMIT 1`,
      key,
    )
    check(!missing.rowCount, 'UNMAPPED_REFERENCE')
    const saved = await db.query(
      `SELECT branch,collection,disposition,controls FROM genx.workspace_records WHERE company=$1 AND digest=$2`,
      key,
    )
    check(saved.rowCount === records.length, 'COUNT_MISMATCH')
    for (const b of report.branches) {
      const rows = saved.rows.filter((r) => r.branch === b.branch)
      const counts = new Map<string, number>()
      for (const row of rows) counts.set(row.collection, (counts.get(row.collection) ?? 0) + 1)
      check(
        isDeepStrictEqual(Object.fromEntries(counts), b.counts) &&
          isDeepStrictEqual(sum(rows, true), b.sourceControls),
        'SOURCE_MISMATCH',
      )
      check(
        rows.filter((r) => r.disposition === 'staged').length === b.staged &&
          isDeepStrictEqual(sum(rows), b.totals),
        'BALANCE_MISMATCH',
      )
    }
    await db.query('COMMIT')
    return { replay: false, report }
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
