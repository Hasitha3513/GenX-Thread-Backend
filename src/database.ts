import { Pool } from 'pg'

export function createPool(url: string) {
  const pool = new Pool({
    connectionString: url,
    max: 5,
    connectionTimeoutMillis: 1500,
    idleTimeoutMillis: 10000,
    statement_timeout: 3000,
    query_timeout: 4000,
    application_name: 'genx-thread',
  })
  pool.on('error', () => console.error(JSON.stringify({ event: 'database_connection_error' })))
  return pool
}
