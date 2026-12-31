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

export const actions = ['manageAccess', 'setLimits', 'Expense', 'Purchase', 'Margin', 'Discount', 'review', 'audit', 'catalogueRead', 'manageCatalogue']
const grants = new Map([
  ['Manager', actions],
  ['Accounts', ['Expense', 'review']],
  ['Inventory', ['Purchase', 'catalogueRead', 'manageCatalogue']],
  ['Sales', ['Margin', 'Discount', 'catalogueRead']],
])

export function permissions(role: string, denied: string[], readOnly: boolean) {
  return (grants.get(role) ?? []).filter(action => !denied.includes(action) && (!readOnly || action === 'audit' || action === 'catalogueRead'))
}

export function canReview(user: { id: string; role: string }, row: {
  requester: string; requester_role: string; reason: string
}) {
  return user.id !== row.requester && (user.role === 'Manager' ||
    (user.role === 'Accounts' && row.requester_role === 'Manager' && ['Margin', 'Discount'].includes(row.reason)))
}
