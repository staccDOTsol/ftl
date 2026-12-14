import assert from 'node:assert/strict'
import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto'
import { test } from 'node:test'
import type { X402EndpointSpec } from '../src/x402/types.ts'
import { buildPaymentRequiredChallenge, createX402Paywall } from '../src/x402/paywall.ts'
import { CDP_FACILITATOR_URL, buildCdpJwt, loadCdpAuthFromEnv, parseCdpKey } from '../src/x402/cdp.ts'

function spec(price: number): X402EndpointSpec {
  return {
    id: 'lp-migrate',
    path: '/api/x402/lp-zap/migrate',
    method: 'POST',
    priceUsdcMicro: price,
    summary: 'Migrate Solana LP position across 37 DEX venues',
    description: 'Plans a cross-venue LP migration.',
    tags: ['lp-zap', 'solana'],
    inputExample: { owner: '11111111111111111111111111111111' },
    outputExample: { txBase64: 'AQ==' },
    inputSchema: { type: 'object', properties: { owner: { type: 'string' } }, required: ['owner'] },
    outputSchema: { type: 'object', properties: { txBase64: { type: 'string' } } },
    handler: async () => ({ status: 200, body: { txBase64: 'AQ==' } }),
  } as X402EndpointSpec
}

function ed25519Secret(): { secret: string; publicKey: import('node:crypto').KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
  const raw = Buffer.concat([Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url')])
  return { secret: raw.toString('base64'), publicKey }
}

function decodeChallenge(header: string): any {
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
}

test('CDP env loader: off without keys, Ed25519 and ES256 keys parse', () => {
  assert.equal(loadCdpAuthFromEnv({}), null)
  const { secret } = ed25519Secret()
  const ed = loadCdpAuthFromEnv({ CDP_API_KEY_ID: 'kid', CDP_API_KEY_SECRET: secret })
  assert.equal(ed?.alg, 'EdDSA')
  assert.equal(ed?.minPriceUsdcMicro, 1000)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const pem = privateKey.export({ format: 'pem', type: 'sec1' }).toString()
  const es = loadCdpAuthFromEnv({ CDP_API_KEY_ID: 'kid', CDP_API_KEY_SECRET: pem.replace(/\n/g, '\\n'), FTL_CDP_MIN_PRICE_USDC_MICRO: '500' })
  assert.equal(es?.alg, 'ES256')
  assert.equal(es?.minPriceUsdcMicro, 500)
  assert.equal(loadCdpAuthFromEnv({ CDP_API_KEY_ID: 'kid', CDP_API_KEY_SECRET: 'bm90LWEta2V5' }), null)
})

test('CDP JWT carries the request uri and verifies with the key', () => {
  const { secret, publicKey } = ed25519Secret()
  const { key, alg } = parseCdpKey(secret)
  const jwt = buildCdpJwt({ keyId: 'kid-1', key, alg }, 'post', `${CDP_FACILITATOR_URL}/settle`, 1_700_000_000)
  const [h, p, sig] = jwt.split('.')
  const header = JSON.parse(Buffer.from(h, 'base64url').toString())
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString())
  assert.equal(header.alg, 'EdDSA')
  assert.equal(header.kid, 'kid-1')
  assert.match(header.nonce, /^[0-9a-f]{32}$/)
  assert.deepEqual(payload.uris, ['POST api.cdp.coinbase.com/platform/v2/x402/settle'])
  assert.equal(payload.iss, 'cdp')
  assert.equal(payload.exp - payload.nbf, 120)
  assert.ok(cryptoVerify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, 'base64url')))
})

test('CDP Base rail is offered only at or above its min price, ahead of PayAI Base', () => {
  const cdp = { minPriceUsdcMicro: 1000 }
  const cheap = decodeChallenge(buildPaymentRequiredChallenge(spec(800), { cdp }).headerValue)
  assert.ok(!cheap.accepts.some((a: any) => a.extra?.facilitator === CDP_FACILITATOR_URL))
  const pricey = decodeChallenge(buildPaymentRequiredChallenge(spec(1000), { cdp }).headerValue)
  const base = pricey.accepts.filter((a: any) => a.network === 'eip155:8453')
  assert.equal(base.length, 2)
  assert.equal(base[0].extra.facilitator, CDP_FACILITATOR_URL)
  assert.equal(base[0].extra.name, 'USD Coin')
  assert.equal(base[1].extra.facilitatorName, 'PayAI')
  const off = decodeChallenge(buildPaymentRequiredChallenge(spec(1000), {}).headerValue)
  assert.equal(off.accepts.filter((a: any) => a.network === 'eip155:8453').length, 1)
})

test('Base payment pinned to CDP verifies and settles at CDP with bearer JWT and bazaar', async () => {
  const { secret } = ed25519Secret()
  const cdp = loadCdpAuthFromEnv({ CDP_API_KEY_ID: 'kid-2', CDP_API_KEY_SECRET: secret })
  const calls: Array<{ url: string; auth: string; body: any }> = []
  const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ url, auth: headers.authorization ?? '', body: JSON.parse(String(init?.body ?? '{}')) })
    if (url.endsWith('/verify')) return Response.json({ isValid: true, payer: '0x1111111111111111111111111111111111111111' })
    if (url.endsWith('/settle')) return Response.json({ success: true, transaction: '0xcdp_tx' + Math.random().toString(16).slice(2), network: 'eip155:8453', payer: '0x1111111111111111111111111111111111111111' })
    return new Response('nf', { status: 404 })
  }) as typeof fetch
  const paywall = createX402Paywall({ fetch: mockFetch, cdp })
  const s = spec(1000)
  const pay = (extra: Record<string, unknown>) =>
    Buffer.from(
      JSON.stringify({
        x402Version: 2,
        accepted: {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: '1000',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          payTo: '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1',
          maxTimeoutSeconds: 60,
          extra: { name: 'USD Coin', version: '2', ...extra },
        },
        payload: {
          signature: '0x' + (Object.keys(extra).length ? 'cd' : 'ce').repeat(65),
          authorization: { from: '0x1111111111111111111111111111111111111111', to: '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1', value: '1000', nonce: '0x' + String(Object.keys(extra).length).repeat(64) },
        },
      }),
    ).toString('base64')
  const res = await paywall.handleRequest(s, {
    method: 'POST',
    path: s.path,
    headers: { 'content-type': 'application/json', 'payment-signature': pay({ facilitator: CDP_FACILITATOR_URL, facilitatorName: 'Coinbase CDP' }) },
    rawBody: JSON.stringify({ owner: '11111111111111111111111111111111' }),
  })
  assert.equal(res.status, 200, JSON.stringify((res.body as any).error))
  assert.deepEqual(calls.map((c) => c.url), [`${CDP_FACILITATOR_URL}/verify`, `${CDP_FACILITATOR_URL}/settle`])
  for (const c of calls) {
    assert.match(c.auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
    assert.ok(c.body.paymentPayload.extensions?.bazaar)
  }
  assert.equal(res.headers['x-ftl-x402-facilitator'], 'cdp')
  assert.equal(paywall.getEndpointStats('lp-migrate')?.byFacilitator.cdp.settleOk, 1)

  // Unpinned Base payment still goes to PayAI with no auth header.
  calls.length = 0
  const res2 = await paywall.handleRequest(s, {
    method: 'POST',
    path: s.path,
    headers: { 'content-type': 'application/json', 'payment-signature': pay({}) },
    rawBody: JSON.stringify({ owner: '11111111111111111111111111111111' }),
  })
  assert.equal(res2.status, 200, JSON.stringify((res2.body as any).error))
  assert.equal(calls[0].url, 'https://facilitator.payai.network/verify')
  assert.equal(calls[0].auth, '')
})

test('CDP pin is refused when CDP is off or the route is under its min price', async () => {
  const paywall = createX402Paywall({ fetch: (async () => new Response('x', { status: 500 })) as typeof fetch, cdp: null })
  const s = spec(1000)
  const header = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      accepted: {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '1000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1',
        extra: { facilitator: CDP_FACILITATOR_URL },
      },
      payload: { signature: '0x' + 'ef'.repeat(65), authorization: {} },
    }),
  ).toString('base64')
  const res = await paywall.handleRequest(s, {
    method: 'POST',
    path: s.path,
    headers: { 'content-type': 'application/json', 'payment-signature': header },
    rawBody: '{"owner":"11111111111111111111111111111111"}',
  })
  assert.equal(res.status, 402)
  assert.match(JSON.stringify(res.body), /cdp_not_offered/)
})
