import { exerciseBilling } from './subscription.ts'
import { exerciseWorkspace } from './workspace.ts'
import { exerciseFinance } from './finance.ts'
import { exerciseInventory } from './inventory.ts'
import { exerciseCatalogue } from './catalogue.ts'
import { exerciseAccess } from './access.ts'
import { exerciseAuth } from './auth.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { databaseUrl } from '../src/config.ts'
import { createPool } from '../src/database.ts'
import { checkDatabase, migrate } from '../src/migrations.ts'

test('isolated PostgreSQL bootstrap, concurrent replay, transactional failure and rollback', async (t) => {
  const url = databaseUrl(process.env.TEST_DATABASE_URL)
  assert.equal(new URL(url).pathname, '/genx_test', 'Use a dedicated genx_test database')
  const pool = createPool(url)
  t.after(async () => pool.end())
  const { rows } = await pool.query(`SELECT current_database() AS db, to_regnamespace('genx') AS schema,
    to_regclass('public.genx_migrations') AS ledger`)
  assert.deepEqual(rows[0], { db: 'genx_test', schema: null, ledger: null }, 'Use a fresh test database')
  await assert.rejects(checkDatabase(pool))
  await pool.query('CREATE SCHEMA genx')
  await assert.rejects(migrate(pool, 'up'), { code: '42P06' })
  const rolledBack = await pool.query("SELECT to_regclass('public.genx_migrations') AS ledger")
  assert.equal(rolledBack.rows[0].ledger, null)
  await pool.query('DROP SCHEMA genx')
  await Promise.all([migrate(pool, 'up'), migrate(pool, 'up')])
  await checkDatabase(pool)
  const applied = await pool.query('SELECT version FROM public.genx_migrations ORDER BY version')
  assert.deepEqual(applied.rows, [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }, { version: 11 }, { version: 12 }, { version: 13 }, { version: 14 }, { version: 15 }, { version: 16 }])
  await t.test('company, branch and authentication HTTP journeys', () => exerciseAuth(pool))
  await t.test('branch policy, independent review and audit', () => exerciseAccess(pool))
  await migrate(pool, 'down')
  await assert.rejects(checkDatabase(pool))
  await migrate(pool, 'up')
  await t.test('catalogue publication, branch isolation and verified fitment', () => exerciseCatalogue(pool))
  await t.test('inventory, purchasing and partial transfers', () => exerciseInventory(pool))
  const postings = async () => (await pool.query(
    'SELECT company,branch,source,ref,debit,credit,amount FROM genx.entries ORDER BY 1,2,3,4,5,6,7'
  )).rows
  const before = await postings()
  assert.ok(before.length)
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'up')
  assert.deepEqual(await postings(), before)
  await t.test('pricing, credit and ledger HTTP journeys', () => exerciseFinance(pool))
  await checkDatabase(pool)
  await t.test('workspace reconciliation, isolation and concurrent staging', () => exerciseWorkspace(pool))
  await t.test('subscription authority, invoicing, payment evidence and report entitlement', () => exerciseBilling(pool))
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await migrate(pool, 'down')
  await pool.query('DROP TABLE public.genx_migrations')
})
