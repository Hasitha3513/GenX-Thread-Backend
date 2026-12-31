import type { Pool } from 'pg'
import { z } from 'zod'
import { RequestError } from './request.ts'
import { readGroups, readTyres } from './catalogue.ts'
import { groupTree, normalize, validate, type Fit } from './tyres.ts'

const publicPath = /^\/api\/v1\/(public|storefront)\/(catalogue|products|vehicles|seasons)(?:\/([a-zA-Z0-9_-]{1,210}))?$/
export function publicRoute(path: string) {
  const match = publicPath.exec(path)
  if (!match || (match[1] === 'storefront' && match[2] !== 'products') ||
      (match[3] && match[2] !== 'products' && match[2] !== 'vehicles')) return null
  return '/api/v1/' + match[1] + '/' + match[2] + (match[3] ? '/:id' : '')
}

// Decimal points distinguish industrial sizes. Treat X and × as the same separator.
const sizeKey = (value: string) => value.toUpperCase().replace(/×/g, 'X').replace(/[\s/-]/g, '')
const string = z.string().trim().min(1).max(120)
const filters = z.strictObject({
  q: string, size: string, brand: string, category: string, tyreGroup: string, code: string,
  tread: string, season: string, construction: string, rim: string, variant: string,
  availability: z.enum(['available','unavailable','enquiry']),
  lang: z.enum(['en','si','ta']), make: string, model: string, trim: string,
  axle: z.enum(['Front','Rear','Trailer']), year: z.string().regex(/^(?:19\d\d|20\d\d|2100)$/),
  offset: z.string().regex(/^\d{1,6}$/), limit: z.string().regex(/^[1-9]\d?$/),
}).partial()

function fitmentMatch(f: Fit, input: z.infer<typeof filters>) {
  return (!input.make || normalize(f.make) === normalize(input.make)) &&
    (!input.model || normalize(f.model) === normalize(input.model)) &&
    (!input.trim || normalize(f.variant) === normalize(input.trim)) &&
    (!input.axle || input.axle === f.axle) &&
    (!input.year || (f.year <= +input.year && +input.year <= f.through))
}

export async function publicCatalogue(pool: Pool, store: string, branch: string, url: string) {
  const [path, ...queryParts] = url.split('?')
  const search = queryParts.join('?')
  const [, section, resource, key] = publicPath.exec(path!)!
  const params = new URLSearchParams(search)
  if (new Set(params.keys()).size !== params.size) throw new RequestError(400, 'DUPLICATE_FILTER')
  const db = await pool.connect()
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const scope: [string, string] = [store, branch]
    const active = await db.query(`SELECT (now() AT TIME ZONE b.timezone)::date::text AS day
      FROM genx.branches b JOIN genx.companies c ON c.code=b.company
      WHERE b.company=$1 AND b.id=$2 AND b.active AND c.active`, scope)
    if (!active.rowCount) throw new RequestError(404, 'NOT_FOUND')
    if (resource === 'seasons') {
      const { date } = validate(z.strictObject({ date: z.iso.date().optional() }), Object.fromEntries(params))
      const day = date ?? active.rows[0].day
      const result = await db.query('SELECT events FROM genx.seasons WHERE company=$1 AND branch=$2 AND day=$3',
        [...scope, day])
      await db.query('COMMIT')
      return { day, events: result.rows[0]?.events ?? [] }
    }
    const filter = validate(filters, Object.fromEntries(params))
    if (filter.variant && !(key && section === 'public' && resource === 'products'))
      throw new RequestError(400, 'INVALID_VARIANT')
    const groups = await readGroups(db, scope)
    const tree = groupTree(groups)
    const visible = new Set(groups.filter(g => tree.get(g.id)?.every(x => x.visible)).map(g => g.id))
    const shop = section === 'storefront'
    const products = await readTyres(db, scope, true, !shop && resource === 'products' ? key : undefined, shop ? key : undefined)
    const offers = await db.query(`SELECT sku,min(price) AS price FROM genx.price_rules
      WHERE company=$1 AND branch=$2 AND kind='Offer' AND active AND $3 BETWEEN starts AND ends
      GROUP BY sku`, [...scope, active.rows[0].day])
    const prices = new Map<string, number>(offers.rows.map(row => [row.sku, row.price]))
    for (const product of products) {
      const offer = prices.get(product.id)
      if (offer && product.price && offer < product.price) product.price = offer
    }
    await db.query('COMMIT')
    const byModel = new Set<string>()
    const types = new Map<string,string>()
    type Product = Omit<(typeof products)[number], 'translations' | 'version' | 'published'>
    const matches: (Product & { groupLabel: string; path: string; vehiclePath: string })[] = []
    const fitting = filter.make || filter.model || filter.trim || filter.year || filter.axle
    for (const p of products) {
      if (!visible.has(p.tyreGroup) || (shop && p.reference)) continue
      const groupPath = tree.get(p.tyreGroup)!
      const groupLabel = groupPath.map(g => g.name).join(' / ')
      const first = !byModel.has(p.slug)
      byModel.add(p.slug)
      if (resource === 'vehicles' && key && p.vehicle !== key) continue
      if (filter.tyreGroup && !groupPath.some(g => g.id === filter.tyreGroup)) continue
      if (filter.code && !p.code.split(' / ').includes(filter.code)) continue
      if (filter.size && sizeKey(filter.size) !== sizeKey(p.size)) continue
      if (filter.brand && filter.brand !== p.brand || filter.category && filter.category !== p.category ||
          filter.rim && filter.rim !== p.rim || filter.tread && filter.tread !== p.tread ||
          filter.season && filter.season !== p.season || filter.construction && filter.construction !== p.construction ||
          filter.availability && filter.availability !== p.availability) continue
      const { translations, version, published, ...product } = p
      const translated = filter.lang === 'si' || filter.lang === 'ta' ? translations[filter.lang] : undefined
      if (filter.q) {
        const words = [p.id,p.brand,p.name,p.size,p.size.replace('X','-'),p.rating,p.code,p.category,groupLabel,
          p.tread,p.terrain,p.season,p.features,p.layout,p.position,p.tube,p.construction,
          ...Object.values(p.details),translated?.name,translated?.description].join(' ')
        const index = normalize(words)
        const query = normalize(filter.q)
        if (!query || !(index.includes(query) || filter.q.split(/\s+/).every(w => normalize(w) && index.includes(normalize(w))))) continue
      }
      const fitments = fitting ? p.fitments.filter(f => fitmentMatch(f, filter)) : p.fitments
      if (fitting && !fitments.length) continue
      types.set(p.vehicle, p.category)
      matches.push({ ...product, ...translated, groupLabel, fitments,
        path: '/tyres/' + p.slug + '/' + (first ? '' : '?variant=' + encodeURIComponent(p.id)),
        vehiclePath: '/vehicles/' + p.vehicle + '/' })
    }
    if (key && !matches.length) throw new RequestError(404, 'NOT_FOUND')
    if (shop && key) return { product: matches[0] }
    if (resource === 'vehicles' && !key)
      return { items: [...types].map(([slug, category]) => ({ slug, category, path: '/vehicles/' + slug + '/' })) }
    if (resource === 'products' && key) {
      const selected = filter.variant ? matches.find(p => p.id === filter.variant) : matches[0]
      if (!selected) throw new RequestError(404, 'UNKNOWN_VARIANT')
      return { product: selected, variants: matches }
    }
    const offset = Number(filter.offset ?? 0)
    const limit = Number(filter.limit ?? 50)
    const facets = (key: 'brand' | 'size' | 'tread' | 'season' | 'construction') =>
      [...new Set(matches.map(p => p[key]).filter(Boolean))].sort()
    return { items: matches.slice(offset, offset + limit), total: matches.length,
      nextOffset: offset + limit < matches.length ? offset + limit : null,
      brands: facets('brand'), sizes: facets('size'), treads: facets('tread'), seasons: facets('season'),
      constructions: facets('construction'),
      groups: groups.filter(g => visible.has(g.id)).map(({ id, name, parent }) => ({ id, name, parent })) }
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
