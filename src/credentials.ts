import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

export function parseLogin(input: string, store: string) {
  const value = input.trim().toLowerCase()
  if (value === 'customer') return { username: value, company: store }
  const split = value.lastIndexOf('.')
  const username = value.slice(0, split)
  const company = value.slice(split + 1).toUpperCase()
  if (split < 1 || !/^[A-Z][A-Z0-9_-]{1,31}$/.test(company) ||
      !/^[a-z][a-z0-9._-]{1,63}$/.test(username) || username.endsWith('.') ||
      username.includes('..') || username === 'customer') return null
  return { username, company }
}

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key))
  })
}

export async function hashPassword(password: string) {
  if (password.length < 12 || password.length > 256 || !password.trim()) throw new Error('Invalid password length')
  const salt = randomBytes(16).toString('hex')
  return salt + ':' + (await derive(password, salt)).toString('hex')
}

export async function matches(password: string, stored?: string) {
  const [salt, hash] = stored?.split(':') ?? []
  const key = await derive(password, salt ?? '0'.repeat(32))
  return !!hash && hash.length === 128 && timingSafeEqual(key, Buffer.from(hash, 'hex'))
}
