export function databaseUrl(value: string | undefined): string {
  try {
    const url = new URL(value ?? '')
    if (
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname && /^\/[\w-]+$/.test(url.pathname) &&
      !url.hash && !url.search
    ) return url.href
  } catch {
    // Avoid including credentials in startup errors.
  }
  throw new Error('Invalid database URL')
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const mode = env.NODE_ENV ?? 'development'
  if (!['development', 'production', 'test'].includes(mode)) throw new Error('Invalid NODE_ENV')
  const port = env.PORT ?? '3000'
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Invalid PORT')
  const host = env.HOST ?? '127.0.0.1'
  if (!host.trim() || /[\s/]/.test(host)) throw new Error('Invalid HOST')
  const store = (env.STORE_COMPANY ?? 'HMTP').trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9_-]{1,31}$/.test(store)) throw new Error('Invalid STORE_COMPANY')
  const branch = env.STORE_BRANCH ?? 'HQ'
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(branch)) throw new Error('Invalid STORE_BRANCH')
  const clientId = env.GOOGLE_CLIENT_ID?.trim()
  if (clientId && !/^[A-Za-z0-9_-]+[.]apps[.]googleusercontent[.]com$/.test(clientId))
    throw new Error('Invalid GOOGLE_CLIENT_ID')
  return { host, port: Number(port), url: databaseUrl(env.DATABASE_URL), store, branch, clientId }
}
