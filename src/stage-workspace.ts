import { cutover } from './cutover.ts'
import { readFile, stat } from 'node:fs/promises'
import { databaseUrl } from './config.ts'
import { Pool } from 'pg'
import { checkDatabase } from './migrations.ts'
import { previewWorkspace, stageWorkspace } from './workspace.ts'

async function main() {
  const [action, path, company, review, ...extra] = process.argv.slice(2)
  if (
    !path ||
    extra.length ||
    !(
      (action === 'preview' && company && !review) ||
      (['stage', 'activate', 'rollback', 'verify'].includes(action ?? '') && company && review)
    )
  )
    throw Error('INVALID_ARGUMENTS')
  if ((await stat(path)).size > 32_000_000) throw Error('EXPORT_TOO_LARGE')
  const raw = await readFile(path)
  if (action === 'preview') return { company, report: previewWorkspace(raw).report }
  const approved: unknown = JSON.parse(await readFile(review!, 'utf8'))
  const pool = new Pool({
    connectionString: databaseUrl(process.env.DATABASE_URL),
    max: 1,
    connectionTimeoutMillis: 5000,
    application_name: 'workspace-' + action,
  })
  try {
    await checkDatabase(pool)
    if (action === 'activate' || action === 'verify' || action === 'rollback')
      return await cutover(pool, company!, raw, approved, action)
    return await stageWorkspace(pool, company!, raw, approved)
  } finally {
    await pool.end()
  }
}
main()
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((error) => {
    console.error(
      error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'STAGING_FAILED',
    )
    process.exitCode = 1
  })
