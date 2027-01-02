import { z } from 'zod'
import { ensure, version, type Context } from './stock.ts'
import { lkr } from './pricing.ts'
import { cash } from './payments.ts'
import type { Policy } from './books.ts'

export const hrMigration = {
  version: 12,
  up: `
 CREATE TABLE genx.employees(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),code text NOT NULL,
 name text NOT NULL,joined date NOT NULL,departed date,login uuid,agent uuid,profile jsonb NOT NULL,
 version integer NOT NULL DEFAULT 1,PRIMARY KEY(company,branch,id),UNIQUE(company,branch,code),
 UNIQUE(company,branch,login),UNIQUE(company,branch,agent),CHECK(departed>=joined),
 FOREIGN KEY(company,branch) REFERENCES genx.branches,FOREIGN KEY(company,login,branch) REFERENCES genx.memberships,
 FOREIGN KEY(company,agent,branch) REFERENCES genx.memberships);
 CREATE UNIQUE INDEX staff_epf_number ON genx.employees(company,upper(profile->>'epfNo')) WHERE profile->>'epfNo'<>'';
 CREATE TABLE genx.staff_terms(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),employee uuid NOT NULL,
 starts text NOT NULL,terms jsonb NOT NULL,PRIMARY KEY(company,branch,id),UNIQUE(company,branch,employee,starts),
 FOREIGN KEY(company,branch,employee) REFERENCES genx.employees);
 CREATE TABLE genx.pay_rules(
 company text NOT NULL,branch text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),starts text NOT NULL,
 rules jsonb NOT NULL,PRIMARY KEY(company,branch,id),UNIQUE(company,branch,starts),FOREIGN KEY(company,branch) REFERENCES genx.branches);
 CREATE TABLE genx.absences(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),employee uuid NOT NULL,
 starts date NOT NULL,ends date NOT NULL,kind text NOT NULL,reason text NOT NULL,requester uuid NOT NULL,
 status text NOT NULL DEFAULT 'Pending',reviewer uuid,decision text,version integer NOT NULL DEFAULT 1,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,branch,employee) REFERENCES genx.employees,
 FOREIGN KEY(company,requester) REFERENCES genx.accounts,FOREIGN KEY(company,reviewer) REFERENCES genx.accounts,
 CHECK(ends>=starts),CHECK(requester<>reviewer));
 CREATE INDEX leave_period ON genx.absences(company,branch,employee,starts,ends);
 CREATE TABLE genx.shifts(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),employee uuid NOT NULL,
 day date NOT NULL,status text NOT NULL,detail jsonb NOT NULL,commission bigint NOT NULL DEFAULT 0,
 request uuid,version integer NOT NULL DEFAULT 1,PRIMARY KEY(company,branch,id),UNIQUE(company,branch,employee,day),
 FOREIGN KEY(company,branch,request) REFERENCES genx.absences,FOREIGN KEY(company,branch,employee) REFERENCES genx.employees);
 CREATE TABLE genx.hr_records(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),employee uuid NOT NULL,
 kind text NOT NULL,period text NOT NULL,detail jsonb NOT NULL,version integer NOT NULL DEFAULT 1,closed date,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,branch,employee) REFERENCES genx.employees);
 CREATE INDEX hr_records_by_employee ON genx.hr_records(company,branch,employee,period);
 CREATE TABLE genx.pay_items(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),employee uuid NOT NULL,
 period text NOT NULL,component text NOT NULL,amount bigint NOT NULL CHECK(amount>0),
 epf boolean NOT NULL,etf boolean NOT NULL,note text NOT NULL,cancelled date,reason text,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,branch,employee) REFERENCES genx.employees);
 CREATE INDEX pay_item_period ON genx.pay_items(company,branch,employee,period);
 CREATE TABLE genx.advances(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),employee uuid NOT NULL,
 starts text NOT NULL,amount bigint NOT NULL,installment bigint NOT NULL,balance bigint NOT NULL,
 PRIMARY KEY(company,branch,id),FOREIGN KEY(company,branch,employee) REFERENCES genx.employees,
 CHECK(installment BETWEEN 1 AND amount AND balance BETWEEN 0 AND amount));
 CREATE TABLE genx.salary_runs(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),period text NOT NULL,
 prepared uuid NOT NULL,day date NOT NULL,note text NOT NULL,reviewer uuid,decision text,reviewed date,
 status text NOT NULL DEFAULT 'Pending',version integer NOT NULL DEFAULT 1,
 PRIMARY KEY(company,branch,id),UNIQUE(company,branch,id,period),
 FOREIGN KEY(company,branch) REFERENCES genx.branches,FOREIGN KEY(company,prepared) REFERENCES genx.accounts,
 FOREIGN KEY(company,reviewer) REFERENCES genx.accounts,
 CHECK(prepared<>reviewer),CHECK(status IN ('Pending','Approved','Rejected','Paid')));
 CREATE TABLE genx.payslips(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),run uuid NOT NULL,period text NOT NULL,
 employee uuid NOT NULL,snapshot jsonb NOT NULL,rejected boolean NOT NULL DEFAULT false,
 PRIMARY KEY(company,branch,id),UNIQUE(company,branch,run,employee),
 FOREIGN KEY(company,branch,employee) REFERENCES genx.employees,
 FOREIGN KEY(company,branch,run,period) REFERENCES genx.salary_runs(company,branch,id,period));
 CREATE UNIQUE INDEX active_payslips ON genx.payslips(company,branch,employee,period) WHERE NOT rejected;
 CREATE TABLE genx.staff_payments(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),actor uuid NOT NULL,day date NOT NULL,
 period text NOT NULL,kind text NOT NULL,method text NOT NULL,reference text NOT NULL,amount bigint NOT NULL CHECK(amount>0),
 run uuid,loan uuid,note text NOT NULL,PRIMARY KEY(company,branch,id),UNIQUE(company,reference),
 UNIQUE(company,branch,run),UNIQUE(company,branch,loan),FOREIGN KEY(company,actor) REFERENCES genx.accounts,
 FOREIGN KEY(company,branch,run) REFERENCES genx.salary_runs(company,branch,id),FOREIGN KEY(company,branch,loan) REFERENCES genx.advances);
 CREATE TABLE genx.remitted_dues(
 company text NOT NULL,branch text NOT NULL,slip uuid NOT NULL,fund text NOT NULL,payment uuid NOT NULL,amount bigint NOT NULL CHECK(amount>0),
 PRIMARY KEY(company,branch,slip,fund),FOREIGN KEY(company,branch,slip) REFERENCES genx.payslips,
 FOREIGN KEY(company,branch,payment) REFERENCES genx.staff_payments);
 CREATE TABLE genx.recruitment(
 company text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),vacancy uuid,detail jsonb NOT NULL,
 status text NOT NULL,version integer NOT NULL DEFAULT 1,PRIMARY KEY(company,branch,id),
 FOREIGN KEY(company,branch) REFERENCES genx.branches,FOREIGN KEY(company,branch,vacancy) REFERENCES genx.recruitment);
 CREATE TRIGGER protect_salary_payments BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.staff_payments FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_dues BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.remitted_dues FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_terms BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.staff_terms FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_pay_rules BEFORE UPDATE OR DELETE OR TRUNCATE ON genx.pay_rules FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();
 CREATE TRIGGER protect_slips BEFORE UPDATE OF snapshot,period,employee,run OR DELETE OR TRUNCATE ON genx.payslips FOR EACH STATEMENT EXECUTE FUNCTION genx.reject_audit_edit();`,
  down: `DROP TABLE genx.recruitment,genx.remitted_dues,genx.staff_payments,genx.payslips,genx.salary_runs,
 genx.advances,genx.pay_items,genx.hr_records,genx.shifts,genx.absences,genx.staff_terms,genx.pay_rules,genx.employees;`,
}

export const period = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
const note = z.string().trim().min(1).max(250)
const label = note.max(100)
const money = lkr.min(1)
const change = { id: z.uuid(), version }
const staff = { employee: z.uuid() }
const bank = {
  method: z.enum(['Cash', 'Bank transfer', 'Cheque']),
  reference: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9/_-]{1,80}$/),
}
const roster = z.enum(['Day', 'Early', 'Late', 'Night', 'Flexible'])
const text = z.string().trim().max(120).default('')
const from = { from: period, note }
const rate = z.number().min(0).max(100).multipleOf(0.01)
const allowance = z.int().min(0).max(366)
const employment = {
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{1,50}$/),
  name: label,
  joined: z.iso.date(),
  epfNo: text,
  phone: text,
  email: text,
  emergency: text,
  bank: text,
  account: z.union([z.literal(''), z.string().regex(/^\d{4}$/)]).default(''),
  login: z.uuid().optional(),
  agent: z.uuid().optional(),
  ...from,
  department: label,
  site: label,
  title: label,
  contract: z.enum(['Permanent', 'Probation', 'Fixed term', 'Casual labour', 'Part time', 'Trainee']),
  basis: z.enum(['Monthly', 'Daily', 'Hourly']),
  salary: money,
  rate: lkr,
  standard: z.int().min(1).max(16),
  allowance: lkr,
  roster,
  until: z.iso.date().optional(),
}
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const shift = {
  status: z.enum(['Present', 'Half day', 'Leave', 'Absent', 'Unpaid']),
  start: clock.optional(),
  end: clock.optional(),
  pause: z.int().min(0).max(720).default(0),
  commission: lkr.default(0),
  roster: roster.optional(),
}
const fund = z.enum(['EPF', 'ETF', 'APIT', 'Other deductions'])
const ids = z
  .array(z.uuid())
  .min(1)
  .max(100)
  .refine((a) => new Set(a).size === a.length)
const request = {
  start: z.iso.date(),
  end: z.iso.date(),
  leaveType: z.enum(['Annual', 'Casual', 'Medical', 'Unpaid', 'Special paid']),
  reason: note,
}
export const hrInputs = {
  saveEmployment: z.strictObject({
    ...employment,
    id: z.uuid().optional(),
    version: z.int().nonnegative().default(0),
  }),
  exitEmployee: z.strictObject({ ...change, exit: z.iso.date(), note }),
  staffFile: z.strictObject({
    ...staff,
    kind: z.enum([
      'Onboarding',
      'Contract',
      'Training',
      'Safety training',
      'Benefit',
      'Asset',
      'Performance',
      'Grievance',
      'Disciplinary',
      'Offboarding',
    ]),
    subject: label,
    note,
    due: z.iso.date(),
    score: z.int().min(0).max(100).optional(),
  }),
  closeStaffFile: z.strictObject({ ...change, note }),
  vacancy: z.strictObject({
    title: label,
    department: label,
    site: label,
    openings: z.int().min(1).max(500),
    note,
  }),
  applicant: z.strictObject({ vacancy: z.uuid(), name: label, contact: label, note }),
  application: z.strictObject({
    ...change,
    status: z.enum(['Shortlisted', 'Interview', 'Offered', 'Declined', 'Closed']),
    note,
  }),
  savePayPolicy: z.strictObject({
    ...from,
    employeeEPF: rate.min(8),
    companyEPF: rate.min(12),
    etf: rate.min(3),
    proration: z.enum(['Manual', 'Calendar days']),
    divisor: z.int().min(1).max(31),
    annual: allowance,
    casual: allowance,
    medical: allowance,
  }),
  markShift: z.strictObject({ ...staff, shift: z.iso.date(), ...shift, note: text }),
  correctShift: z.strictObject({ ...change, ...shift, note }),
  schedule: z.strictObject({
    ...staff,
    start: z.iso.date(),
    end: z.iso.date(),
    roster,
    clockIn: clock,
    clockOut: clock,
    site: label,
  }),
  cancelSchedule: z.strictObject({ ...change, note }),
  requestLeave: z.strictObject({ ...staff, ...request }),
  applyLeave: z.strictObject(request),
  decideLeave: z.strictObject({ ...change, decision: z.enum(['Approved', 'Rejected']), note }),
  cancelLeave: z.strictObject({ ...change, note }),
  payItem: z.strictObject({
    ...staff,
    period,
    component: z.enum(['Bonus', 'Allowance', 'Incentive', 'Arrears', 'Deduction', 'APIT']),
    amount: money,
    epf: z.boolean().default(false),
    etf: z.boolean().default(false),
    note,
  }),
  cancelPayItem: z.strictObject({ ...change, note }),
  staffLoan: z.strictObject({
    ...staff,
    start: period,
    amount: money,
    installment: money,
    purpose: z.enum(['Salary advance', 'Staff loan']),
    note,
    ...bank,
  }),
  preparePayroll: z.strictObject({ period, employees: ids, confirm: z.literal(true), note }),
  reviewPayroll: z.strictObject({ ...change, decision: z.enum(['Approved', 'Rejected']), note }),
  payPayroll: z.strictObject({ ...change, ...bank, expectedNet: money }),
  remitPayroll: z.strictObject({ period, fund, amount: money, payments: ids, note, ...bank }),
}
export const hrGrants = {
  saveEmployment: 'manageEmployees',
  exitEmployee: 'manageEmployees',
  staffFile: 'manageEmployees',
  closeStaffFile: 'manageEmployees',
  vacancy: 'manageEmployees',
  applicant: 'manageEmployees',
  application: 'manageEmployees',
  savePayPolicy: 'payRules',
  markShift: 'attendance',
  correctShift: 'attendance',
  schedule: 'attendance',
  cancelSchedule: 'attendance',
  requestLeave: 'attendance',
  applyLeave: 'ownLeave',
  decideLeave: 'approveLeave',
  cancelLeave: 'approveLeave',
  payItem: 'payItems',
  cancelPayItem: 'payItems',
  staffLoan: 'paySalaries',
  preparePayroll: 'preparePayroll',
  reviewPayroll: 'approvePayroll',
  payPayroll: 'paySalaries',
  remitPayroll: 'paySalaries',
}
export const hrReads = new Map([
  ['employees', 'staffRead'],
  ['staffFiles', 'manageEmployees'],
  ['recruitment', 'manageEmployees'],
  ['attendance', 'staffRead'],
  ['leaveRequests', 'staffRead'],
  ['employment', 'ownStaff'],
  ['leave', 'ownStaff'],
  ['payslips', 'ownStaff'],
  ['payPolicies', 'payRead'],
  ['payrollRuns', 'payRead'],
  ['payrollRun', 'payRead'],
  ['eligibility', 'payRead'],
  ['liabilities', 'payRead'],
  ['payItems', 'payRead'],
  ['advances', 'payRead'],
  ['salaryPayments', 'payRead'],
])
export type Terms = z.infer<typeof hrInputs.saveEmployment>
export type Rates = z.infer<typeof hrInputs.savePayPolicy>
export type Shift = z.infer<typeof hrInputs.markShift> & {
  id: string
  version: number
  regular: number
  hours: number
}
export type PayItem = z.infer<typeof hrInputs.payItem> & { id: string }
export const defaults: Rates = {
  from: '1900-01',
  note: 'Workspace defaults',
  proration: 'Manual',
  employeeEPF: 8,
  companyEPF: 12,
  etf: 3,
  divisor: 26,
  annual: 14,
  casual: 7,
  medical: 7,
}
export function last(month: string) {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10)
}
export async function record(ctx: Context, id: string) {
  const result = await ctx.db.query(
    `SELECT id,code,name,joined::text,departed::text,login,agent,profile,version FROM genx.employees WHERE company=$1 AND branch=$2 AND id=$3 FOR UPDATE`,
    [...ctx.scope, id],
  )
  ensure(result.rowCount, 'EMPLOYEE_NOT_FOUND', 404)
  return result.rows[0]
}
export async function rules(ctx: Context, m: string) {
  const result = await ctx.db.query(
    'SELECT id,rules FROM genx.pay_rules WHERE company=$1 AND branch=$2 AND starts<=$3 ORDER BY starts DESC LIMIT 1',
    [...ctx.scope, m],
  )
  const rates: Rates = result.rows[0]?.rules ?? defaults
  return { rates, policyId: result.rows[0]?.id ?? 'Default' }
}
export async function terms(ctx: Context, id: string, m: string) {
  const result = await ctx.db.query(
    'SELECT id,terms FROM genx.staff_terms WHERE company=$1 AND branch=$2 AND employee=$3 AND starts<=$4 ORDER BY starts DESC LIMIT 1',
    [...ctx.scope, id, m],
  )
  ensure(result.rowCount, 'MISSING_TERMS', 422)
  return result.rows[0] as { id: string; terms: Terms }
}
export async function unlocked(ctx: Context, id: string, m: string, policy: Policy) {
  ensure(!policy.through || m > policy.through.slice(0, 7), 'CLOSED_MONTH')
  const found = await ctx.db.query(
    'SELECT 1 FROM genx.payslips WHERE company=$1 AND branch=$2 AND employee=$3 AND period>=$4 AND NOT rejected LIMIT 1',
    [...ctx.scope, id, m],
  )
  ensure(!found.rowCount, 'PAYROLL_LOCKED')
}
export async function available(ctx: Context, id: string, from: string, to = from) {
  const employee = await record(ctx, id)
  ensure(
    from <= to && employee.joined <= from && (!employee.departed || employee.departed >= to),
    'OUTSIDE_EMPLOYMENT',
    422,
  )
  const contract = await terms(ctx, id, from.slice(0, 7))
  ensure(!contract.terms.until || to <= contract.terms.until, 'CONTRACT_ENDED', 422)
  return employee
}
