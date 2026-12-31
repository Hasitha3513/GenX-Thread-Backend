import { z } from 'zod'
import { RequestError } from './request.ts'

export const slug = (value: string) => value.toLowerCase().replace(/\+/g, '-plus')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
export const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9\u0d80-\u0dff\u0b80-\u0bff]/g, '')
const text = (max: number) => z.string().trim().max(max).regex(/^[^\x00-\x1f\x7f]*$/)
const required = (max: number) => text(max).min(1)
export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)
const choice = (values: string[]) => z.enum(['', ...values]).default('')
const source = text(300).refine(v => {
  if (!v) return true
  if (!URL.canParse(v)) return false
  const url = new URL(v)
  return url.protocol === 'https:' && !url.username && !url.password
})
const translation = z.strictObject({ name: required(120), description: text(600) })
export const groupSchema = z.strictObject({
  id: identifier, name: required(80), parent: z.union([identifier, z.literal('')]), visible: z.boolean(),
})
export const tyreSchema = z.strictObject({
  id: identifier, brand: required(80), name: required(120), category: required(80), tyreGroup: identifier,
  size: required(40).refine(v => v === 'Ask HMTP' || (/^[a-zA-Z0-9 .()/×+-]+$/.test(v) && /\d/.test(v))),
  construction: z.enum(['Bias', 'Radial', 'Ask HMTP', 'Solid', 'Bias-belted']),
  picture: text(180).regex(/^\/products\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:jpg|jpeg|webp|png|avif)$/),
  source, description: text(600), option: text(100), rating: text(60), rim: text(32), code: text(80),
  reference: z.boolean().default(false),
  details: z.record(required(80), text(250)).refine(v => Object.keys(v).length <= 25),
  tread: choice(['Rib', 'Lug', 'Rib-Lug', 'Block', 'Chevron', 'Rock', 'Smooth', 'Other']),
  season: choice(['Summer', 'All-season', 'All-weather', 'Winter']),
  tube: choice(['Tubeless (TL)', 'Tube type (TT)', 'Solid', 'Tube type', 'Tubeless']),
  position: choice(['Steer', 'Drive', 'Trailer', 'Front', 'Rear', 'All positions']),
  layout: choice(['Symmetric', 'Asymmetric', 'Directional', 'Directional asymmetric']),
  terrain: choice(['Highway', 'City', 'Mixed terrain', 'Off-road', 'Rock & quarry', 'Field', 'Industrial floor', 'Turf']),
  loadIndex: text(7).regex(/^(?:\d{1,3}(?:\/\d{1,3})?)?$/).default(''),
  speedSymbol: text(4).toUpperCase().regex(/^(?:[A-Z][0-9]?|ZR|\(Y\))?$/).default(''),
  depth: text(6).refine(v => !v || (/^\d{1,3}(?:\.\d{1,2})?$/.test(v) && +v > 0 && +v <= 200)).default(''),
  features: text(260).default(''), specSource: text(150).default(''),
  translations: z.strictObject({ si: translation.optional(), ta: translation.optional() }).default({}),
  price: z.int().positive().nullable().default(null),
  availability: z.enum(['enquiry', 'available', 'unavailable']).default('enquiry'),
  published: z.boolean(),
}).refine(p => !p.season || p.specSource)
  .refine(p => !p.reference || (p.source && p.price === null && p.availability === 'enquiry'))
  .refine(p => !!slug(p.brand) && !!slug(p.name) && !!slug(p.category) && !!normalize(p.size))
export type Tyre = z.infer<typeof tyreSchema>
export type Group = z.infer<typeof groupSchema>
export const fitSchema = z.strictObject({
  make: required(64), model: required(80), variant: required(80),
  year: z.int().min(1900).max(2100), through: z.int().min(1900).max(2100),
  axle: z.enum(['Front','Rear','Trailer']), source: required(200), verified: z.iso.date(),
}).refine(f => f.year <= f.through && normalize(f.make) && normalize(f.model) && normalize(f.variant))
export type Fit = z.infer<typeof fitSchema>

export function groupTree(groups: Group[]) {
  const lookup = new Map(groups.map(g => [g.id, g]))
  const paths = new Map<string, Group[]>()
  for (const group of groups) {
    const path: Group[] = []
    let next: Group | undefined = group
    while (next) {
      if (path.length === 5 || path.includes(next)) throw new RequestError(422, 'INVALID_HIERARCHY')
      path.unshift(next)
      if (!next.parent) break
      next = lookup.get(next.parent)
      if (!next) throw new RequestError(422, 'MISSING_PARENT')
    }
    paths.set(group.id, path)
  }
  return paths
}

export function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new RequestError(400, 'INVALID_CATALOGUE_DATA')
  return result.data
}
