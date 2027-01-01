import { Pool } from 'pg'
import { databaseUrl } from './config.ts'
import { checkDatabase } from './migrations.ts'
import { operatorInput } from './subscription-schema.ts'
import { operateBilling } from './subscriptions.ts'
import { RequestError } from './request.ts'

async function main() {
  if (process.stdin.isTTY) throw Error('Redirect a reviewed billing operation on stdin')
  let data = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    data += chunk
    if (data.length > 4096) throw Error('Invalid input')
  }
  const input = operatorInput.parse(JSON.parse(data))
  const pool = new Pool({
    connectionString: databaseUrl(process.env.DATABASE_URL),
    max: 1,
    connectionTimeoutMillis: 4000,
  })
  try {
    await checkDatabase(pool)
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const result = await operateBilling(db, input)
      await db.query('COMMIT')
      console.log(JSON.stringify(result))
    } catch (err) {
      await db.query('ROLLBACK')
      throw err
    } finally {
      db.release()
    }
  } finally {
    await pool.end()
  }
}
main().catch((e) => {
  console.error(JSON.stringify({ code: e instanceof RequestError ? e.code : 'BILLING_OPERATION_FAILED' }))
  process.exitCode = 1
})
