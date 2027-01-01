import {openingMigration} from './openings.ts'
import { cutoverMigration } from './cutover.ts'
import { billingMigration } from './subscription-schema.ts'
import { stagingMigration } from './workspace.ts'
import {hrMigration} from './hr-schema.ts'
import {accountMigration} from './customers.ts'
import {deliveryMigration} from './delivery.ts'
import { returnsMigration } from './returns.ts'
import { paymentMigration } from './payments.ts'
import { salesMigration } from './sales.ts'
import { financeMigration } from './finance-schema.ts'
import { inventoryMigration } from './inventory-schema.ts'
import { catalogueMigration } from './catalogue-schema.ts'
import { accessMigration } from './access-schema.ts'
import { identityMigration } from './identity-schema.ts'
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'

// Add new versions in order. Never edit the SQL of an applied version.
const migrations = [
  { version: 1, up: 'CREATE SCHEMA genx', down: 'DROP SCHEMA genx' },
  identityMigration,
  accessMigration,
  catalogueMigration,
  inventoryMigration,
  financeMigration,
  salesMigration,
  paymentMigration,
  returnsMigration,
  deliveryMigration,
  accountMigration,
  hrMigration,
  stagingMigration,
  billingMigration,
  cutoverMigration,
  openingMigration,
]

function checksum(sql: string) {
  return createHash('sha256').update(sql).digest('hex')
}

export async function migrate(pool: Pool, direction: 'up' | 'down') {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(7415093)')
    await client.query(`CREATE TABLE IF NOT EXISTS public.genx_migrations (
      version integer PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`)
    const { rows } = await client.query<{version: number, checksum: string}>(
      'SELECT version, checksum FROM public.genx_migrations ORDER BY version'
    )
    for (const [index, row] of rows.entries()) {
      const migration = migrations[index]
      if (!migration || migration.version !== row.version || checksum(migration.up) !== row.checksum)
        throw new Error('Unexpected migration history')
    }
    if (direction === 'up') {
      for (const migration of migrations.slice(rows.length)) {
        await client.query(migration.up)
        await client.query('INSERT INTO public.genx_migrations(version, checksum) VALUES ($1, $2)',
          [migration.version, checksum(migration.up)])
      }
    } else if (rows.length) {
      const last = migrations[rows.length - 1]!
      await client.query(last.down)
      await client.query('DELETE FROM public.genx_migrations WHERE version = $1', [last.version])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function checkDatabase(pool: Pool) {
  const latest = migrations.at(-1)!
  const result = await pool.query(
    "SELECT 1 FROM public.genx_migrations WHERE version = $1 AND checksum = $2 AND to_regnamespace('genx') IS NOT NULL",
    [latest.version, checksum(latest.up)]
  )
  if (result.rowCount !== 1) throw new Error('Database setup pending')
}
