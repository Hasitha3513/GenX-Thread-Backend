import {
  hrInputs,
  record,
  terms,
  rules,
  unlocked,
  available,
  last,
  type Rates,
  type Terms,
  type Shift,
  type PayItem,
} from './hr-schema.ts'
import { ensure, type Context } from './stock.ts'
import { cash } from './payments.ts'
import type { Policy } from './books.ts'

type Debt = { loan: string; amount: number; balance: number }
type Worker = { id: string; name: string; code: string; joined: string; departed: string | null }
const count = (n: number) => {
  ensure(Number.isSafeInteger(n) && n >= 0 && n <= 1000000000000, 'PAY_RANGE', 422)
  return n
}
function ratio(value: number, basis: number, divisor: number) {
  const n = BigInt(value) * BigInt(basis)
  return count(Number((n + BigInt(Math.floor(divisor / 2))) / BigInt(divisor)))
}
export function calculate(
  person: Worker,
  period: string,
  job: Terms,
  policy: Rates,
  shifts: Shift[],
  items: PayItem[],
  recoveries: Debt[],
) {
  const end = last(period)
  const calendarDays = Number(end.slice(-2))
  const first = Math.max(1, person.joined.startsWith(period) ? Number(person.joined.slice(-2)) : 1)
  const until = [end, person.departed ?? end, job.until ?? end].sort()[0]!
  const coveredDays = Number(until.slice(-2)) - first + 1
  ensure(until.startsWith(period) && coveredDays > 0, 'OUTSIDE_PAY_PERIOD', 422)
  const total = (kind: PayItem['component']) =>
    items.reduce((n, item) => n + (item.component === kind ? item.amount : 0), 0)
  const prorate = (value: number) =>
    policy.proration === 'Calendar days' ? ratio(value, coveredDays, calendarDays) : value
  const days = shifts.reduce(
    (n, s) => n + (s.status === 'Present' ? 1 : s.status === 'Half day' ? 0.5 : 0),
    0,
  )
  const unpaid = shifts.reduce(
    (n, s) => n + (['Unpaid', 'Absent'].includes(s.status) ? 1 : s.status === 'Half day' ? 0.5 : 0),
    0,
  )
  const leave = shifts.filter((s) => s.status === 'Leave').length
  const regular = shifts.reduce((sum, l) => sum + l.regular, 0)
  const hours = shifts.reduce((sum, l) => sum + l.hours, 0)
  const commission = shifts.reduce((sum, l) => sum + l.commission, 0)
  const fixed = prorate(job.allowance)
  const base =
    job.basis === 'Monthly'
      ? Math.max(0, prorate(job.salary) - ratio(job.salary, unpaid * 2, 2 * policy.divisor))
      : job.basis === 'Daily'
        ? ratio(job.salary, (days + leave) * 2, 2)
        : ratio(job.salary, regular + leave * job.standard * 100, 100)
  const overtime = ratio(job.rate, hours, 100)
  const bonus = total('Bonus'),
    incentive = total('Incentive'),
    arrears = total('Arrears'),
    allowance = fixed + total('Allowance')
  const gross = count(base + allowance + commission + overtime + bonus + incentive + arrears)
  const basis = (flag: 'epf' | 'etf') =>
    base + fixed + commission + items.reduce((s, item) => s + (item[flag] ? item.amount : 0), 0)
  const epfBase = basis('epf'),
    etfBase = basis('etf')
  const contribution = (base: number, rate: number) => ratio(base, Math.round(rate * 100), 10000)
  const staffEPF = contribution(epfBase, policy.employeeEPF)
  const employerEPF = contribution(epfBase, policy.companyEPF)
  const employerETF = contribution(etfBase, policy.etf)
  const apit = total('APIT'),
    deduction = total('Deduction'),
    recovery = recoveries.reduce((s, r) => s + r.amount, 0)
  const net = gross - staffEPF - apit - deduction - recovery
  const cost = count(gross + employerEPF + employerETF)
  return {
    employee: person.id,
    period,
    name: person.name,
    code: person.code,
    joined: person.joined,
    exit: person.departed,
    calendarDays,
    coveredDays,
    days,
    unpaid,
    leave,
    regular: regular / 100,
    hours: hours / 100,
    commission,
    fixed,
    base,
    overtime,
    bonus,
    incentive,
    arrears,
    allowance,
    gross,
    epfBase,
    etfBase,
    staffEPF,
    employerEPF,
    employerETF,
    apit,
    deduction,
    recoveries,
    recovery,
    net,
    cost,
  }
}
type Line = ReturnType<typeof calculate> & {
  login: string | null
  terms: Terms
  rules: Rates
  policyId: string
  termsId: string
  items: PayItem[]
  shifts: Shift[]
}
export async function snapshot(ctx: Context, id: string, m: string, policy: Policy): Promise<Line> {
  const { db, scope, day } = ctx
  ensure(!(await db.query('SELECT FROM genx.opening_payroll WHERE company=$1 AND branch=$2 AND employee=$3 AND period=$4', [...scope,id,m])).rowCount, 'ALREADY_PAID')
  ensure(m <= day.slice(0, 7), 'FUTURE_PAYROLL', 422)
  await unlocked(ctx, id, m, policy)
  const pending = await db.query(
    `SELECT 1 FROM genx.payslips p JOIN genx.salary_runs r ON (r.company,r.branch,r.id)=(p.company,p.branch,p.run)
 WHERE p.company=$1 AND p.branch=$2 AND p.employee=$3 AND r.status IN ('Pending','Approved') LIMIT 1`,
    [...scope, id],
  )
  ensure(!pending.rowCount, 'UNPAID_PAYROLL')
  const worker = await record(ctx, id)
  const key = [...scope, id, m]
  const { terms: job, id: termsId } = await terms(ctx, id, m)
  const { rates, policyId } = await rules(ctx, m)
  const leave = await db.query(
    `SELECT 1 FROM genx.absences WHERE company=$1 AND branch=$2 AND employee=$3
 AND status='Pending' AND starts<=($4||'-01')::date+interval '1 month - 1 day' AND ends>=($4||'-01')::date`,
    key,
  )
  ensure(!leave.rowCount, 'PENDING_LEAVE')
  const logs = await db.query(
    `SELECT id,version,day::text AS shift,detail,status FROM genx.shifts WHERE company=$1 AND branch=$2 AND employee=$3 AND day>=($4||'-01')::date AND day<($4||'-01')::date+interval '1 month' ORDER BY day`,
    key,
  )
  const shifts = logs.rows.map((r) => ({
    ...r.detail,
    id: r.id,
    version: r.version,
    shift: r.shift,
    status: r.status,
  })) as Shift[]
  const items = await db.query<PayItem>(
    `SELECT id,component,amount::float8 AS amount,epf,etf,note FROM genx.pay_items WHERE company=$1 AND branch=$2 AND employee=$3 AND period=$4 AND cancelled IS NULL ORDER BY id`,
    key,
  )
  const loans = await db.query<Debt>(
    `SELECT id AS loan,least(balance,installment)::float8 AS amount,balance::float8 AS balance FROM genx.advances WHERE company=$1 AND branch=$2 AND employee=$3 AND starts<=$4 AND balance>0 ORDER BY id`,
    key,
  )
  const payroll = calculate(worker, m, job, rates, shifts, items.rows, loans.rows)
  ensure(payroll.net > 0, 'NONPOSITIVE_NET', 422)
  if (worker.agent && payroll.commission) await agentCheck(ctx, worker.agent, m)
  return {
    ...payroll,
    login: worker.login,
    terms: job,
    rules: rates,
    policyId,
    termsId,
    items: items.rows,
    shifts,
  }
}
export async function agentCheck(ctx: Context, agent: string, m: string) {
  const paid = await ctx.db.query(
    'SELECT 1 FROM genx.agent_payouts WHERE company=$1 AND branch=$2 AND agent=$3 AND month=$4',
    [...ctx.scope, agent, m],
  )
  ensure(!paid.rowCount, 'AGENT_ALREADY_PAID')
}

type Channel = { reference: string; method: string }
async function payment(
  ctx: Context,
  policy: Policy,
  period: string,
  kind: string,
  input: Channel,
  amount: number,
  note: string,
  run?: string,
  loan?: string,
) {
  const { db, scope, actor, day } = ctx
  ensure(!policy.through || day > policy.through, 'PERIOD_CLOSED')
  if (input.method === 'Cash') {
    const drawer = await cash(ctx, day)
    ensure(!drawer.closed && drawer.expected >= amount, 'CHECK_CASH')
  }
  const row = await db.query(
    `INSERT INTO genx.staff_payments(company,branch,actor,day,period,kind,method,reference,amount,note,run,loan)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
    [...scope, actor, day, period, kind, input.method, input.reference, amount, note, run, loan],
  )
  ensure(row.rowCount, 'PAYMENT_ALREADY_RECORDED')
  return row.rows[0].id as string
}
async function post(ctx: Context, id: string, debit: string, credit: string, value: number) {
  if (value)
    await ctx.db.query(
      `INSERT INTO genx.entries(company,branch,day,actor,source,ref,debit,credit,amount,note)
 VALUES($1,$2,$3,$4,'Payroll',$5,$6,$7,$8,'Staff payment')`,
      [...ctx.scope, ctx.day, ctx.actor, id, debit, credit, value],
    )
}
const liabilities = {
  EPF: 'EPF payable',
  ETF: 'ETF payable',
  APIT: 'APIT payable',
  'Other deductions': 'Deductions payable',
}
export async function dues(ctx: Context, m: string, fund: keyof typeof liabilities) {
  const { rows } = await ctx.db.query(
    `SELECT s.id,s.employee,s.snapshot FROM genx.payslips s JOIN genx.salary_runs r ON (s.company,s.branch,s.run)=(r.company,r.branch,r.id)
 WHERE s.company=$1 AND s.branch=$2 AND s.period=$3 AND r.status='Paid'
 AND NOT EXISTS(SELECT 1 FROM genx.remitted_dues d WHERE d.company=s.company AND d.branch=s.branch AND d.slip=s.id AND d.fund=$4) ORDER BY s.id`,
    [...ctx.scope, m, fund],
  )
  const items = rows
    .map(({ id, employee, snapshot: s }) => ({
      id,
      employee,
      amount: Number(
        {
          EPF: s.staffEPF + s.employerEPF,
          ETF: s.employerETF,
          APIT: s.apit,
          'Other deductions': s.deduction,
        }[fund],
      ),
    }))
    .filter((row) => row.amount > 0)
  const batch = items.slice(0, 100)
  return {
    fund,
    period: m,
    items: batch,
    more: items.length > batch.length,
    amount: count(batch.reduce((s, x) => s + x.amount, 0)),
    payments: batch.map((r) => r.id),
  }
}
export async function run(ctx: Context, id: string) {
  const { db, scope } = ctx
  const row = await db.query(
    `SELECT id,period,status,version,prepared,reviewer,day::text,note,decision,reviewed::text FROM genx.salary_runs WHERE company=$1 AND branch=$2 AND id=$3`,
    [...scope, id],
  )
  ensure(row.rowCount, 'RUN_NOT_FOUND', 404)
  const slips = await db.query(
    `SELECT id,snapshot FROM genx.payslips WHERE company=$1 AND branch=$2 AND run=$3 ORDER BY employee`,
    [...scope, id],
  )
  const lines = slips.rows.map((r) => ({ id: r.id, ...r.snapshot })) as (Line & { id: string })[]
  const net = count(lines.reduce((sum, x) => sum + x.net, 0))
  const cost = count(lines.reduce((sum, x) => sum + x.cost, 0))
  return { ...row.rows[0], lines, net, cost } as Record<string, unknown> & {
    lines: typeof lines
    net: number
    period: string
    version: number
    note: string
  }
}

export async function salary(ctx: Context, name: string, data: unknown, policy: Policy) {
  const { scope, db, actor, day } = ctx
  const input =
    hrInputs[name as 'staffLoan' | 'preparePayroll' | 'reviewPayroll' | 'payPayroll' | 'remitPayroll'].parse(
      data,
    )
  if ('installment' in input) {
    ensure(input.start >= day.slice(0, 7) && input.installment <= input.amount, 'INVALID_INSTALLMENT', 422)
    await unlocked(ctx, input.employee, input.start, policy)
    const person = await record(ctx, input.employee)
    ensure(!person.departed && person.login !== actor, 'ADVANCE_DENIED', 403)
    await available(ctx, input.employee, [person.joined, input.start + '-01'].sort()[1]!)
    const created = await db.query(
      'INSERT INTO genx.advances(company,branch,employee,starts,amount,installment,balance) VALUES($1,$2,$3,$4,$5,$6,$5) RETURNING id',
      [...scope, input.employee, input.start, input.amount, input.installment],
    )
    const id = created.rows[0].id
    const voucher = await payment(
      ctx,
      policy,
      input.start,
      input.purpose,
      input,
      input.amount,
      input.note,
      undefined,
      id,
    )
    await post(ctx, voucher, 'Staff advances', input.method === 'Cash' ? 'Cash' : 'Bank', input.amount)
    return { id, voucher, amount: input.amount, balance: input.amount, version: 1 }
  }
  if ('fund' in input) {
    const due = await dues(ctx, input.period, input.fund)
    ensure(
      input.amount === due.amount && JSON.stringify(input.payments) === JSON.stringify(due.payments),
      'RECHECK_DUES',
    )
    const id = await payment(ctx, policy, input.period, input.fund, input, due.amount, input.note)
    for (const line of due.items)
      await db.query(
        'INSERT INTO genx.remitted_dues(company,branch,slip,fund,payment,amount) VALUES($1,$2,$3,$4,$5,$6)',
        [...scope, line.id, input.fund, id, line.amount],
      )
    await post(ctx, id, liabilities[input.fund], input.method === 'Cash' ? 'Cash' : 'Bank', due.amount)
    return { id, fund: input.fund, amount: due.amount }
  }
  if ('employees' in input) {
    const created = await db.query(
      'INSERT INTO genx.salary_runs(company,branch,period,prepared,day,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [...scope, input.period, actor, day, input.note],
    )
    const id = created.rows[0].id
    for (const employee of input.employees) {
      const line = await snapshot(ctx, employee, input.period, policy)
      ensure(line.login !== actor, 'OWN_PAYROLL', 403)
      await db.query(
        'INSERT INTO genx.payslips(company,branch,run,period,employee,snapshot) VALUES($1,$2,$3,$4,$5,$6)',
        [...scope, id, input.period, employee, line],
      )
    }
    return run(ctx, id)
  }
  const saved = await run(ctx, input.id)
  ensure(saved.version === input.version, 'STALE_RUN')
  ensure(!saved.lines.some((l) => l.login === actor), 'OWN_PAYROLL', 403)
  const key = [...scope, input.id]
  if ('decision' in input) {
    ensure(saved.status === 'Pending', 'REVIEW_CLOSED')
    ensure(saved.prepared !== actor, 'INDEPENDENT_REVIEW_REQUIRED', 403)
    await db.query(
      'UPDATE genx.salary_runs SET status=$4,reviewer=$5,reviewed=$6,decision=$7,version=version+1 WHERE company=$1 AND branch=$2 AND id=$3',
      [...key, input.decision, actor, day, input.note],
    )
    if (input.decision === 'Rejected')
      await db.query('UPDATE genx.payslips SET rejected=true WHERE company=$1 AND branch=$2 AND run=$3', key)
    return { id: input.id, status: input.decision, version: input.version + 1 }
  }
  ensure(saved.status === 'Approved' && input.expectedNet === saved.net, 'RECHECK_APPROVED_RUN')
  ensure(saved.reviewer !== actor, 'SEPARATE_PAYER_REQUIRED', 403)
  const paid = await payment(ctx, policy, saved.period, 'Salary', input, saved.net, saved.note, input.id)
  for (const line of saved.lines) {
    for (const recovery of line.recoveries) {
      const applied = await db.query(
        'UPDATE genx.advances SET balance=balance-$4 WHERE company=$1 AND branch=$2 AND id=$3 AND balance=$5',
        [...scope, recovery.loan, recovery.amount, recovery.balance],
      )
      ensure(applied.rowCount, 'RECOVERY_CHANGED')
    }
  }
  const sum = (f: (line: Line) => number) => saved.lines.reduce((s, l) => s + f(l), 0)
  await post(ctx, paid, 'Operating expenses', input.method === 'Cash' ? 'Cash' : 'Bank', saved.net)
  await post(
    ctx,
    paid,
    'Operating expenses',
    liabilities.EPF,
    sum((l) => l.staffEPF + l.employerEPF),
  )
  await post(
    ctx,
    paid,
    'Operating expenses',
    liabilities.ETF,
    sum((l) => l.employerETF),
  )
  await post(
    ctx,
    paid,
    'Operating expenses',
    liabilities.APIT,
    sum((l) => l.apit),
  )
  await post(
    ctx,
    paid,
    'Operating expenses',
    liabilities['Other deductions'],
    sum((l) => l.deduction),
  )
  await post(
    ctx,
    paid,
    'Operating expenses',
    'Staff advances',
    sum((l) => l.recovery),
  )
  await db.query(
    "UPDATE genx.salary_runs SET status='Paid',version=version+1 WHERE company=$1 AND branch=$2 AND id=$3",
    key,
  )
  return { id: input.id, payment: paid, amount: saved.net, status: 'Paid', version: input.version + 1 }
}
