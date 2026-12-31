import { databaseUrl } from './config.ts'
import { createPool } from './database.ts'
import { migrate } from './migrations.ts'

async function run() {
  const direction = process.argv[2] ?? 'up'
  if (direction !== 'up' && direction !== 'down') throw new Error('Use up or down')
  const pool = createPool(databaseUrl(process.env.DATABASE_URL))
  try {
    await migrate(pool, direction)
    console.log(JSON.stringify({ event: 'migration_complete', direction }))
  } finally {
    await pool.end()
  }
}

run().catch(() => {
  console.error(JSON.stringify({ event: 'migration_failed', hint: 'Check DATABASE_URL, database access and migration history' }))
  process.exitCode = 1
})
