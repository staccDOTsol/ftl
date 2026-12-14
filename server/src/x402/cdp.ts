// Coinbase CDP x402 facilitator (Base USDC only).
// CDP lists a resource in its Bazaar (agentic.market, AgentKit, awal) only after a
// settle through its own facilitator, and charges $0.001/settle after 1,000 free a
// month, so FTL offers it only on routes priced at or above CDP_DEFAULT_MIN_PRICE.
// Credentials come from the box env (CDP_API_KEY_ID + CDP_API_KEY_SECRET), never git.
import { createPrivateKey, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto'
import type { FacilitatorConfig } from './types.ts'

export const CDP_FACILITATOR_URL = 'https://api.cdp.coinbase.com/platform/v2/x402' as const
export const CDP_FACILITATOR: FacilitatorConfig = Object.freeze({
  id: 'cdp',
  name: 'Coinbase CDP',
  url: CDP_FACILITATOR_URL,
  feePayer: '',
})
export const CDP_DEFAULT_MIN_PRICE_USDC_MICRO = 1000

export interface CdpFacilitatorAuth {
  readonly keyId: string
  readonly key: KeyObject
  readonly alg: 'EdDSA' | 'ES256'
  readonly minPriceUsdcMicro: number
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

export function parseCdpKey(secretRaw: string): { key: KeyObject; alg: 'EdDSA' | 'ES256' } {
  const secret = secretRaw.trim().replace(/\\n/g, '\n')
  if (secret.includes('BEGIN')) {
    return { key: createPrivateKey({ key: secret, format: 'pem' }), alg: 'ES256' }
  }
  const raw = Buffer.from(secret, 'base64')
  if (raw.length !== 64) throw new Error('cdp_secret_not_ed25519_64_bytes')
  const key = createPrivateKey({
    key: { kty: 'OKP', crv: 'Ed25519', d: b64url(raw.subarray(0, 32)), x: b64url(raw.subarray(32)) },
    format: 'jwk',
  })
  return { key, alg: 'EdDSA' }
}

/** Returns null (CDP rail off) when either env var is missing or the key does not parse. */
export function loadCdpAuthFromEnv(env: NodeJS.ProcessEnv = process.env): CdpFacilitatorAuth | null {
  const keyId = (env.CDP_API_KEY_ID ?? '').trim()
  const secret = (env.CDP_API_KEY_SECRET ?? '').trim()
  if (!keyId || !secret) return null
  const minRaw = Number.parseInt(env.FTL_CDP_MIN_PRICE_USDC_MICRO ?? '', 10)
  const minPriceUsdcMicro = Number.isFinite(minRaw) && minRaw > 0 ? minRaw : CDP_DEFAULT_MIN_PRICE_USDC_MICRO
  try {
    const { key, alg } = parseCdpKey(secret)
    return { keyId, key, alg, minPriceUsdcMicro }
  } catch (err) {
    console.warn(`[x402] CDP facilitator disabled: ${(err as Error).message}`)
    return null
  }
}

/** CDP API bearer JWT for one request (uris claim = "METHOD host/path", 120 s life). */
export function buildCdpJwt(
  auth: Pick<CdpFacilitatorAuth, 'keyId' | 'key' | 'alg'>,
  method: string,
  url: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const u = new URL(url)
  const header = { alg: auth.alg, kid: auth.keyId, typ: 'JWT', nonce: randomBytes(16).toString('hex') }
  const payload = {
    sub: auth.keyId,
    iss: 'cdp',
    nbf: nowSec,
    iat: nowSec,
    exp: nowSec + 120,
    uris: [`${method.toUpperCase()} ${u.host}${u.pathname}`],
  }
  const signingInput = `${b64url(Buffer.from(JSON.stringify(header)))}.${b64url(Buffer.from(JSON.stringify(payload)))}`
  const sig =
    auth.alg === 'EdDSA'
      ? cryptoSign(null, Buffer.from(signingInput), auth.key)
      : cryptoSign('sha256', Buffer.from(signingInput), { key: auth.key, dsaEncoding: 'ieee-p1363' })
  return `${signingInput}.${b64url(sig)}`
}

export function cdpAuthHeaders(auth: CdpFacilitatorAuth, method: string, url: string): Record<string, string> {
  return { authorization: `Bearer ${buildCdpJwt(auth, method, url)}` }
}

export function cdpOffered(cdp: Pick<CdpFacilitatorAuth, 'minPriceUsdcMicro'> | null | undefined, priceUsdcMicro: number): boolean {
  return !!cdp && priceUsdcMicro >= cdp.minPriceUsdcMicro
}
