import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { createApp } from '../src/http.ts'

export async function exerciseCatalogue(pool: Pool) {
  await pool.query(`INSERT INTO genx.companies(code,name) VALUES ('CAT','Tyres'),('ALT','Other');
    INSERT INTO genx.branches(company,id,name) VALUES ('CAT','HQ','Store'),('CAT','B1','Depot'),('ALT','HQ','Foreign')`)
  async function session(name: string, role: string, branch = 'HQ', company = 'CAT') {
    const token = randomBytes(32).toString('base64url')
    const account = await pool.query(`INSERT INTO genx.accounts(company,name,username,password_hash,role)
      VALUES ($1,$2,$2,'fixture',$3) RETURNING id`, [company,name,role])
    const id = account.rows[0].id
    await pool.query('INSERT INTO genx.memberships(company,account,branch) VALUES ($1,$2,$3)', [company,id,branch])
    await pool.query('INSERT INTO genx.sessions(company,account,branch,digest) VALUES ($1,$2,$3,$4)',
      [company,id,branch,createHash('sha256').update(token).digest()])
    return token
  }
  const editor = await session('operator','Inventory')
  const manager = await session('manager','Manager')
  const sales = await session('sales','Sales')
  const customer = await session('customer','Customer')
  const depot = await session('depot','Manager','B1')
  const other = await session('remote','Manager','HQ','ALT')
  const server = createApp(async () => {}, () => {}, { pool, store: 'CAT', branch: 'HQ' })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/'
    async function call(path: string, status: number | number[] = 200, token?: string, body?: object) {
      const response = await fetch(base + path, {
        method: body ? (/verify|withdraw/.test(path) ? 'POST' : 'PUT') : 'GET',
        headers: { 'Content-Type':'application/json', ...(token ? { Authorization: 'Bearer '+token } : {}) },
        body: JSON.stringify(body),
      })
      const data = await response.json()
      assert.ok([status].flat().includes(response.status), path + ' ' + response.status + ' ' + data.code)
      return { ...data, http: response.status }
    }
    const root = { id: 'car', name: 'Light vehicles', parent: '', visible: true }
    const child = { id: 'suv', name: 'SUV', parent: 'car', visible: true }
    const group = (data: object, version = 0, status = 201) => call('catalogue/group',status,editor,{group:data,version})
    const product = {
      id: 'SKU1', brand: 'Example', name: 'Trail+', category: 'SUVs', tyreGroup: 'suv',
      picture: '/products/sample.webp', source: 'https://example.org/spec',
      description: 'Mixed surface', size: '205/55R16', construction: 'Radial', rating: '4 PR',
      rim: '16', option: '205/55R16', code: 'A-1 / B-1', details: {}, published: true,
      loadIndex: '112/108', speedSymbol: 'H', depth: '9.25', price: 18000, availability: 'available',
      translations: { si: { name: 'ටයර්', description: 'උදාහරණය' } },
    }
    const save = (p: object, version = 0, status: number | number[] = 201) =>
      call('catalogue/product',status,editor,{product:p,version})
    await call('catalogue/manage',401)
    await call('catalogue/manage',403,customer)
    await call('catalogue/group',403,sales,{version:0,group:root})
    await group(root)
    await group(child)
    await group({ ...root, parent:'suv' },1,422)
    await group({ ...root,id:'other',name:'LIGHT VEHICLES' },0,409)
    for (const patch of [{ depth:'0' },{ speedSymbol:'12' },{ loadIndex:'9000' },{ season:'Winter' },
      { picture:'/products/../private.png' },{ reference:true },{ cost:123 },{ source:'javascript:void(0)' }])
      await save({ ...product,...patch },0,400)
    await save(product)
    await save({ ...product, id:'SKU2', size:'215/60R16' })
    await save({ ...product, id:'guide', size:'195/65R15', price:null, availability:'enquiry', reference:true })
    await save({ ...product, id:'draft', published:false })
    for (const actor of [depot,other]) assert.equal((await call('catalogue/manage',200,actor)).products.length,0)
    assert.equal((await call('catalogue/manage',200,sales)).products.length,4)
    await call('catalogue/product',409,depot,{product,version:1})
    assert.equal((await call('public/catalogue')).total,3)
    assert.equal((await call('storefront/products')).total,2)
    await call('storefront/products/guide',404)
    await call('storefront/products/draft',404)
    await call('public/catalogue?company=ALT',400)
    await call('public/catalogue?size=16&size=17',400)
    await call('public/catalogue?limit=0',400)
    assert.equal((await call('public/catalogue?q=trail%20205&size=20555R16&code=B-1&tyreGroup=car')).total,1)
    assert.equal((await call('public/catalogue?size=20.5/55R16')).total,0)
    assert.equal((await call('public/vehicles?brand=Missing')).items.length,0)
    const list = await call('public/catalogue?limit=1')
    assert.equal(list.nextOffset,1)
    assert.equal(list.items[0].path,'/tyres/example-trail-plus/')
    assert.equal((await call('public/products/example-trail-plus?variant=SKU2')).product.id,'SKU2')
    await call('public/products/example-trail-plus?variant=draft',404)
    assert.equal((await call('public/vehicles/suvs')).total,3)
    assert.equal((await call('storefront/products/SKU1?lang=si')).product.name,'ටයර්')
    assert.equal((await call('storefront/products/SKU1?lang=ta')).product.name,product.name)
    assert.equal((await call('public/catalogue?make=Test')).total,0)
    const fitment = { make:'Test', model:'Car', variant:'GT', year:2019, through:2023,
      axle:'Front', verified:'2025-01-01', source:'Sample specification 4' }
    await call('catalogue/verify',422,manager,{id:'guide',version:1,fitment})
    const fit = await call('catalogue/verify',200,manager,{id:'SKU1',version:1,fitment})
    await call('catalogue/verify',409,manager,{id:'SKU1',version:2,fitment})
    assert.equal((await call('public/catalogue?make=test&model=car&year=2022&trim=gt&axle=Front')).total,1)
    assert.equal((await call('public/catalogue?make=test&year=2024')).total,0)
    await call('catalogue/withdraw',200,manager,{ id:'SKU1',version:2,fitmentId:fit.fitmentId })
    assert.equal((await call('public/catalogue?make=test')).total,0)
    await call('catalogue/verify',200,manager,{id:'SKU1',version:3,fitment})
    const edits = await Promise.all([1,2].map(n => save({ ...product, size:'225/60R16', price:18000+n },4,[200,409])))
    assert.deepEqual(edits.map(r=>r.http).sort(),[200,409])
    assert.equal((await call('public/catalogue?make=test')).total,0)
    await group({ ...root,visible:false },1,200)
    assert.equal((await call('public/catalogue')).total,0)
    await call('public/products/example-trail-plus',404)
    await group(root,2,200)
    assert.equal((await call('public/catalogue')).total,3)
    assert.ok((await call('audit',200,manager)).items.some((r: {action:string}) => r.action==='catalogue_product'))
    await call('public/seasons?date=2027-02-29',400)
    await pool.query("UPDATE genx.branches SET active=false WHERE company='CAT' AND id='HQ'")
    await call('public/catalogue',404)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
