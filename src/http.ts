import { billingPath } from './subscriptions.ts'
import { reportPath, reportRoute } from './reports.ts'
import {hrPath} from './hr.ts'
import {returnPath} from './returns.ts'
import {orderPath} from './sales.ts'
import { inventoryPath } from './inventory.ts'
import { publicRoute } from './storefront.ts'
import { RequestError } from './request.ts'
import { authRoutes, type AuthOptions } from './auth.ts'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

export function createApp(check: () => Promise<void>, log: (line: string) => void = console.log, auth?: AuthOptions) {
  const api = auth && authRoutes(auth)
  return createServer(async (req, res) => {
    const requestId = randomUUID()
    const started = performance.now()
    res.setHeader('X-Request-Id', requestId)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    const path = req.url?.split('?')[0] ?? ''
    const memberRoute=/^\/api\/v1\/me\/(orders|invoices|requests|returns|quotes)\/[a-f0-9-]{36}$/.exec(path)
    const report = reportPath(path) ? reportRoute : undefined
    const route = billingPath(path)?.route ?? report ?? (memberRoute ? '/api/v1/me/'+memberRoute[1] : hrPath(path,req.method)?.route ?? returnPath(path)?.route ?? orderPath(path)?.route ?? inventoryPath(path,req.method)?.route ?? publicRoute(path) ?? (path === '/health/live' || path === '/health/ready' || api?.routes.has(path) ? path : 'unknown'))
    res.once('finish', () => log(JSON.stringify({
      event: 'request', requestId, route, method: req.method, status: res.statusCode,
      durationMs: Math.round(performance.now() - started),
    })))
    function reply(status: number, body: object) {
      res.statusCode = status
      if (Buffer.isBuffer(body)) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', 'attachment; filename="branch-report.csv"')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.end(body)
        return
      }
      res.end(JSON.stringify({ ...body, requestId }))
    }
    if (route === 'unknown') return reply(404, { code: 'NOT_FOUND' })
    const method = api?.routes.get(route)
    if (method && api) {
      if (req.method !== method) {
        res.setHeader('Allow', method)
        return reply(405, { code: 'METHOD_NOT_ALLOWED' })
      }
      try {
        return await api.handle(route, req, reply)
      } catch (error) {
        if (error instanceof RequestError) return reply(error.status, { code: error.code })
        return reply(503, { code: 'SERVICE_UNAVAILABLE' })
      }
    }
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
