import { publicCatalogue, publicRoute } from './storefront.ts'
import { readJson, RequestError } from './request.ts'
import { accessRoutes, handleAccess } from './access-routes.ts'
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Pool } from 'pg'
import { matches, parseLogin } from './credentials.ts'

type Reply = (status: number, body: object) => void
type Identity = { company: string; id: string; name: string; role: string; branch: string }
export type AuthOptions = {
  pool: Pool
  store: string
  branch?: string
  verifyGoogle?: (token: string) => Promise<string | null>
}

const digest = (token: string) => createHash('sha256').update(token).digest()
function unauthorized(): never {
  throw new RequestError(401, 'UNAUTHORIZED')
}

const routes = new Map([
  ...accessRoutes,
  ['/api/v1/public/catalogue', 'GET'],
  ['/api/v1/public/products', 'GET'],
  ['/api/v1/public/products/:id', 'GET'],
  ['/api/v1/public/vehicles', 'GET'],
  ['/api/v1/public/vehicles/:id', 'GET'],
  ['/api/v1/public/seasons', 'GET'],
  ['/api/v1/storefront/products', 'GET'],
  ['/api/v1/storefront/products/:id', 'GET'],
  ['/api/v1/auth/login', 'POST'],
  ['/api/v1/auth/google', 'POST'],
  ['/api/v1/auth/logout', 'POST'],
  ['/api/v1/me', 'GET'],
  ['/api/v1/me/branches', 'GET'],
  ['/api/v1/me/branch', 'PUT'],
])

export function authRoutes({ pool, store, branch: publicBranch = 'HQ', verifyGoogle }: AuthOptions) {
  const attempts = new Map<string, { until: number; count: number }>()
  function throttle(address: string) {
    const now = Date.now()
    const bucket = attempts.get(address)
    if (bucket && bucket.until > now) {
      if (++bucket.count > 20) throw new RequestError(429, 'TRY_LATER')
      return
    }
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key)
    if (attempts.size >= 10000) throw new RequestError(429, 'TRY_LATER')
    attempts.set(address, { until: now + 60000, count: 1 })
  }

  async function login(req: IncomingMessage, google: boolean, reply: Reply) {
    throttle(req.socket.remoteAddress ?? 'unknown')
    if (google) {
      if (!verifyGoogle) throw new RequestError(503, 'GOOGLE_DISABLED')
      const { idToken } = await readJson(req, ['idToken'])
      if (typeof idToken !== 'string' || !idToken) throw new RequestError(400, 'INVALID_BODY')
      const subject = await verifyGoogle(idToken).catch(() => null)
      if (!subject) return unauthorized()
      return issue(store, null, null, subject, reply)
    } else {
      const { username, password } = await readJson(req, ['username', 'password'])
      if (typeof username !== 'string' || typeof password !== 'string' || !password || password.length > 256)
        throw new RequestError(400, 'INVALID_BODY')
      const login = parseLogin(username, store)
      const result = await pool.query(
        'SELECT id, password_hash FROM genx.accounts WHERE company=$1 AND username=$2 AND active',
        [login?.company, login?.username])
      const row = result.rows[0]
      if (!await matches(password, row?.password_hash) || !login) return unauthorized()
      // Recheck the exact credential in the insert in case access changed during scrypt.
      return issue(login.company, row.id, row.password_hash, null, reply)
    }
  }

  async function issue(company: string, account: string | null, hash: string | null, subject: string | null, reply: Reply) {
    const token = randomBytes(32).toString('base64url')
    await pool.query('DELETE FROM genx.sessions WHERE expires_at <= now()')
    const result = await pool.query(`
      INSERT INTO genx.sessions (company,account,branch,digest)
      SELECT a.company,a.id,b.id,$3 FROM genx.accounts a
      JOIN genx.companies c ON c.code=a.company
      JOIN genx.memberships m ON m.company=a.company AND m.account=a.id
      JOIN genx.branches b ON b.company=m.company AND b.id=m.branch
      WHERE a.company=$1 AND a.active AND c.active AND b.active AND m.employed
        AND ((a.id=$2 AND a.password_hash=$4) OR (a.role='Customer' AND a.google_sub=$5))
      ORDER BY (b.id='HQ') DESC,b.id LIMIT 1 FOR SHARE OF a,b,c,m
      RETURNING branch, expires_at AS "expiresAt"`, [company, account, digest(token), hash, subject])
    if (!result.rowCount) return unauthorized()
    reply(201, { token, ...result.rows[0] })
  }

  async function handle(path: string, req: IncomingMessage, reply: Reply) {
    if (publicRoute(req.url?.split('?')[0] ?? '')) {
      return reply(200, await publicCatalogue(pool, store, publicBranch, req.url!))
    }
    if (path.endsWith('/login') || path.endsWith('/google'))
      return login(req, path.endsWith('/google'), reply)
    const token = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1]
    if (!token) return unauthorized()
    const key = digest(token)
    if (accessRoutes.has(path)) return handleAccess(pool, key, path, req, reply)
    if (path.endsWith('/logout')) {
      await pool.query('DELETE FROM genx.sessions WHERE digest=$1', [key])
      return reply(200, { signedOut: true })
    }
    const result = await pool.query<Identity>(`
      SELECT a.company, a.id, a.name, a.role, s.branch FROM genx.sessions s
      JOIN genx.accounts a ON a.company=s.company AND a.id=s.account
      JOIN genx.companies c ON c.code=s.company
      JOIN genx.branches b ON b.company=s.company AND b.id=s.branch
      JOIN genx.memberships m ON m.company=s.company AND m.branch=s.branch AND m.account=s.account
      WHERE s.digest=$1 AND s.expires_at>now() AND a.active AND c.active AND b.active AND m.employed`, [key])
    const user = result.rows[0]
    if (!user) return unauthorized()
    if (path.endsWith('/me')) return reply(200, { user })
    if (path.endsWith('/branches')) {
      const { rows } = await pool.query(`
        SELECT b.id, b.name FROM genx.memberships m JOIN genx.branches b
        ON b.company=m.company AND b.id=m.branch
        WHERE m.company=$1 AND m.account=$2 AND b.active AND m.employed ORDER BY b.id`, [user.company, user.id])
      return reply(200, { items: rows, current: user.branch })
    }
    const { branch } = await readJson(req, ['branch'])
    if (typeof branch !== 'string' || !branch.trim()) throw new RequestError(400, 'INVALID_BODY')
    const changed = await pool.query(`
      UPDATE genx.sessions s SET branch=b.id FROM genx.memberships m
      JOIN genx.branches b ON b.company=m.company AND b.id=m.branch
      WHERE s.digest=$1 AND s.expires_at>now() AND s.company=m.company AND s.account=m.account
        AND b.id=$2 AND b.active AND m.employed RETURNING s.branch`, [key, branch])
    if (!changed.rowCount) throw new RequestError(403, 'BRANCH_DENIED')
    reply(200, { branch })
  }
  return { routes, handle }
}
