import { RequestError } from './request.ts'

// Revision 9. Prices are LKR minor units and tax is zero for this rate card.
export const plan = 'TREAD-DEMO-1'
export const seatRate = 100000
export const reportsRate = 150000
export type Assignment = { day: string; seats: number; reports: boolean }
type Line = { kind: 'PRODUCT_SEAT' | 'PRODUCT_ADDON' | 'ONE_TIME_SERVICE'; label: string; grossMinor: number }
export type Payment = { ref: string; amount: number; day: string; state: 'CONFIRMED' | 'FAILED' | 'UNKNOWN' }
export type Bill = {
  id: string
  period: string
  due: string
  totalMinor: number
  lines: Line[]
  payments: Payment[]
}
export type Book = {
  tenant: string
  group: string
  currency: 'LKR'
  plan: string
  revision: number
  payer: { limit: number; expires: string } | null
  assignments: Assignment[]
  bills: Bill[]
  events: { day: string; actor: string; detail: string; revision: number }[]
}
const sum = (values: number[]) => values.reduce((n, v) => n + v, 0)

export function shift(period: string, delta: number) {
  const date = new Date(period + '-01T00:00:00Z')
  date.setUTCMonth(date.getUTCMonth() + delta)
  return date.toISOString().slice(0, 7)
}
export function invoiceId(tenant: string, period: string) {
  return 'GX-' + tenant + '-' + period.replace('-', '')
}
export function monthly(a: Assignment) {
  return a.seats * seatRate + (a.reports ? reportsRate : 0)
}

export function estimate(book: Pick<Book, 'assignments' | 'tenant'>, period: string): Bill {
  const next = shift(period, 1)
  const days = Math.round((Date.parse(next + '-01') - Date.parse(period + '-01')) / 86400000)
  let seatDays = 0,
    reportsDays = 0
  for (let i = 1; i <= days; i++) {
    const current = period + '-' + String(i).padStart(2, '0')
    const assignment = book.assignments.findLast((a) => a.day <= current)
    if (!assignment) throw new RequestError(409, 'MISSING_RATE')
    seatDays += assignment.seats
    if (assignment.reports) reportsDays++
  }
  // Half-up once per line. The fixture uses an exclusive zero-tax policy.
  const prorate = (amount: number) => Math.floor((2 * amount + days) / (2 * days))
  const lines: Bill['lines'] = [
    {
      kind: 'PRODUCT_SEAT',
      label: 'GenX Tread · ' + seatDays + ' seat-days / ' + days,
      grossMinor: prorate(seatDays * seatRate),
    },
  ]
  if (reportsDays)
    lines.push({
      kind: 'PRODUCT_ADDON',
      label: 'Reports · ' + reportsDays + ' days / ' + days,
      grossMinor: prorate(reportsDays * reportsRate),
    })
  if (period === book.assignments[0]?.day.slice(0, 7))
    lines.push({ kind: 'ONE_TIME_SERVICE', label: 'One-time connection', grossMinor: 500000 })
  return {
    id: invoiceId(book.tenant, period),
    period,
    due: next + '-07',
    totalMinor: sum(lines.map((l) => l.grossMinor)),
    lines,
    payments: [],
  }
}
export function projection(b: Bill, today: string) {
  const appliedMinor = sum(b.payments.filter((p) => p.state === 'CONFIRMED').map((p) => p.amount))
  const exposureMinor = sum(b.payments.filter((p) => p.state === 'UNKNOWN').map((p) => p.amount))
  const outstandingMinor = b.totalMinor - appliedMinor
  return {
    appliedMinor,
    exposureMinor,
    outstandingMinor,
    collectibleMinor: outstandingMinor,
    overdueMinor: today > b.due ? outstandingMinor : 0,
    availableMinor: exposureMinor ? 0 : outstandingMinor,
    collectionBlock: exposureMinor ? 'UNKNOWN_ATTEMPT' : 'NONE',
  }
}
export function status(b: Bill, today: string) {
  const p = projection(b, today)
  return p.exposureMinor
    ? 'Checking payment'
    : !p.outstandingMinor
      ? 'Paid'
      : p.overdueMinor
        ? 'Overdue'
        : p.appliedMinor
          ? 'Part paid'
          : 'Unpaid'
}
export function invoiceView(book: Book, id: string, asOf: Date) {
  const bill = book.bills.find((b) => b.id === id)
  if (!bill) throw new RequestError(404, 'INVOICE_NOT_FOUND')
  const today = new Date(asOf.getTime() + 330 * 60_000).toISOString().slice(0, 10)
  const p = projection(bill, today)
  const revision = 1 + bill.payments.filter((a) => a.state === 'CONFIRMED').length
  return {
    id: bill.id,
    groupId: book.group,
    currency: book.currency,
    asOf: asOf.toISOString(),
    dueDate: bill.due,
    state: p.outstandingMinor ? 'ISSUED' : 'PAID',
    totalMinor: bill.totalMinor,
    netMinor: bill.totalMinor,
    taxMinor: 0,
    creditMinor: 0,
    debitMinor: 0,
    disputedMinor: 0,
    reservedMinor: 0,
    ...p,
    lines: bill.lines.map((line, i) => ({
      ...line,
      id: bill.id + '-' + (i + 1),
      sourceKey: book.plan + '/' + bill.period + '/' + line.kind,
      productId: 'tread',
      balanceRevision: revision,
      netMinor: line.grossMinor,
      taxMinor: 0,
    })),
  }
}
