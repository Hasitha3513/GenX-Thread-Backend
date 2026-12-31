// Compare a freshly imported store with its trusted source checkout after npm run build.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPool } from '../dist/src/database.js'
import { loadConfig } from '../dist/src/config.js'
import { publicCatalogue } from '../dist/src/storefront.js'

const root = resolve(process.argv[2] ?? '../GenX-Thread-frontend', 'src')
const read = file => import(pathToFileURL(resolve(root, file)).href)
const [{ catalogue }, { variantPath, vehiclePages, models }, { eventsOn }] = await Promise.all([
  read('catalogue.js'), read('routes.js'), read('seasons/calendar.js'),
])
const config = loadConfig(process.env)
const pool = createPool(config.url)
const get = route => publicCatalogue(pool, config.store, config.branch, '/api/v1/' + route)
try {
  const list = await get('public/catalogue')
  assert.equal(list.total, catalogue.length)
  const items = []
  for (let page = list; ; page = await get('public/catalogue?offset=' + page.nextOffset)) {
    items.push(...page.items)
    if (page.nextOffset === null) break
  }
  assert.deepEqual(items.map(p => p.id), catalogue.map(p => p.id))
  const shop = await get('storefront/products')
  assert.equal(shop.total, catalogue.filter(p => !p.reference).length)
  for (const tyre of catalogue) {
    const target = variantPath(tyre)
    const { product } = await get('public/products/' + target.slice('/tyres/'.length).replace('/?', '?').replace(/\/$/, ''))
    assert.equal(product.path, target)
    for (const key of ['id','brand','name','size','rating','construction','picture','source','category','tyreGroup'])
      assert.equal(product[key], tyre[key], tyre.id + ' ' + key)
    assert.equal(product.fitments.length, 0)
  }
  for (const vehicle of vehiclePages) {
    const page = await get('public' + vehicle.path.slice(0,-1))
    assert.equal(page.total, vehicle.variants.length)
    assert.deepEqual(page.items.map(p => p.id), vehicle.variants.slice(0,50).map(p => p.id))
  }
  for (const date of ['2026-01-01','2026-05-30','2027-12-25','2030-01-01','2035-12-31']) {
    const page = await get('public/seasons?date=' + date)
    assert.deepEqual(page.events.map(e => e.id), eventsOn(date).map(e => e.id))
  }
  console.log(JSON.stringify({ variants: items.length, models: models.length, vehicles: vehiclePages.length,
    storefront: shop.total, calendarChecks: 5 }))
} finally {
  await pool.end()
}
