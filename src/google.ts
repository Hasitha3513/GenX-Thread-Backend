import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

const keys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), { timeoutDuration: 3000 })

export function googleVerifier(clientId: string, resolver: JWTVerifyGetKey = keys) {
  return async (idToken: string) => {
    const { payload } = await jwtVerify(idToken, resolver, {
      algorithms: ['RS256'],
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: clientId,
      requiredClaims: ['exp', 'iat', 'sub'],
    })
    if (payload.azp !== undefined && payload.azp !== clientId) return null
    return typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub : null
  }
}
