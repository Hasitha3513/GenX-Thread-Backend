import type { IncomingMessage } from 'node:http'
export class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

type Input = Record<string, unknown>
export async function readJson(req: IncomingMessage, allowed: string[]): Promise<Input> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new RequestError(415, 'JSON_REQUIRED')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) throw new RequestError(413, 'BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString())
    if (input && typeof input === 'object' && !Array.isArray(input) &&
        Object.keys(input).every(key => allowed.includes(key))) return input
  } catch {
    // Keep parser details and credentials out of responses.
  }
  throw new RequestError(400, 'INVALID_BODY')
}
