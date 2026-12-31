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
  return { host, port: Number(port), url: databaseUrl(env.DATABASE_URL) }
}
