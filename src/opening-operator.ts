import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { databaseUrl } from './config.ts'
import { checkDatabase } from './migrations.ts'
import { openings } from './openings.ts'

async function main() {
  const [action, file] = process.argv.slice(2)
  if (!file || !action) throw Error('PLAN_REQUIRED')
  const plan = JSON.parse(await readFile(file, 'utf8'))
  const pool = new Pool({ connectionString: databaseUrl(process.env.DATABASE_URL) })
  try {
    await checkDatabase(pool)
    console.log(JSON.stringify(await openings(pool, action, plan, process.env.CUTOVER_APPROVAL)))
  } finally {
    await pool.end()
  }
}
main().catch((e) => {
  console.error(e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'OPENING_FAILED')
  process.exitCode = 1
})
