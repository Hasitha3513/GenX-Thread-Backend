import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

export function createApp(check: () => Promise<void>, log: (line: string) => void = console.log) {
  return createServer(async (req, res) => {
    const requestId = randomUUID()
    const started = performance.now()
    res.setHeader('X-Request-Id', requestId)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    const path = req.url?.split('?')[0]
    const route = path === '/health/live' || path === '/health/ready' ? path : 'unknown'
    res.once('finish', () => log(JSON.stringify({
      event: 'request', requestId, route, method: req.method, status: res.statusCode,
      durationMs: Math.round(performance.now() - started),
    })))
    function reply(status: number, body: object) {
      res.statusCode = status
      res.end(JSON.stringify({ ...body, requestId }))
    }
    if (route === 'unknown') return reply(404, { code: 'NOT_FOUND' })
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD')
      return reply(405, { code: 'METHOD_NOT_ALLOWED' })
    }
    if (route === '/health/live') return reply(200, { status: 'alive' })
    try {
      await check()
      reply(200, { status: 'ready' })
    } catch {
      reply(503, { code: 'NOT_READY' })
    }
  })
}
