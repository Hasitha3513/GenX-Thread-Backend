import { cell } from '../src/reports.ts'
import { workspaceChecks } from './workspace.ts'
import { wallet } from '../src/loyalty.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { loadConfig } from '../src/config.ts'
import { createApp } from '../src/http.ts'

test('rejects invalid configuration without disclosing credentials', () => {
  const env = { DATABASE_URL: 'postgresql://localhost/genx' }
  assert.equal(loadConfig(env).port, 3000)
  for (const patch of [{ PORT: '0' }, { PORT: '65536' }, { PORT: '3e2' }, { NODE_ENV: 'dev' }, { HOST: '' }])
    assert.throws(() => loadConfig({ ...env, ...patch }))
  for (const DATABASE_URL of [undefined, 'postgres://localhost', 'https://user:secret@host/db', 'invalid-secret']) {
    assert.throws(() => loadConfig({ DATABASE_URL }), { message: 'Invalid database URL' })
  }
})

test('health status, error privacy, request correlation and routing', async (t) => {
  const logs: string[] = []
  let calls = 0
  const server = createApp(async () => {
    if (++calls === 1) throw new Error('secret database error')
  }, line => logs.push(line))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  const live = await fetch(base + '/health/live?private=secret', { headers: { Authorization: 'Bearer secret' } })
  assert.equal(live.status, 200)
  assert.equal(calls, 0)
  const ready = await fetch(base + '/health/ready')
  assert.equal(ready.status, 503)
  const body = await ready.json()
  assert.equal(body.code, 'NOT_READY')
  assert.equal(body.requestId, ready.headers.get('x-request-id'))
  assert.notEqual(body.requestId, live.headers.get('x-request-id'))
  assert.equal((await fetch(base + '/health/ready')).status, 200)
  assert.equal((await fetch(base + '/secret')).status, 404)
  assert.equal((await fetch(base + '/health/live', { method: 'POST' })).status, 405)
  assert.equal(calls, 2)
  assert.equal(logs.length, 5)
  assert.equal(JSON.parse(logs[1]!).requestId, body.requestId)
  assert.doesNotMatch(JSON.stringify([logs, body]), /secret/)
})

test('Google sign-in accepts only correctly signed, unexpired ID tokens for this client', async () => {
  const { generateKeyPair, SignJWT } = await import('jose')
  const { googleVerifier } = await import('../src/google.ts')
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const verify = googleVerifier('expected', async () => publicKey)
  const issue = (aud: string, exp: string, issuer = 'https://accounts.google.com') =>
    new SignJWT({ sub: 'customer-id' }).setProtectedHeader({ alg: 'RS256' }).setIssuer(issuer)
      .setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(privateKey)
  assert.equal(await verify(await issue('expected', '5m')), 'customer-id')
  await assert.rejects(verify(await issue('other', '5m')))
  await assert.rejects(verify(await issue('expected', '-1m')))
  await assert.rejects(verify(await issue('expected', '5m', 'https://example.org')))
  await assert.rejects(verify('invalid'))
})

test('cancelled rewards keep grant expiry and a return can leave points owing', () => {
  const plan = {
    active: true,
    minimum: 1,
    unit: 100,
    cap: 20,
    silver: 100,
    gold: 300,
    silverBonus: 25,
    goldBonus: 50,
    freeDelivery: true,
  }
  const day = '2026-05-01'
  const sale = 'order'
  const event = { day, sale: null, expires: null, reminder: null }
  const entries = [
    { ...event, kind: 'Award', points: 100, expires: '2026-06-01' },
    { ...event, kind: 'Award', points: 50, expires: '2026-05-02' },
    { ...event, kind: 'Earned', sale, points: 300 },
    { ...event, kind: 'Redeemed', sale, points: -80 },
  ]
  const active = wallet(entries, plan, '2026-05-02')
  assert.equal(active.balance, 370)
  assert.equal(active.tier, 'Gold')
  assert.equal(active.free, true)
  const later = '2026-05-05'
  const restored = wallet(
    [...entries, { ...event, day: later, kind: 'Restored', points: 80, sale }],
    plan,
    later,
  )
  assert.equal(restored.balance, 400)
  assert.equal(restored.lifetime, 300)
  assert.equal(
    wallet(
      [
        ...entries,
        { ...event, kind: 'Redeemed', points: -280, sale: 'next' },
        { ...event, kind: 'Adjustment', points: -300, sale },
      ],
      plan,
      later,
    ).balance,
    -210,
  )
})

workspaceChecks()

test('CSV quotes multiline cells and protects spreadsheet text while keeping signed amounts numeric', () => {
  assert.equal(cell('tyre "A",\r\nB'), '"tyre ""A"",\r\nB"')
  for (const raw of ['=2+2', '   -sum', '+cmd', '@alias', '\tvalue', '\uFEFF  =test', '\nnow', '＝1']) {
    assert.ok(cell(raw).startsWith(String.fromCharCode(34, 39)))
  }
  assert.equal(cell(-32), '-32')
  assert.equal(cell(null), '""')
})
