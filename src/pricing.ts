import { z } from 'zod'
import { ensure } from './stock.ts'

export const lkr = z.int().min(0).max(1_000_000_000_000)
const percentage = z.int().min(1).max(10000)
const tax = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9 ._-]+$/),
  kind: z.enum(['Sale', 'Purchase', 'Both', 'Levy']),
  rate: percentage,
  base: percentage,
  enabled: z.boolean(),
  from: z.iso.date().optional(),
  until: z.iso.date().optional(),
})
export const taxKey = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, '')
export const taxes = z
  .array(tax)
  .max(10)
  .refine((items) => {
    const names = new Set<string>()
    for (const row of items) {
      const key = taxKey(row.name)
      if (!key || names.has(key) || key === 'SVAT' || (row.from && row.until && row.from > row.until))
        return false
      if (key === 'VAT' && (row.name !== 'VAT' || row.kind !== 'Both')) return false
      if (key === 'SSCL' && (row.name !== 'SSCL' || row.kind !== 'Levy')) return false
      names.add(key)
    }
    return true
  })
export type Tax = z.infer<typeof tax>
export const defaults: Tax[] = [
  { name: 'VAT', kind: 'Both', rate: 1800, base: 10000, enabled: false },
  { name: 'SSCL', kind: 'Levy', rate: 250, base: 5000, enabled: false },
]

export function portion(value: number, units: number, total: number) {
  if (!total) return 0
  const scale = BigInt(total)
  return Number((BigInt(value) * BigInt(units) + scale / 2n) / scale)
}

export function bill(base: number, rules: Tax[], day: string, purchase = false, discount = 0) {
  ensure(Number.isSafeInteger(base) && base > discount && discount >= 0, 'INVALID_AMOUNT', 422)
  const merchandise = base - discount
  const charges = rules
    .filter(
      (r) =>
        r.enabled &&
        (!r.from || r.from <= day) &&
        (!r.until || r.until >= day) &&
        (r.kind === 'Both' || (purchase ? r.kind === 'Purchase' : r.kind === 'Sale' || r.kind === 'Levy')),
    )
    .map((r) => ({ ...r, amount: portion(merchandise, r.rate * r.base, 100_000_000) }))
  let tax = 0,
    levy = 0
  for (const c of charges) {
    if (c.kind === 'Levy') levy += c.amount
    else tax += c.amount
  }
  return { base, discount, merchandise, charges, tax, levy, grand: merchandise + tax }
}

type Priced = { sku: string; qty: number; price: number }
export function lineShare(lines: Priced[], sku: string, amount: number, start: number, qty: number) {
  const line = lines.find((x) => x.sku === sku)
  ensure(line && start >= 0 && qty > 0 && start + qty <= line.qty, 'INVALID_SLICE', 422)
  const basis = lines.reduce((s, x) => s + x.price * x.qty, 0)
  const before = lines.slice(0, lines.indexOf(line)).reduce((s, x) => s + x.price * x.qty, start * line.price)
  return portion(amount, before + qty * line.price, basis) - portion(amount, before, basis)
}

export function lowestPrice(list: number, rules: { kind: string; price: number; discount_bps: number }[]) {
  let price = list
  let source = 'List'
  for (const r of rules) {
    const value = r.kind === 'Dealer' ? Math.max(1, portion(list, 10000 - r.discount_bps, 10000)) : r.price
    if (value < price) {
      price = value
      source = r.kind
    }
  }
  return { price, source }
}
