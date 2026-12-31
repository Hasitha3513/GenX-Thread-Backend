import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { Pool } from 'pg'
import { createApp } from '../src/http.ts'
import { hashPassword, parseLogin } from '../src/credentials.ts'

export async function exerciseAuth(pool: Pool) {
  assert.deepEqual(parseLogin('  Staff-Jay.HMTP ', 'HMTP'), { username: 'staff-jay', company: 'HMTP' })
  for (const invalid of ['admin', '..a.HMTP', 'a..a.HMTP', 'a..HMTP', 'customer.HMTP'])
    assert.equal(parseLogin(invalid, 'HMTP'), null)
  const password = 'synthetic-fixture-only'
  const hash = await hashPassword(password)
  assert.notEqual(await hashPassword(password), hash)
  await pool.query(`INSERT INTO genx.companies VALUES ('HMTP','Test Co'),('OTHER','Other Co');
    INSERT INTO genx.branches(company,id,name) VALUES
    ('HMTP','HQ','Home'),('HMTP','B1','Depot'),('HMTP','B2','Restricted'),('OTHER','HQ','Other HQ'),('OTHER','X','External')`)
  await pool.query(`INSERT INTO genx.accounts(company,name,username,password_hash,role,google_sub) VALUES
    ('HMTP','Local','admin',$1,'Manager',NULL),('OTHER','Remote','admin',$2,'HR',NULL),
    ('HMTP','Customer','customer',$1,'Customer','linked-subject')`, [hash, await hashPassword('other-company-password')])
  await pool.query(`INSERT INTO genx.memberships(company,account,branch)
    SELECT a.company,a.id,b.id FROM genx.accounts a JOIN genx.branches b ON b.company=a.company
    WHERE b.id='HQ' OR (b.id='B1' AND a.role='Manager')`)
  const logs: string[] = []
  const server = createApp(async () => {}, line => logs.push(line), {
    pool, store: 'HMTP', verifyGoogle: async token => token === 'valid' ? 'linked-subject' : null,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = 'http://127.0.0.1:' + address.port + '/api/v1/'
    async function call(path: string, status: number, token?: string, body?: object) {
      const response = await fetch(base + path, {
        method: path === 'me/branch' ? 'PUT' : path.startsWith('auth/') ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body),
      })
      const data = await response.json()
      assert.equal(response.status, status, path + ' ' + (data.code ?? ''))
      assert.equal(data.requestId, response.headers.get('X-Request-Id'))
      assert.doesNotMatch(JSON.stringify(data), /password_hash|google_sub|digest/)
      return data
    }
    const login = (username: string, status = 201, secret = password) =>
      call('auth/login', status, undefined, { username, password: secret })
    await call('me', 401)
    await login('admin.unknown', 401)
    await login('admin.OTHER', 401)
    await login('admin.HMTP', 401, 'bad')
    await call('auth/login', 400, undefined, { username: 'admin.HMTP', password, role: 'Manager' })
    const { token } = await login('Admin.hmtp')
    const second = (await login('admin.HMTP')).token
    assert.notEqual(token, second)
    assert.equal((await call('me', 200, token)).user.role, 'Manager')
    const branches = await call('me/branches', 200, token)
    assert.deepEqual(branches.items.map((b: { id: string }) => b.id), ['B1', 'HQ'])
    for (const branch of ['X', 'B2']) await call('me/branch', 403, token, { branch })
    await call('me/branch', 200, token, { branch: 'B1' })
    assert.equal((await call('me', 200, token)).user.branch, 'B1')
    assert.equal((await call('me', 200, second)).user.branch, 'HQ')
    await pool.query("UPDATE genx.branches SET active=false WHERE company='HMTP' AND id='B1'")
    await call('me', 401, token)
    await call('me/branch', 403, second, { branch: 'B1' })
    await call('auth/logout', 200, second)
    await call('me', 401, second)
    const customer = (await login('customer')).token
    assert.equal((await call('me', 200, customer)).user.role, 'Customer')
    await pool.query("UPDATE genx.sessions SET expires_at=now() WHERE company='HMTP'")
    await call('me', 401, customer)
    await call('auth/google', 401, undefined, { idToken: 'bad' })
    const google = await call('auth/google', 201, undefined, { idToken: 'valid' })
    assert.equal((await call('me', 200, google.token)).user.role, 'Customer')
    await pool.query("UPDATE genx.accounts SET active=false WHERE username='customer'")
    await call('me', 401, google.token)
    await login('customer', 401)
    const other = (await login('admin.OTHER', 201, 'other-company-password')).token
    assert.equal((await call('me', 200, other)).user.company, 'OTHER')
    await pool.query("UPDATE genx.companies SET active=false WHERE code='OTHER'")
    await call('me', 401, other)
    assert.ok(logs.every(line => !line.includes(password) && !line.includes(token)))
    for (let i = 0; i < 9; i++) await call('auth/login', 400, undefined, {})
    await call('auth/login', 429, undefined, {})
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}
