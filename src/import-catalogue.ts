import { z } from 'zod'
import { loadConfig } from './config.ts'
import { createPool } from './database.ts'
import { checkModels, insertTyre, type Scope } from './catalogue.ts'
import { groupTree, groupSchema, tyreSchema } from './tyres.ts'

const event = z.strictObject({
  id: z.string().min(1), name: z.string().min(1), theme: z.string().min(1),
  design: z.string().min(1), messages: z.array(z.string().max(500)).length(3),
})
const snapshot = z.strictObject({
  groups: z.array(groupSchema).min(1).max(500),
  products: z.array(tyreSchema).min(1).max(5000),
  calendar: z.record(z.iso.date(), z.array(event).max(50)),
})

async function run() {
  const config = loadConfig(process.env)
  const scope: Scope = [config.store, config.branch]
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const part of process.stdin) {
    raw += part
    if (raw.length > 16_000_000) throw new Error('Snapshot too large')
  }
  const { groups, products, calendar } = snapshot.parse(JSON.parse(raw))
  const tree = groupTree(groups)
  if (groups.length !== tree.size || products.some(p => !tree.has(p.tyreGroup)) ||
      new Set(products.map(p => p.id)).size !== products.length)
    throw new Error('Invalid category or duplicate SKU')
  checkModels(products)
  const pool = createPool(config.url)
  try {
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)])
      const branch = await db.query(`SELECT 1 FROM genx.branches b JOIN genx.companies c ON c.code=b.company
        WHERE b.company=$1 AND b.id=$2 AND b.active AND c.active FOR SHARE OF b,c`, scope)
      if (!branch.rowCount) throw new Error('Provision the configured active store branch first')
      const existing = await db.query(`SELECT 1 FROM genx.tyre_groups WHERE company=$1 AND branch=$2
        UNION ALL SELECT 1 FROM genx.seasons WHERE company=$1 AND branch=$2 LIMIT 1`, scope)
      if (existing.rowCount) throw new Error('Target catalogue already initialized')
      groups.sort((a,b) => tree.get(a.id)!.length - tree.get(b.id)!.length)
      for (const g of groups) {
        await db.query(`INSERT INTO genx.tyre_groups(company,branch,id,name,parent,visible,builtin)
          VALUES ($1,$2,$3,$4,$5,$6,true)`, [...scope, g.id,g.name,g.parent || null,g.visible])
      }
      for (const p of products) await insertTyre(db, scope, p)
      await db.query(`INSERT INTO genx.seasons(company,branch,day,events)
        SELECT $1,$2,key::date,value FROM jsonb_each($3::jsonb)`, [...scope, calendar])
      await db.query('COMMIT')
      console.log(JSON.stringify({ groups: groups.length, variants: products.length, eventDays: Object.keys(calendar).length }))
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
  } finally {
    await pool.end()
  }
}

run().catch(error => {
  const failure = error instanceof z.ZodError ? error.issues.slice(0,5).map(issue => issue.path) :
    error instanceof Error && ['Target catalogue already initialized','Provision the configured active store branch first',
      'Invalid category or duplicate SKU','Snapshot too large'].includes(error.message) ? error.message : 'Check input, scope and schema'
  console.error(JSON.stringify({ event: 'catalogue_import_failed', failure }))
  process.exitCode = 1
})
