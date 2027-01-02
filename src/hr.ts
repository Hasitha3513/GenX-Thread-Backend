import { billableRoles } from './subscription-schema.ts'
import { z } from 'zod'
import { ensure, type Context } from './stock.ts'
import type { Policy } from './books.ts'
import { hrInputs, hrReads, period, record, terms, rules, last, unlocked, available } from './hr-schema.ts'
import { salary, snapshot, run, dues, agentCheck } from './payroll.ts'

export function hrPath(path: string, method?: string) {
  const url = path.split('?')[0]!
  const slip = /^\/api\/v1\/me\/payslips\/([a-f0-9-]{36})$/.exec(url)
  if (slip) return { route: '/api/v1/me/payslips', id: slip[1], branch: null }
  const m =
    /^\/api\/v1\/branches\/([a-zA-Z0-9_-]{1,100})\/payroll\/(eligibility|runs)(?:\/([a-f0-9-]{36})(?:\/(review|pay))?)?$/.exec(
      url,
    )
  if (!m || (m[2] === 'eligibility' && m[3])) return null
  const name =
    m[2] === 'eligibility'
      ? 'eligibility'
      : m[4] === 'review'
        ? 'reviewPayroll'
        : m[4] === 'pay'
          ? 'payPayroll'
          : m[3]
            ? 'payrollRun'
            : method === 'POST'
              ? 'preparePayroll'
              : 'payrollRuns'
  return { route: '/api/v1/finance/' + name, branch: m[1], id: m[3] }
}

async function own(ctx: Context) {
  ensure(ctx.role === 'Employee', 'EMPLOYEE_ONLY', 403)
  const row = await ctx.db.query(
    'SELECT id FROM genx.employees WHERE company=$1 AND branch=$2 AND login=$3 AND joined<=$4 AND (departed IS NULL OR departed>=$4)',
    [...ctx.scope, ctx.actor, ctx.day],
  )
  ensure(row.rowCount, 'NO_EMPLOYEE_LINK', 403)
  return row.rows[0].id as string
}

const filter = z.strictObject({
  period: period.optional(),
  id: z.uuid().optional(),
  employee: z.uuid().optional(),
  fund: hrInputs.remitPayroll.shape.fund.optional(),
})
export async function hrReport(ctx: Context, name: string, query: URLSearchParams, policy: Policy) {
  const { db, scope, actor, day } = ctx
  const self = ['employment', 'leave', 'payslips'].includes(name)
  const fields: Record<string, string[]> = {
    employees: ['id'],
    staffFiles: ['employee', 'id'],
    recruitment: ['id'],
    attendance: ['employee', 'period'],
    leaveRequests: ['employee', 'period'],
    employment: [],
    leave: ['period'],
    payslips: ['id'],
    payPolicies: ['period'],
    payrollRuns: ['period'],
    payrollRun: ['id'],
    eligibility: ['period', 'employee'],
    liabilities: ['period', 'fund'],
    payItems: ['period','employee'],
    advances: ['employee'],
    salaryPayments: ['period'],
  }
  const parsed = filter.safeParse(Object.fromEntries(query))
  ensure(
    query.size === new Set(query.keys()).size &&
      parsed.success &&
      [...query.keys()].every((k) => fields[name]!.includes(k)),
    'INVALID_HR_FILTER',
    400,
  )
  const { id, fund } = parsed.data
  const employee = self ? await own(ctx) : parsed.data.employee
  const m = parsed.data.period ?? day.slice(0, 7)
  if (name === 'payItems') {
    const result = await db.query(
      `SELECT p.id,p.employee,e.code,e.name,p.component,p.amount::float8 AS amount,p.epf,p.etf,
       p.note,p.cancelled::text,p.reason,CASE WHEN p.cancelled IS NULL THEN 1 ELSE 2 END AS version
       FROM genx.pay_items p JOIN genx.employees e ON (e.company,e.branch,e.id)=(p.company,p.branch,p.employee)
       WHERE p.company=$1 AND p.branch=$2 AND p.period=$3 AND ($4::uuid IS NULL OR p.employee=$4)
       ORDER BY e.code,p.id LIMIT 501`,
      [...scope, m, employee],
    )
    return { items: result.rows.slice(0, 500), more: result.rows.length > 500 }
  }
  if (name === 'payrollRun') {
    ensure(id, 'RUN_REQUIRED', 400)
    return run(ctx, id)
  }
  if (name === 'liabilities') {
    ensure(fund, 'FUND_REQUIRED', 400)
    return dues(ctx, m, fund)
  }
  if (name === 'payPolicies') {
    const result = await db.query(
      'SELECT id,starts,rules FROM genx.pay_rules WHERE company=$1 AND branch=$2 ORDER BY starts DESC LIMIT 100',
      scope,
    )
    return { period: m, ...(await rules(ctx, m)), items: result.rows }
  }
  if (name === 'employees' || name === 'employment' || name === 'eligibility') {
    const limit = name === 'employment' ? employee : name === 'eligibility' ? employee : id
    const result = await db.query(
      `SELECT e.id,e.code,e.name,e.joined::text,e.departed::text,e.login,e.agent,e.version,
 e.profile,t.id AS "termsId",t.terms FROM genx.employees e LEFT JOIN LATERAL
 (SELECT id,terms FROM genx.staff_terms WHERE company=e.company AND branch=e.branch AND employee=e.id AND starts<=$3 ORDER BY starts DESC LIMIT 1) t ON true
 WHERE e.company=$1 AND e.branch=$2 AND ($4::uuid IS NULL OR e.id=$4)
 AND ($5::boolean OR (e.joined<=$6 AND (e.departed IS NULL OR e.departed>=($3||'-01')::date))) ORDER BY e.code LIMIT 501`,
      [...scope, m, limit, name !== 'eligibility', last(m)],
    )
    if (limit) ensure(result.rowCount, 'EMPLOYEE_NOT_FOUND', 404)
    ensure(result.rows.length <= 500, 'FILTER_EMPLOYEES', 422)
    if (name === 'eligibility') {
      const items = []
      for (const person of result.rows) {
        try {
          const line = await snapshot(ctx, person.id, m, policy)
          items.push({
            employee: person.id,
            name: person.name,
            code: person.code,
            eligible: person.login !== actor,
            reason: person.login === actor ? 'OWN_PAYROLL' : null,
            net: line.net,
          })
        } catch (e) {
          if (!(e instanceof Error && 'status' in e && 'code' in e)) throw e
          items.push({
            employee: person.id,
            name: person.name,
            code: person.code,
            eligible: false,
            reason: e.code,
          })
        }
      }
      return { period: m, items }
    }
    if (limit) {
      const employee = result.rows[0]
      const history = await db.query(
        'SELECT id,starts,terms FROM genx.staff_terms WHERE company=$1 AND branch=$2 AND employee=$3 ORDER BY starts DESC',
        [...scope, limit],
      )
      if (self) {
        const { login, agent, ...visible } = employee
        const publicTerms = ({ note, ...terms }: Record<string, unknown>) => terms
        return {
          ...visible,
          terms: employee.terms ? publicTerms(employee.terms) : null,
          history: history.rows.map((row) => ({ ...row, terms: publicTerms(row.terms) })),
        }
      }
      return { ...employee, history: history.rows }
    }
    return {
      items: result.rows.map(({ id, code, name, joined, departed, version, terms }) => ({
        id,
        code,
        name,
        joined,
        departed,
        version,
        site: terms?.site,
        title: terms?.title,
        department: terms?.department,
      })),
    }
  }
  if (name === 'payslips') {
    const slips = await db.query(
      `SELECT s.id,s.period,r.status,p.day::text AS paid,
 CASE WHEN $4::uuid IS NOT NULL THEN s.snapshot-'login'-'shifts'-'items'-'terms' ELSE NULL END AS salary,
 s.snapshot->'net' AS net,s.snapshot->'gross' AS gross
 FROM genx.payslips s JOIN genx.salary_runs r ON (s.company,s.branch,s.run)=(r.company,r.branch,r.id)
 LEFT JOIN genx.staff_payments p ON (s.company,s.branch,s.run)=(p.company,p.branch,p.run)
 WHERE s.company=$1 AND s.branch=$2 AND s.employee=$3 AND ($4::uuid IS NULL OR s.id=$4) AND r.status IN ('Approved','Paid')
 ORDER BY s.period DESC LIMIT 120`,
      [...scope, employee, id],
    )
    if (id) {
      ensure(slips.rowCount, 'SLIP_NOT_FOUND', 404)
      return slips.rows[0]
    }
    return { items: slips.rows }
  }
  if (name === 'attendance') {
    ensure(employee, 'EMPLOYEE_REQUIRED', 400)
    const logs = await db.query(
      `SELECT id,day::text,status,detail,version,request FROM genx.shifts WHERE company=$1 AND branch=$2 AND employee=$3 AND day BETWEEN $4 AND $5 ORDER BY day`,
      [...scope, employee, m + '-01', last(m)],
    )
    const plans = await db.query(
      `SELECT id,detail FROM genx.hr_records WHERE company=$1 AND branch=$2 AND employee=$3 AND kind='Roster' AND closed IS NULL AND detail->>'start'<=$4 AND detail->>'end'>=$5`,
      [...scope, employee, last(m), m + '-01'],
    )
    const missing = []
    for (const { detail } of plans.rows) {
      for (
        let d = Math.max(Date.parse(detail.start), Date.parse(m + '-01'));
        d <= Math.min(Date.parse(detail.end), Date.parse(day), Date.parse(last(m)));
        d += 86400000
      ) {
        const date = new Date(d).toISOString().slice(0, 10)
        if (!logs.rows.some((r) => r.day === date)) missing.push(date)
      }
    }
    return { employee, period: m, items: logs.rows, rosters: plans.rows, missing }
  }
  if (name === 'leave' || name === 'leaveRequests') {
    const requests = await db.query(
      `SELECT id,employee,kind,starts::text,ends::text,status,reason,decision,version FROM genx.absences
 WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR employee=$3) AND ends>=$4 AND starts<=$5 ORDER BY starts,id LIMIT 501`,
      [...scope, employee, m + '-01', last(m)],
    )
    const { rates } = await rules(ctx, m)
    const balances: Record<string, number> = {
      Annual: rates.annual,
      Casual: rates.casual,
      Medical: rates.medical,
    }
    if (employee) {
      const used = await db.query(
        `SELECT kind,sum(ends-starts+1)::int AS days FROM genx.absences WHERE company=$1 AND branch=$2 AND employee=$3 AND status='Approved' AND extract(year FROM starts)=$4 GROUP BY kind`,
        [...scope, employee, Number(m.slice(0, 4))],
      )
      for (const r of used.rows) if (Object.hasOwn(balances, r.kind)) balances[r.kind]! -= r.days
    }
    return {
      items: requests.rows.slice(0, 500),
      more: requests.rows.length > 500,
      balances: employee ? balances : null,
    }
  }
  const queries = {
    payrollRuns:
      'SELECT id,status,period,prepared,reviewer,version,day::text FROM genx.salary_runs WHERE company=$1 AND branch=$2 AND period=$3 ORDER BY id',
    advances:
      'SELECT id,employee,amount::float8 AS amount,installment::float8 AS installment,balance::float8 AS balance,starts FROM genx.advances WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR employee=$3) ORDER BY starts,id',
    salaryPayments:
      'SELECT id,amount::float8 AS amount,day::text,kind,reference,method,actor,run,loan FROM genx.staff_payments WHERE company=$1 AND branch=$2 AND period=$3 ORDER BY day,id',
    recruitment:
      'SELECT id,status,vacancy,detail,version FROM genx.recruitment WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR id=$3) ORDER BY id',
    staffFiles:
      'SELECT id,employee,kind,detail,closed::text,version FROM genx.hr_records WHERE company=$1 AND branch=$2 AND ($3::uuid IS NULL OR employee=$3) AND ($4::uuid IS NULL OR id=$4) ORDER BY id',
  }
  const sql = queries[name as keyof typeof queries]
  ensure(sql, 'UNKNOWN_HR_REPORT', 404)
  const values =
    name === 'staffFiles'
      ? [employee, id]
      : name === 'recruitment'
        ? [id]
        : name === 'advances'
          ? [employee]
          : [m]
  const result = await db.query(sql + ' LIMIT 501', [...scope, ...values])
  return { items: result.rows.slice(0, 500), more: result.rows.length > 500 }
}

type Clock = z.infer<typeof hrInputs.markShift> | z.infer<typeof hrInputs.correctShift>
function minutes(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(-2))
}
export function hours(input: Clock, standard: number) {
  const { start, end, pause, status, commission } = input
  if (status !== 'Present' && status !== 'Half day') {
    ensure(!start && !end && !pause && !commission, 'NONWORKING_SHIFT', 422)
    return { regular: 0, hours: 0 }
  }
  ensure(start && end, 'CLOCK_REQUIRED', 422)
  const duration = ((1440 + minutes(end) - minutes(start)) % 1440) - pause
  ensure(duration > 0 && duration <= 1200, 'INVALID_DURATION', 422)
  const cap = standard * (status === 'Half day' ? 30 : 60)
  return {
    regular: Math.round((Math.min(cap, duration) * 100) / 60),
    hours: Math.round((Math.max(0, duration - cap) * 100) / 60),
  }
}

export async function hr(ctx: Context, name: string, data: unknown, policy: Policy) {
  const { db, scope, actor, day } = ctx
  const now = day.slice(0, 7)
  if (['preparePayroll', 'staffLoan', 'payPayroll', 'reviewPayroll', 'remitPayroll'].includes(name))
    return salary(ctx, name, data, policy)
  if (name === 'saveEmployment') {
    const input = hrInputs.saveEmployment.parse(data)
    const {
      id,
      version,
      code,
      joined,
      name,
      login,
      agent,
      epfNo,
      phone,
      email,
      bank,
      account,
      emergency,
      ...job
    } = input
    ensure(
      !!id === !!version &&
        joined.slice(0, 7) <= job.from &&
        (!job.until || (job.until >= joined && job.until >= job.from + '-01')),
      'INVALID_TERMS',
      422,
    )
    ensure(!policy.through || job.from > policy.through.slice(0, 7), 'CLOSED_MONTH')
    const profile = { epfNo, phone, email, bank, account, emergency }
    for (const [value, role] of [
      [login, 'Employee'],
      [agent, 'Agent'],
    ] as const) {
      if (!value) continue
      const matched = await db.query(
        `SELECT 1 FROM genx.accounts a JOIN genx.memberships m ON m.company=a.company AND m.account=a.id WHERE a.company=$1 AND m.branch=$2 AND a.id=$3 AND a.role=ANY($4::text[]) AND m.employed AND a.active FOR SHARE`,
        [...scope, value, role === 'Employee' ? ['Employee', ...billableRoles] : [role]],
      )
      ensure(matched.rowCount, 'UNKNOWN_MEMBER', 404)
    }
    const conflict = await db.query(
      `SELECT 1 FROM genx.employees WHERE company=$1 AND ((branch=$2 AND (code=$3 OR login=$4 OR agent=$5)) OR (upper(profile->>'epfNo')=upper($6) AND $6<>'')) AND id IS DISTINCT FROM $7::uuid`,
      [...scope, code, login, agent, epfNo, id],
    )
    ensure(!conflict.rowCount, 'EMPLOYEE_ALREADY_REGISTERED')
    let employee = id
    if (id) {
      const old = await record(ctx, id)
      ensure(
        old.version === version &&
          !old.departed &&
          joined === old.joined &&
          code === old.code &&
          (login ?? null) === old.login &&
          (agent ?? null) === old.agent,
        'STALE_EMPLOYMENT',
      )
      await unlocked(ctx, id, job.from, policy)
      await db.query(
        'UPDATE genx.employees SET profile=$4,name=$5,version=version+1 WHERE company=$1 AND branch=$2 AND id=$3',
        [...scope, id, profile, name],
      )
    } else {
      const hired = await db.query(
        'INSERT INTO genx.employees(company,branch,code,name,joined,login,agent,profile) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [...scope, code, name, joined, login, agent, profile],
      )
      employee = hired.rows[0].id
    }
    const inserted = await db.query(
      `INSERT INTO genx.staff_terms(company,branch,employee,starts,terms) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [...scope, employee, job.from, job],
    )
    ensure(inserted.rowCount, 'DUPLICATE_EFFECTIVE_DATE')
    return { id: employee!, termsId: inserted.rows[0].id, version: version + 1 }
  }
  if (name === 'savePayPolicy') {
    const input = hrInputs.savePayPolicy.parse(data)
    ensure(!policy.through || input.from > policy.through.slice(0, 7), 'CLOSED_MONTH')
    const inserted = await db.query(
      `INSERT INTO genx.pay_rules(company,branch,starts,rules)
 SELECT $1,$2,$3,$4 WHERE NOT EXISTS(SELECT 1 FROM genx.payslips WHERE company=$1 AND branch=$2 AND period>=$3 AND NOT rejected)
 ON CONFLICT DO NOTHING RETURNING id`,
      [...scope, input.from, input],
    )
    ensure(inserted.rowCount, 'POLICY_IN_USE')
    return { id: inserted.rows[0].id, from: input.from }
  }
  if (name === 'exitEmployee') {
    const input = hrInputs.exitEmployee.parse(data)
    const person = await record(ctx, input.id)
    ensure(
      person.version === input.version &&
        !person.departed &&
        input.exit >= person.joined &&
        input.exit <= day,
      'INVALID_EXIT',
    )
    const m = input.exit.slice(0, 7)
    const checked = await db.query(
      `SELECT 1 FROM genx.shifts WHERE company=$1 AND branch=$2 AND employee=$3 AND day>$4
 UNION ALL SELECT 1 FROM genx.advances WHERE company=$1 AND branch=$2 AND employee=$3 AND balance>0
 UNION ALL SELECT 1 FROM genx.absences WHERE company=$1 AND branch=$2 AND employee=$3 AND (status='Pending' OR (status='Approved' AND ends>$4))
 UNION ALL SELECT 1 FROM genx.hr_records WHERE company=$1 AND branch=$2 AND employee=$3 AND kind IN ('Asset','Offboarding') AND closed IS NULL
 UNION ALL SELECT 1 FROM genx.pay_items WHERE company=$1 AND branch=$2 AND employee=$3 AND cancelled IS NULL AND period>$5
 UNION ALL SELECT 1 FROM genx.payslips WHERE company=$1 AND branch=$2 AND employee=$3 AND NOT rejected AND (period>$5 OR (period=$5 AND ($4::date<>($5||'-01')::date+interval '1 month - 1 day' AND snapshot->'rules'->>'proration'='Calendar days')))
 LIMIT 1`,
      [...scope, input.id, input.exit, m],
    )
    ensure(!checked.rowCount, 'CHECK_OFFBOARDING')
    await db.query(
      'UPDATE genx.employees SET departed=$4,version=version+1 WHERE company=$1 AND branch=$2 AND id=$3',
      [...scope, input.id, input.exit],
    )
    await db.query(
      "UPDATE genx.hr_records SET closed=$4 WHERE company=$1 AND branch=$2 AND employee=$3 AND kind='Roster' AND closed IS NULL AND detail->>'end'>$4::date::text",
      [...scope, input.id, input.exit],
    )
    for (const member of [person.login, person.agent]) {
      if (!member) continue
      await db.query(
        'UPDATE genx.memberships SET employed=false,policy_version=policy_version+1 WHERE company=$1 AND branch=$2 AND account=$3',
        [...scope, member],
      )
      await db.query('DELETE FROM genx.sessions WHERE company=$1 AND branch=$2 AND account=$3', [
        ...scope,
        member,
      ])
    }
    return { id: input.id, version: input.version + 1, status: 'Exited' }
  }
  if (name === 'payItem') {
    const input = hrInputs.payItem.parse(data)
    await unlocked(ctx, input.employee, input.period, policy)
    const worker = await record(ctx, input.employee)
    const end = [worker.departed ?? last(input.period), last(input.period)].sort()[0]!
    await available(ctx, input.employee, end)
    ensure(
      !['APIT', 'Deduction'].includes(input.component) || (!input.epf && !input.etf),
      'INVALID_BASE',
      422,
    )
    const result = await db.query(
      `INSERT INTO genx.pay_items(company,branch,employee,period,component,amount,epf,etf,note)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [
        ...scope,
        input.employee,
        input.period,
        input.component,
        input.amount,
        input.epf,
        input.etf,
        input.note,
      ],
    )
    return { id: result.rows[0].id, version: 1 }
  }
  if (name === 'cancelPayItem') {
    const input = hrInputs.cancelPayItem.parse(data)
    const row = await db.query(
      'SELECT employee,period FROM genx.pay_items WHERE company=$1 AND branch=$2 AND id=$3 AND cancelled IS NULL',
      [...scope, input.id],
    )
    ensure(row.rowCount && input.version === 1, 'INVALID_ITEM')
    await unlocked(ctx, row.rows[0].employee, row.rows[0].period, policy)
    await db.query(
      'UPDATE genx.pay_items SET cancelled=$4,reason=$5 WHERE company=$1 AND branch=$2 AND id=$3',
      [...scope, input.id, day, input.note],
    )
    return { id: input.id, version: 2 }
  }
  if (name === 'vacancy' || name === 'applicant') {
    const input = hrInputs[name].parse(data)
    const parent = 'vacancy' in input ? input.vacancy : null
    const result = await db.query(
      `INSERT INTO genx.recruitment(company,branch,vacancy,detail,status)
 SELECT $1,$2,$3,$4,$5 WHERE $3::uuid IS NULL OR EXISTS(SELECT 1 FROM genx.recruitment WHERE company=$1 AND branch=$2 AND id=$3 AND status='Open') RETURNING id`,
      [...scope, parent, input, parent ? 'Applied' : 'Open'],
    )
    ensure(result.rowCount, 'VACANCY_CLOSED')
    return { id: result.rows[0].id, version: 1 }
  }
  if (name === 'application') {
    const input = hrInputs.application.parse(data)
    const result = await db.query(
      `UPDATE genx.recruitment SET status=$4,version=version+1,detail=detail||jsonb_build_object('decision',$6::text)
 WHERE company=$1 AND branch=$2 AND id=$3 AND version=$5 AND ((status='Open' AND $4='Closed')
 OR (status IN ('Applied','Shortlisted','Interview') AND $4 IN ('Shortlisted','Interview','Offered','Declined') AND status<>$4))`,
      [...scope, input.id, input.status, input.version, input.note],
    )
    ensure(result.rowCount, 'STALE_RECRUITMENT')
    return { id: input.id, version: input.version + 1, status: input.status }
  }
  if (name === 'staffFile' || name === 'schedule') {
    const input = hrInputs[name].parse(data)
    const person = await record(ctx, input.employee)
    ensure(!person.departed, 'EXITED')
    const roster = 'roster' in input
    if (roster) {
      ensure(
        input.start <= input.end &&
          input.clockIn !== input.clockOut &&
          Date.parse(input.end) - Date.parse(input.start) <= 365 * 86400000,
        'INVALID_ROSTER',
        422,
      )
      await available(ctx, input.employee, input.start, input.end)
      await unlocked(ctx, input.employee, input.start.slice(0, 7), policy)
      const prior = await db.query(
        "SELECT 1 FROM genx.hr_records WHERE company=$1 AND branch=$2 AND employee=$3 AND kind='Roster' AND closed IS NULL AND detail->>'start'<=$5 AND detail->>'end'>=$4",
        [...scope, input.employee, input.start, input.end],
      )
      ensure(!prior.rowCount, 'OVERLAPPING_ROSTER')
    }
    const result = await db.query(
      'INSERT INTO genx.hr_records(company,branch,employee,kind,period,detail) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [
        ...scope,
        input.employee,
        roster ? 'Roster' : input.kind,
        (roster ? input.start : input.due).slice(0, 7),
        input,
      ],
    )
    return { id: result.rows[0].id, version: 1 }
  }
  if (name === 'closeStaffFile' || name === 'cancelSchedule') {
    const input = hrInputs[name].parse(data)
    const row = await db.query(
      'SELECT kind,employee,period FROM genx.hr_records WHERE company=$1 AND branch=$2 AND id=$3 AND version=$4 AND closed IS NULL',
      [...scope, input.id, input.version],
    )
    const item = row.rows[0]
    ensure(item && (name === 'cancelSchedule') === (item.kind === 'Roster'), 'STALE_HR_FILE')
    if (item.kind === 'Roster') await unlocked(ctx, item.employee, item.period, policy)
    await db.query(
      "UPDATE genx.hr_records SET closed=$4,version=version+1,detail=detail||jsonb_build_object('resolution',$5::text) WHERE company=$1 AND branch=$2 AND id=$3",
      [...scope, input.id, day, input.note],
    )
    return { id: input.id, version: input.version + 1 }
  }
  if (['markShift', 'correctShift'].includes(name)) {
    const input = hrInputs[name as 'markShift' | 'correctShift'].parse(data)
    const old =
      'id' in input
        ? (
            await db.query(
              'SELECT employee,day::text,version,request FROM genx.shifts WHERE company=$1 AND branch=$2 AND id=$3',
              [...scope, input.id],
            )
          ).rows[0]
        : null
    if ('id' in input) ensure(old && !old.request && old.version === input.version, 'STALE_SHIFT')
    const employee = 'employee' in input ? input.employee : old.employee
    const date = 'shift' in input ? input.shift : old.day
    const m = date.slice(0, 7)
    ensure(date <= day, 'FUTURE_ATTENDANCE', 422)
    await unlocked(ctx, employee, m, policy)
    const person = await available(ctx, employee, date)
    const { terms: job } = await terms(ctx, employee, m)
    const detail = { ...input, ...hours(input, job.standard), roster: input.roster ?? job.roster }
    if (person.agent && input.commission) await agentCheck(ctx, person.agent, m)
    if (old) {
      await db.query(
        'UPDATE genx.shifts SET status=$4,detail=$5,commission=$6,version=version+1 WHERE company=$1 AND branch=$2 AND id=$3',
        [...scope, old.id, input.status, detail, input.commission],
      )
      const id = 'id' in input ? input.id : old.id
      return { id, version: old.version + 1 }
    }
    const result = await db.query(
      `INSERT INTO genx.shifts(company,branch,employee,day,status,detail,commission) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
      [...scope, employee, date, input.status, detail, input.commission],
    )
    ensure(result.rowCount, 'DUPLICATE_SHIFT')
    return { id: result.rows[0].id, version: 1 }
  }
  return leave(ctx, name, data, policy)
}

async function leave(ctx: Context, name: string, data: unknown, policy: Policy) {
  const { scope, db, actor, day } = ctx
  const input = hrInputs[name as 'requestLeave' | 'applyLeave' | 'decideLeave' | 'cancelLeave'].parse(data)
  if ('leaveType' in input) {
    const employee = 'employee' in input ? z.uuid().parse(input.employee) : await own(ctx)
    const { start, end, leaveType, reason } = input
    const days = (Date.parse(end) - Date.parse(start)) / 86400000 + 1
    ensure(days > 0 && days <= 31 && start.slice(0, 4) === end.slice(0, 4), 'CHECK_DATES', 422)
    await available(ctx, employee, start, end)
    await unlocked(ctx, employee, start.slice(0, 7), policy)
    const created = await db.query(
      `INSERT INTO genx.absences(company,branch,employee,starts,ends,kind,reason,requester)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE NOT EXISTS(SELECT 1 FROM genx.absences WHERE company=$1 AND branch=$2 AND employee=$3
 AND status IN ('Pending','Approved') AND starts<=$5 AND ends>=$4) RETURNING id`,
      [...scope, employee, start, end, leaveType, reason, actor],
    )
    ensure(created.rowCount, 'OVERLAPPING_LEAVE')
    return { id: created.rows[0].id, version: 1, status: 'Pending' }
  }
  const result = await db.query(
    'SELECT *,starts::text AS first,ends::text AS last FROM genx.absences WHERE company=$1 AND branch=$2 AND id=$3',
    [...scope, input.id],
  )
  const row = result.rows[0]
  ensure(row && row.version === input.version, 'STALE_LEAVE')
  await unlocked(ctx, row.employee, row.first.slice(0, 7), policy)
  const status = 'decision' in input ? input.decision : 'Cancelled'
  ensure(row.status === 'Pending' || (status === 'Cancelled' && row.status === 'Approved'), 'LEAVE_DECIDED')
  ensure(actor !== row.requester, 'SECOND_REVIEWER_REQUIRED', 403)
  if (status === 'Approved') {
    const emp = await available(ctx, row.employee, row.first, row.last)
    ensure(emp.login !== actor, 'SELF_REVIEW', 403)
    const { rates } = await rules(ctx, row.last.slice(0, 7))
    const quota: Record<string, number> = {
      Annual: rates.annual,
      Casual: rates.casual,
      Medical: rates.medical,
    }
    if (Object.hasOwn(quota, row.kind)) {
      const prior = await db.query(
        "SELECT coalesce(sum(ends-starts+1),0)::int AS used FROM genx.absences WHERE company=$1 AND branch=$2 AND employee=$3 AND status='Approved' AND kind=$4 AND extract(year FROM starts)=extract(year FROM $5::date)",
        [...scope, row.employee, row.kind, row.first],
      )
      ensure(
        prior.rows[0].used + 1 + (Date.parse(row.last) - Date.parse(row.first)) / 86400000 <=
          quota[row.kind]!,
        'LEAVE_EXHAUSTED',
      )
    }
    const placed = await db.query(
      `INSERT INTO genx.shifts(company,branch,employee,day,status,detail,request)
 SELECT $1,$2,$3,d::date,$6,$7,$8 FROM generate_series($4::date,$5::date,'1 day') d ON CONFLICT DO NOTHING`,
      [
        ...scope,
        row.employee,
        row.first,
        row.last,
        row.kind === 'Unpaid' ? 'Unpaid' : 'Leave',
        { regular: 0, hours: 0, commission: 0 },
        input.id,
      ],
    )
    ensure(
      placed.rowCount === 1 + (Date.parse(row.last) - Date.parse(row.first)) / 86400000,
      'SHIFT_CONFLICT',
    )
  } else if (status === 'Cancelled') {
    await db.query('DELETE FROM genx.shifts WHERE company=$1 AND branch=$2 AND request=$3', [
      ...scope,
      input.id,
    ])
  }
  await db.query(
    'UPDATE genx.absences SET status=$4,reviewer=$5,decision=$6,version=version+1 WHERE company=$1 AND branch=$2 AND id=$3',
    [...scope, input.id, status, actor, input.note],
  )
  return { id: input.id, status, version: input.version + 1 }
}
