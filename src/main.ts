import { googleVerifier } from './google.ts'
import { loadConfig } from './config.ts'
import { checkDatabase } from './migrations.ts'
import { createPool } from './database.ts'
import { createApp } from './http.ts'

function start() {
  const config = loadConfig(process.env)
  const pool = createPool(config.url)
  const server = createApp(() => checkDatabase(pool), console.log, {
    pool,
    store: config.store,
    branch: config.branch,
    verifyGoogle: config.clientId ? googleVerifier(config.clientId) : undefined,
  })
  server.on('error', () => {
    console.error(JSON.stringify({ event: 'server_error' }))
    process.exitCode = 1
    server.close()
  })
  server.once('close', () => void pool.end())
  server.listen(config.port, config.host, () => {
    console.log(JSON.stringify({ event: 'listening', port: config.port }))
  })
  function shutdown() {
    server.close()
    setTimeout(() => server.closeAllConnections(), 5000).unref()
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

try {
  start()
} catch (error) {
  console.error(JSON.stringify({ event: 'startup_error', message: error instanceof Error ? error.message : 'Invalid configuration' }))
  process.exitCode = 1
}
