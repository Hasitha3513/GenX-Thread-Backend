import type { Context } from './stock.ts'
import { ensure } from './stock.ts'
import { z } from 'zod'
import { defaults, taxes, type Tax } from './pricing.ts'

export const manualAccounts = [
  'Operating expenses',
  'Accrued expenses',
  'Prepayments',
  'Other income',
  'Accrued income',
  'Equipment',
  'Accumulated depreciation',
  'Depreciation expense',
  'Owner equity',
] as const
const narrative = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^\x00-\x1f\x7f]+$/)
const version = z.int().nonnegative().max(2147483646)
const methods = {
  online: ['Pay on pickup', 'Pay on delivery', 'Credit', 'Transfer pending', 'Card demo'],
  counter: ['Cash', 'Bank transfer', 'Card demo', 'Cheque', 'On account'],
  receipts: ['Cash', 'Bank transfer', 'Card demo', 'Cheque'],
} as const
const tenders = z
  .strictObject({
    online: z.array(z.enum(methods.online)).max(5),
    counter: z.array(z.enum(methods.counter)).max(5),
    receipts: z.array(z.enum(methods.receipts)).max(4),
  })
  .refine(
    (t) =>
      Object.values(t).every((list) => new Set(list).size === list.length) &&
      (t.online.includes('Card demo') ||
        t.online.includes('Transfer pending') ||
        (t.online.includes('Pay on pickup') && t.online.includes('Pay on delivery'))) &&
      t.counter.some((m) => m !== 'On account') &&
      t.receipts.some((m) => m !== 'Cheque') &&
      (!t.online.includes('Transfer pending') || t.receipts.includes('Bank transfer')),
  )
export const bookInputs = {
  policy: z.strictObject({
    version,
    tenders: tenders.optional(),
    rules: taxes,
    marginBps: z.int().min(0).max(9900),
  }),
  period: z.strictObject({
    version,
    through: z.iso.date().nullable(),
    yearEnd: z.boolean().default(false),
    note: narrative,
  }),
  journal: z.strictObject({
    opening: z.boolean().default(false),
    date: z.iso.date(),
    debit: z.enum(manualAccounts),
    credit: z.enum(manualAccounts),
    amount: z.int().positive().max(1_000_000_000),
    note: narrative,
  }),
  review: z.strictObject({ id: z.uuid(), approve: z.boolean(), note: narrative }),
}

export type Policy = {
  tenders: z.infer<typeof tenders>
  rules: Tax[]
  marginBps: number
  version: number
  periodVersion: number
  through: string | null
  yearEnd: string | null
}

export async function settings(ctx: Context): Promise<Policy> {
  const { rows } = await ctx.db.query(
    `SELECT tenders,rules,margin_bps AS "marginBps",version,revision AS "periodVersion",
    closed_through::text AS through,year_end::text AS "yearEnd" FROM genx.book_settings
    WHERE company=$1 AND branch=$2`,
    ctx.scope,
  )
  const row = rows[0] ?? {
    rules: defaults,
    marginBps: 0,
    version: 0,
    periodVersion: 0,
    through: null,
    yearEnd: null,
  }
  return { ...row, tenders: row.tenders ?? tenders.parse(methods) }
}

function open(policy: Policy, day: string, today: string) {
  ensure(day <= today && (!policy.through || day > policy.through), 'PERIOD_CLOSED')
}

export async function changeBooks(ctx: Context, name: string, data: unknown, policy: Policy) {
  const { db, scope, actor, day } = ctx
  if (name === 'policy' || name === 'period') {
    await db.query(
      'INSERT INTO genx.book_settings(company,branch) VALUES($1,$2) ON CONFLICT DO NOTHING',
      scope,
    )
    if (name === 'policy') {
      const input = bookInputs.policy.parse(data)
      ensure(input.version === policy.version, 'STALE_RULES')
      await db.query(
        `UPDATE genx.book_settings SET tenders=$5,rules=$3,margin_bps=$4,version=version+1
        WHERE company=$1 AND branch=$2`,
        [...scope, JSON.stringify(input.rules), input.marginBps, input.tenders ?? policy.tenders],
      )
      return { id: scope[1], version: policy.version + 1 }
    }
    const input = bookInputs.period.parse(data)
    if(input.through){
      const runs=await db.query("SELECT 1 FROM genx.salary_runs WHERE company=$1 AND branch=$2 AND period<=$3 AND status IN ('Pending','Approved') LIMIT 1",[...scope,input.through.slice(0,7)])
      ensure(!runs.rowCount,'OPEN_PAYROLL')
    }
    ensure(input.version === policy.periodVersion, 'STALE_PERIOD')
    ensure(!input.through || input.through < day, 'ONLY_PRIOR_DAYS', 422)
    ensure(!policy.yearEnd || (input.through && input.through >= policy.yearEnd), 'YEAR_LOCKED')
    if (input.yearEnd) {
      ensure(
        input.through &&
          (!policy.through || input.through >= policy.through) &&
          (!policy.yearEnd || input.through > policy.yearEnd),
        'INVALID_YEAR_END',
        422,
      )
    }
    await db.query(
      `UPDATE genx.book_settings SET revision=revision+1,closed_through=$3,
        year_end=CASE WHEN $4 THEN $3::date ELSE year_end END WHERE company=$1 AND branch=$2`,
      [...scope, input.through, input.yearEnd],
    )
    return {
      id: scope[1],
      through: input.through,
      yearEnd: input.yearEnd ? input.through : policy.yearEnd,
      version: policy.periodVersion + 1,
    }
  }
  if (name === 'journal') {
    const j = bookInputs.journal.parse(data)
    open(policy, j.date, day)
    ensure(j.debit !== j.credit, 'SAME_ACCOUNT', 422)
    if (j.opening) {
      const nominal = ['Operating expenses', 'Other income', 'Depreciation expense']
      ensure(!nominal.includes(j.debit) && !nominal.includes(j.credit), 'INVALID_OPENING', 422)
    }
    const inserted = await db.query(
      `INSERT INTO genx.journals(company,branch,author,day,debit,credit,amount,note,opening)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,status`,
      [...scope, actor, j.date, j.debit, j.credit, j.amount, j.note, j.opening],
    )
    return inserted.rows[0]
  }
  const input = bookInputs.review.parse(data)
  const { rows } = await db.query(
    `SELECT opening,author,day::text AS day,status,debit,credit,amount,note FROM genx.journals
    WHERE company=$1 AND branch=$2 AND id=$3 FOR UPDATE`,
    [...scope, input.id],
  )
  const row = rows[0]
  ensure(row, 'UNKNOWN_JOURNAL', 404)
  ensure(row.author !== actor, 'INDEPENDENT_REVIEW', 403)
  ensure(row.status === 'Pending', 'ALREADY_DECIDED')
  const status = input.approve ? 'Posted' : 'Rejected'
  if (input.approve) {
    open(policy, row.day, day)
    await db.query(
      `INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
      VALUES($1,$2,$3,$4,$10,$5,$6,$7,$8,$9)`,
      [
        ...scope,
        row.day,
        row.author,
        input.id,
        row.debit,
        row.credit,
        row.amount,
        row.note,
        row.opening ? 'Opening' : 'Journal',
      ],
    )
  }
  await db.query(
    `UPDATE genx.journals SET reviewer=$4,status=$5,decision_note=$6,reviewed_at=now()
    WHERE company=$1 AND branch=$2 AND id=$3`,
    [...scope, input.id, actor, status, input.note],
  )
  return { id: input.id, status }
}

const income = ['Other income', 'Sales']
const expense = [
  'Operating expenses',
  'Depreciation expense',
  'Stock write-offs',
  'Cost of sales',
  'Levy expense',
]
const windowSchema = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  before: z
    .string()
    .regex(/^[1-9]\d{0,17}$/)
    .optional(),
})
export async function books(ctx: Context, name: string, query: URLSearchParams) {
  const { db, scope, day } = ctx
  const args = windowSchema.safeParse(Object.fromEntries(query))
  ensure(args.success && new Set(query.keys()).size === query.size, 'BAD_FILTERS', 400)
  const { from = '0001-01-01', to = day, before } = args.data
  ensure(from <= to && (!before || name === 'ledger'), 'BAD_WINDOW', 400)
  const params = [...scope, from, to]
  if (name === 'journals') {
    const { rows } = await db.query(
      `SELECT id,opening,author,day::text,amount::float8 AS amount,debit,credit,note,status,reviewer,decision_note
      FROM genx.journals WHERE company=$1 AND branch=$2 AND day BETWEEN $3 AND $4
      ORDER BY (status='Pending') DESC,day DESC,id LIMIT 200`,
      params,
    )
    return { items: rows }
  }
  if (name === 'tax-register') {
    const { rows } = await db.query(
      `SELECT day::text,purchase,charges FROM genx.tax_register WHERE company=$1 AND branch=$2
      AND day BETWEEN $3 AND $4 ORDER BY day,purchase LIMIT 501`,
      params,
    )
    ensure(rows.length <= 500, 'NARROW_DATE_RANGE', 422)
    return {
      items: rows,
      inputTax: rows.reduce(
        (sum, row) => sum + row.charges.reduce((t: number, c: { amount: number }) => t + c.amount, 0),
        0,
      ),
    }
  }
  if (name === 'ledger') {
    const { rows } = await db.query(
      `SELECT seq,day::text,actor,source,ref,debit,credit,amount::float8 AS amount,note,created_at
      FROM genx.entries WHERE company=$1 AND branch=$2 AND day BETWEEN $3 AND $4
      AND ($5::bigint IS NULL OR seq<$5) ORDER BY seq DESC LIMIT 101`,
      [...params, before],
    )
    return { items: rows.slice(0, 100), nextBefore: rows.length > 100 ? rows[99].seq : null }
  }
  const { rows } = await db.query(
    `
    SELECT account,sum(sides.debit)::text AS debit,sum(sides.credit)::text AS credit
    FROM genx.entries e CROSS JOIN LATERAL (VALUES (e.debit,e.amount,0::bigint),(e.credit,0::bigint,e.amount))
      AS sides(account,debit,credit)
    WHERE company=$1 AND branch=$2 AND day BETWEEN $3 AND $4 GROUP BY account ORDER BY account`,
    params,
  )
  let debit = 0n,
    credit = 0n,
    net = 0n
  for (const row of rows) {
    const d = BigInt(row.debit),
      c = BigInt(row.credit)
    debit += d
    credit += c
    if (income.includes(row.account) || expense.includes(row.account)) net += c - d
  }
  return {
    items: rows,
    from,
    to,
    debit: String(debit),
    credit: String(credit),
    balanced: debit === credit,
    net: String(net),
  }
}
