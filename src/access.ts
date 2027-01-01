type Window = {
  days: number[]
  start: string | null
  end: string | null
  from: string | null
  until: string | null
}

export function allowedNow(policy: Window, date: string, clock: string) {
  if ((policy.from && date < policy.from) || (policy.until && date > policy.until)) return false
  const { start, end } = policy
  let weekday = new Date(date + 'T00:00:00Z').getUTCDay() || 7
  if (start && end) {
    if (start > end) {
      if (clock < end) weekday = weekday === 1 ? 7 : weekday - 1
      else if (clock < start) return false
    } else if (clock < start || clock >= end) return false
  }
  return policy.days.includes(weekday)
}

export const actions = [
  'reportsRead', 'exportReports', 'ownSubscription', 'paySubscription',
  'staffRead','ownStaff','payRead','manageEmployees','attendance','payRules','approveLeave','ownLeave','payItems','paySalaries','preparePayroll','approvePayroll','viewMember','editMember','manageRewards','customerDesk','runStop','viewStops','assignAgent','agentBooks','requestReturn','resolveReturn','makeRefund','viewPayments','receivePayment','settlePayment','viewSales','issueInvoice','manageAccess', 'setLimits', 'Expense', 'Purchase', 'Margin', 'Discount', 'review', 'audit', 'catalogueRead', 'manageCatalogue', 'checkAvailability', 'stockRead', 'purchaseRead', 'stock', 'controlStock', 'matchBill','financeRead','quotePrice','creditRead','makeJournal','checkJournal','setPricing','setCredit','lockBooks','holdCredit']
const grants = new Map([
  ['Manager', actions],
  ['Customer',['viewMember','editMember','viewPayments','checkout','viewSales']],
  ['Agent',['runStop','viewStops']],
  ['HR',['staffRead','manageEmployees','attendance','approveLeave','payItems','payRead']],
  ['Employee',['ownStaff','ownLeave']],
  ['Accounts', ['paySubscription','staffRead','payItems','paySalaries','preparePayroll','payRead','customerDesk','agentBooks','viewStops','makeRefund','viewPayments','receivePayment','settlePayment','viewSales','issueInvoice','financeRead','quotePrice','creditRead','makeJournal','setCredit','Expense', 'review', 'purchaseRead', 'matchBill']],
  ['Inventory', ['Purchase', 'catalogueRead', 'manageCatalogue', 'checkAvailability', 'stockRead', 'purchaseRead', 'stock']],
  ['Sales', ['customerDesk','assignAgent','viewStops','requestReturn','receivePayment','viewSales','issueInvoice','quotePrice','creditRead','holdCredit','Margin', 'Discount', 'catalogueRead', 'checkAvailability']],
])

export function permissions(role: string, denied: string[], readOnly: boolean) {
  return (grants.get(role) ?? []).filter(action => !denied.includes(action) && (!readOnly || (role==='Employee' && action==='ownStaff') || ['reportsRead','financeRead','creditRead','audit','catalogueRead','checkAvailability', 'stockRead','purchaseRead'].includes(action)))
}

export function canReview(user: { id: string; role: string }, row: {
  requester: string; requester_role: string; reason: string
}) {
  return user.id !== row.requester && (user.role === 'Manager' ||
    (user.role === 'Accounts' && row.requester_role === 'Manager' && ['Margin', 'Discount'].includes(row.reason)))
}
