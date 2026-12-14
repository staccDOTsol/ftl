import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'
import {
  FTL_PAY_TO_OWNER,
  FTL_PAY_TO_USDC_ATA,
  HOLOSOL_CLAIM_URL,
  INTERNAL_BYPASS_TAG,
  PAYMENT_REQUIRED_HEADER_MAX_BYTES,
  PINNED_FACILITATORS,
  SOLANA_MAINNET_CAIP2,
  SOLANA_USDC_MINT,
  type FacilitatorId,
  type X402EndpointSpec,
} from '../src/x402/types.ts'
import {
  buildPaymentRequiredChallenge,
  createX402Paywall,
  createX402Router,
  parseHolosolSessionValue,
  validateEndpointSpec,
} from '../src/x402/paywall.ts'

function makeSampleSpec(overrides: Partial<X402EndpointSpec> = {}): X402EndpointSpec {
  return {
    id: 'lp-zap-in',
    path: '/api/x402/lp-zap/in',
    method: 'POST',
    priceUsdcMicro: 500,
    summary: 'Plan atomic Solana LP zap-in v0 transaction',
    description: 'Plans and builds an unsigned atomic Solana LP zap-in transaction across 37 DEXs.',
    tags: ['solana', 'defi', 'lp-zap', 'x402'],
    inputExample: {
      payer: '11111111111111111111111111111111',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      solLamports: '100000000',
    },
    outputExample: {
      txBase64: 'AQAAAAAAAAA=',
      feeBps: 1,
      venue: 'meteora-dlmm',
    },
    inputSchema: {
      type: 'object',
      properties: {
        payer: { type: 'string' },
        mint: { type: 'string' },
        solLamports: { type: 'string' },
      },
      required: ['payer', 'mint', 'solLamports'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        txBase64: { type: 'string' },
        feeBps: { type: 'number' },
        venue: { type: 'string' },
      },
      required: ['txBase64'],
    },
    handler: async (body, ctx) => ({
      status: 200,
      body: {
        ok: true,
        echo: body,
        authKind: ctx.payment.authKind,
        tag: ctx.payment.tag ?? null,
        facilitator: ctx.payment.facilitator ?? null,
        payer: ctx.payment.payer ?? null,
      },
    }),
    ...overrides,
  }
}

function makePaymentSignatureHeader(opts: {
  facilitatorId?: FacilitatorId
  amount?: string
  tx?: string
  payTo?: string
  asset?: string
  network?: string
  scheme?: string
  x402Version?: number
  extraOverride?: Record<string, unknown>
  omitFacilitatorUrl?: boolean
} = {}): string {
  const fac = PINNED_FACILITATORS.find((f) => f.id === (opts.facilitatorId ?? 'payai'))!
  const extra: Record<string, unknown> = opts.extraOverride ?? {
    feePayer: fac.feePayer,
    ...(opts.omitFacilitatorUrl ? {} : { facilitator: fac.url }),
  }
  const payload = {
    x402Version: opts.x402Version ?? 2,
    accepted: {
      scheme: opts.scheme ?? 'exact',
      network: opts.network ?? SOLANA_MAINNET_CAIP2,
      amount: opts.amount ?? '500',
      asset: opts.asset ?? SOLANA_USDC_MINT,
      payTo: opts.payTo ?? FTL_PAY_TO_OWNER,
      maxTimeoutSeconds: 60,
      extra,
    },
    payload: {
      transaction: opts.tx ?? `AQAAAA${opts.facilitatorId ?? 'payai'}${Math.random().toString(36).slice(2)}==`,
    },
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

test('empty/unpaid POST returns HTTP 402 with Bazaar v2 PAYMENT-REQUIRED <= 12,288 B and Zero-SDK guidance', async () => {
  const spec = makeSampleSpec()
  const paywall = createX402Paywall({ publicOrigin: 'https://ftl.holosol.xyz' })

  const res = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: {},
    rawBody: '',
  })

  assert.equal(res.status, 402)
  const prHeader = res.headers['PAYMENT-REQUIRED']
  assert.ok(prHeader, 'PAYMENT-REQUIRED header must be present')
  assert.ok(
    Buffer.byteLength(prHeader, 'utf8') <= PAYMENT_REQUIRED_HEADER_MAX_BYTES,
    `header bytes ${Buffer.byteLength(prHeader, 'utf8')} must be <= ${PAYMENT_REQUIRED_HEADER_MAX_BYTES}`,
  )

  const decoded = JSON.parse(Buffer.from(prHeader, 'base64').toString('utf8'))
  assert.equal(decoded.x402Version, 2)
  assert.equal(decoded.resource.url, 'https://ftl.holosol.xyz/api/x402/lp-zap/in')
  assert.equal(decoded.resource.description, spec.summary)
  assert.equal(decoded.resource.mimeType, 'application/json')

  // All 3 pinned 0-SOL-gas Solana USDC rails + 1 Base eip155:8453 USDC rail
  assert.equal(decoded.accepts.length, 4)
  assert.deepEqual(
    decoded.accepts.slice(0, 3).map((a: any) => ({
      name: a.extra.facilitatorName,
      url: a.extra.facilitator,
      feePayer: a.extra.feePayer,
      payTo: a.payTo,
      payToAta: a.extra.payToAta,
      asset: a.asset,
      network: a.network,
      amount: a.amount,
      gasless: a.extra.gasless,
      gasCostSol: a.extra.gasCostSol,
    })),
    PINNED_FACILITATORS.map((f) => ({
      name: f.name,
      url: f.url,
      feePayer: f.feePayer,
      payTo: FTL_PAY_TO_OWNER,
      payToAta: FTL_PAY_TO_USDC_ATA,
      asset: SOLANA_USDC_MINT,
      network: SOLANA_MAINNET_CAIP2,
      amount: '500',
      gasless: true,
      gasCostSol: 0,
    })),
  )
  assert.equal(decoded.accepts[3].network, 'eip155:8453')
  assert.equal(decoded.accepts[3].asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
  assert.equal(decoded.accepts[3].payTo, '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1')
  assert.equal(decoded.accepts[3].extra.name, 'USD Coin')
  assert.equal(decoded.accepts[3].extra.version, '2')

  // Bazaar v2 extension schema compliance
  const bazaar = decoded.extensions.bazaar
  assert.equal(bazaar.info.input.type, 'http')
  assert.equal(bazaar.info.input.method, 'POST')
  assert.equal(bazaar.info.input.bodyType, 'json')
  assert.deepEqual(bazaar.info.input.body, spec.inputExample)
  assert.equal(bazaar.info.output.type, 'json')
  assert.deepEqual(bazaar.info.output.example, spec.outputExample)
  assert.equal(bazaar.schema.$schema, 'https://json-schema.org/draft/2020-12/schema')

  // Header/body parity (zero facilitator/feePayer diffs)
  assert.deepEqual(res.body.accepts, decoded.accepts)
  assert.deepEqual(res.body.resource, decoded.resource)
  assert.deepEqual(res.body.extensions, decoded.extensions)

  // Zero-SDK /x402/claim guidance in error.message
  const err = res.body.error as any
  assert.match(err.message, /Zero-SDK/)
  assert.match(err.message, /\/x402\/claim/)
  assert.match(err.message, new RegExp(FTL_PAY_TO_OWNER))
  assert.match(err.message, new RegExp(FTL_PAY_TO_USDC_ATA))
  assert.equal(err.zeroSdkClaimEndpoint, HOLOSOL_CLAIM_URL)
})

test('oversized endpoint schemas compact automatically so PAYMENT-REQUIRED stays <= 12,288 B', () => {
  const giantProps: Record<string, unknown> = {}
  for (let i = 0; i < 400; i++) {
    giantProps[`field_${i}`] = {
      type: 'string',
      description: 'Very long verbose documentation string repeated many times '.repeat(3),
    }
  }
  const spec = makeSampleSpec({
    outputSchema: { type: 'object', properties: giantProps },
    outputExample: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'x'.repeat(80)])),
  })

  const built = buildPaymentRequiredChallenge(spec)
  assert.ok(built.headerBytes <= PAYMENT_REQUIRED_HEADER_MAX_BYTES)
  const decoded = JSON.parse(Buffer.from(built.headerValue, 'base64').toString('utf8'))
  assert.equal(decoded.x402Version, 2)
  assert.equal(decoded.accepts.length, 4)
  assert.ok(decoded.resource.tags.length <= 5)
  assert.equal(decoded.extensions.bazaar.schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
})

test('verifies and settles Base eip155:8453 EIP-3009 USDC payment via PayAI', async () => {
  const calls: Array<{ url: string; body: any }> = []
  const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url, body })
    if (url.endsWith('/verify')) return Response.json({ isValid: true, payer: '0x1111111111111111111111111111111111111111' })
    if (url.endsWith('/settle')) return Response.json({ success: true, transaction: '0xbase_tx_hash_123', network: 'eip155:8453', payer: '0x1111111111111111111111111111111111111111' })
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  const paywall = createX402Paywall({ fetch: mockFetch })
  const spec = makeSampleSpec()
  const evmPayload = {
    x402Version: 2,
    accepted: {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '500',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1',
      maxTimeoutSeconds: 60,
      extra: { name: 'USD Coin', version: '2' },
    },
    payload: {
      signature: '0x' + 'ab'.repeat(65),
      authorization: { from: '0x1111111111111111111111111111111111111111', to: '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1', value: '500' },
    },
  }
  const res = await paywall.handleRequest(spec, {
    method: 'POST',
    path: spec.path,
    headers: {
      'content-type': 'application/json',
      'payment-signature': Buffer.from(JSON.stringify(evmPayload)).toString('base64'),
    },
    rawBody: JSON.stringify({ mint: 'So11111111111111111111111111111111111111112' }),
  })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].body.accepted.network, 'eip155:8453')
  assert.equal(calls[0].body.accepted.extra.name, 'USD Coin')
  assert.equal(calls[0].body.accepted.extra.version, '2')
  const pr = JSON.parse(Buffer.from(res.headers['PAYMENT-RESPONSE'], 'base64').toString('utf8'))
  assert.equal(pr.network, 'eip155:8453')
  assert.equal(pr.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
})

test('verifies and settles via all 3 pinned facilitators (PayAI, Kobaru, Ultravioleta) with exact x402-rs v2 envelope', async () => {
  const calls: Array<{ url: string; body: any }> = []
  const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url, body })

    if (url.endsWith('/verify')) {
      return Response.json({ isValid: true, payer: 'PayerWallet11111111111111111111111111111111' })
    }
    if (url.endsWith('/settle')) {
      return Response.json({
        success: true,
        transaction: `5Sig_${calls.length}_${url.includes('payai') ? 'payai' : url.includes('kobaru') ? 'kobaru' : 'ultra'}`,
        network: SOLANA_MAINNET_CAIP2,
        payer: 'PayerWallet11111111111111111111111111111111',
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const spec = makeSampleSpec()
  const paywall = createX402Paywall({ fetch: mockFetch })

  for (const fac of PINNED_FACILITATORS) {
    const beforeLen = calls.length
    const header = makePaymentSignatureHeader({
      facilitatorId: fac.id,
      amount: '500',
      tx: `AQAA_${fac.id}_unique_tx_payload`,
      omitFacilitatorUrl: fac.id === 'kobaru', // also test feePayer-only pin resolution
    })

    const res = await paywall.handleRequest(spec, {
      method: 'POST',
      url: spec.path,
      headers: { 'PAYMENT-SIGNATURE': header },
      rawBody: JSON.stringify({ payer: 'abc' }),
    })

    assert.equal(res.status, 200)
    assert.equal(res.headers['x-ftl-x402-auth'], 'x402')
    assert.equal(res.headers['x-ftl-x402-facilitator'], fac.id)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.facilitator, fac.id)

    const pr = JSON.parse(Buffer.from(res.headers['PAYMENT-RESPONSE'], 'base64').toString('utf8'))
    assert.equal(pr.success, true)
    assert.equal(pr.facilitator, fac.id)
    assert.equal(pr.facilitatorUrl, fac.url)
    assert.equal(pr.amount, '500')
    assert.ok(pr.transaction.startsWith('5Sig_'))

    const verifyCall = calls[beforeLen]
    const settleCall = calls[beforeLen + 1]
    assert.equal(verifyCall.url, `${fac.url}/verify`)
    assert.equal(settleCall.url, `${fac.url}/settle`)

    // Verify exact x402-rs v2 + @x402/core v2 envelope fields
    for (const c of [verifyCall, settleCall]) {
      assert.equal(c.body.x402Version, 2)
      assert.equal(c.body.resource.url, 'https://ftl.holosol.xyz/api/x402/lp-zap/in')
      assert.equal(c.body.resource.mimeType, 'application/json')
      assert.equal(c.body.accepted.scheme, 'exact')
      assert.equal(c.body.accepted.network, SOLANA_MAINNET_CAIP2)
      assert.equal(c.body.accepted.asset, SOLANA_USDC_MINT)
      assert.equal(c.body.accepted.payTo, FTL_PAY_TO_OWNER)
      assert.equal(c.body.accepted.amount, '500')
      assert.equal(c.body.accepted.extra.feePayer, fac.feePayer)
      assert.equal(c.body.accepted.extra.payToAta, FTL_PAY_TO_USDC_ATA)
      assert.deepEqual(c.body.paymentRequirements, c.body.accepted)
      assert.equal(c.body.paymentPayload.x402Version, 2)
      assert.deepEqual(c.body.paymentPayload.accepted, c.body.accepted)
      assert.deepEqual(c.body.paymentPayload.resource, c.body.resource)
      // Discovery catalogs index from settle only when bazaar rides on paymentPayload
      const bz = c.body.paymentPayload.extensions?.bazaar
      assert.ok(bz, 'paymentPayload.extensions.bazaar must be forwarded to the facilitator')
      assert.equal(bz.info.input.method, 'POST')
      assert.equal(bz.info.input.bodyType, 'json')
      assert.equal(bz.schema.properties.input.properties.method.enum[0], 'POST')
    }
  }

  // Replaying an already-settled payload must be rejected with 402 without hitting facilitator
  const replayCountBefore = calls.length
  const replayRes = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: {
      'PAYMENT-SIGNATURE': makePaymentSignatureHeader({
        facilitatorId: 'payai',
        tx: 'AQAA_payai_unique_tx_payload',
      }),
    },
    rawBody: '{}',
  })
  assert.equal(replayRes.status, 402)
  assert.equal((replayRes.body.error as any).code, 'payment_replay')
  assert.equal(calls.length, replayCountBefore)
})

test('does not settle when handler returns 400 and withholds output if settlement fails', async () => {
  let settleCalls = 0
  let shouldFailSettle = false
  const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/verify')) {
      return Response.json({ isValid: true, payer: 'Payer11111111111111111111111111111111111111' })
    }
    if (url.endsWith('/settle')) {
      settleCalls += 1
      if (shouldFailSettle) {
        return Response.json({ success: false, errorReason: 'blockhash_expired' }, { status: 400 })
      }
      return Response.json({ success: true, transaction: '5GoodSettleSig' })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const spec = makeSampleSpec({
    handler: async (body) => {
      if (!body.valid) return { status: 400, body: { error: 'bad input' } }
      return { status: 200, body: { secretAlpha: 'paid-data' } }
    },
  })
  const paywall = createX402Paywall({ fetch: mockFetch })

  // Handler returns 400 -> must NOT settle
  const badRes = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'PAYMENT-SIGNATURE': makePaymentSignatureHeader({ facilitatorId: 'payai', tx: 'AQAA_bad_input_tx' }) },
    rawBody: JSON.stringify({ valid: false }),
  })
  assert.equal(badRes.status, 400)
  assert.equal(settleCalls, 0)

  // Settlement fails -> must return 402 and NOT leak handler's paid output
  shouldFailSettle = true
  const failSettleRes = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'PAYMENT-SIGNATURE': makePaymentSignatureHeader({ facilitatorId: 'ultravioleta', tx: 'AQAA_fail_settle_tx' }) },
    rawBody: JSON.stringify({ valid: true }),
  })
  assert.equal(failSettleRes.status, 402)
  assert.equal(settleCalls, 1)
  assert.equal((failSettleRes.body as any).secretAlpha, undefined)
  assert.equal((failSettleRes.body.error as any).code, 'blockhash_expired')
})

test('adversarial x402 inputs: blocks unpinned facilitator SSRF, mismatched feePayer, underpayment, wrong payTo/asset/version', async () => {
  let fetchCalled = 0
  const mockFetch: typeof fetch = (async () => {
    fetchCalled += 1
    return Response.json({ isValid: true })
  }) as typeof fetch

  const spec = makeSampleSpec()
  const paywall = createX402Paywall({ fetch: mockFetch })

  const cases: Array<{ name: string; header: string; expectedCode: string }> = [
    {
      name: 'unpinned facilitator URL (SSRF)',
      header: makePaymentSignatureHeader({
        extraOverride: { facilitator: 'https://evil.attacker.invalid', feePayer: PINNED_FACILITATORS[0].feePayer },
      }),
      expectedCode: 'unpinned_facilitator',
    },
    {
      name: 'facilitator URL / feePayer mismatch',
      header: makePaymentSignatureHeader({
        extraOverride: {
          facilitator: PINNED_FACILITATORS[0].url,
          feePayer: PINNED_FACILITATORS[1].feePayer,
        },
      }),
      expectedCode: 'facilitator_fee_payer_mismatch',
    },
    {
      name: 'underpayment (499 < 500)',
      header: makePaymentSignatureHeader({ amount: '499' }),
      expectedCode: 'insufficient_payment_amount',
    },
    {
      name: 'non-integer amount',
      header: makePaymentSignatureHeader({ amount: '500.5' }),
      expectedCode: 'invalid_payment_amount',
    },
    {
      name: 'wrong payTo destination',
      header: makePaymentSignatureHeader({ payTo: '11111111111111111111111111111111' }),
      expectedCode: 'invalid_pay_to',
    },
    {
      name: 'wrong asset mint',
      header: makePaymentSignatureHeader({ asset: 'So11111111111111111111111111111111111111112' }),
      expectedCode: 'unsupported_asset',
    },
    {
      name: 'v1 payload rejected',
      header: makePaymentSignatureHeader({ x402Version: 1 }),
      expectedCode: 'unsupported_x402_version',
    },
    {
      name: 'oversized PAYMENT-SIGNATURE header',
      header: 'A'.repeat(40_000),
      expectedCode: 'payment_signature_too_large',
    },
  ]

  for (const tc of cases) {
    const res = await paywall.handleRequest(spec, {
      method: 'POST',
      url: spec.path,
      headers: { 'PAYMENT-SIGNATURE': tc.header },
      rawBody: '{}',
    })
    assert.equal(res.status, 402, tc.name)
    assert.equal((res.body.error as any).code, tc.expectedCode, tc.name)
  }

  // Malformed JSON body with payment header returns 400 before verify/settle
  const badJson = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'PAYMENT-SIGNATURE': makePaymentSignatureHeader({ facilitatorId: 'payai' }) },
    rawBody: '{not valid json',
  })
  assert.equal(badJson.status, 400)
  assert.equal((badJson.body.error as any).code, 'invalid_json')
  assert.equal(fetchCalled, 0, 'zero outbound fetches should have occurred for invalid inputs')
})

test('HOLOSOL_FLEET_TOKEN internal bypass works via header or Bearer and tags "stacc"', async () => {
  const secretToken = 'fleet_tok_test_9999999999999999'
  const spec = makeSampleSpec()
  const paywall = createX402Paywall({ fleetToken: secretToken })

  const r1 = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'X-Holosol-Fleet-Token': secretToken },
    rawBody: JSON.stringify({ test: 1 }),
  })
  assert.equal(r1.status, 200)
  assert.equal(r1.headers['x-ftl-x402-auth'], 'fleet-bypass')
  assert.equal(r1.headers['x-ftl-x402-tag'], INTERNAL_BYPASS_TAG)
  assert.equal(r1.body.authKind, 'fleet-bypass')
  assert.equal(r1.body.tag, 'stacc')
  assert.ok(!JSON.stringify(r1).includes(secretToken), 'fleet token must never appear in response')

  const r2 = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { Authorization: `Bearer ${secretToken}` },
    rawBody: '{}',
  })
  assert.equal(r2.status, 200)
  assert.equal(r2.body.tag, 'stacc')

  // Unconfigured fleetToken must NEVER bypass on empty header
  const noFleetPaywall = createX402Paywall({ fleetToken: '' })
  const r3 = await noFleetPaywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'X-Holosol-Fleet-Token': '' },
    rawBody: '{}',
  })
  assert.equal(r3.status, 402)
})

test('Holosol session charges the endpoint price on every call (no free cache window) and blocks SSRF', async () => {
  const fetchedUrls: string[] = []
  const chargeBodies: any[] = []
  const chargeAuth: (string | null)[] = []
  const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    fetchedUrls.push(url)
    if (url === 'https://rpc.holosol.xyz/x402/session/charge') {
      const body = JSON.parse(String(init?.body))
      chargeBodies.push(body)
      chargeAuth.push(new Headers(init?.headers).get('authorization'))
      if (body.sessionToken === 'valid_session_token_12345') {
        return Response.json({ ok: true, creditsCharged: 100, creditsRemaining: 420 - 100 * chargeBodies.length })
      }
      return Response.json({ ok: false, reason: 'insufficient_credits', creditsRemaining: 0 }, { status: 402 })
    }
    return new Response('unexpected', { status: 500 })
  }) as typeof fetch

  const spec = makeSampleSpec()
  let handlerRuns = 0
  spec.handler = async () => {
    handlerRuns += 1
    return { status: 200, body: { ok: true } }
  }
  const paywall = createX402Paywall({ fetch: mockFetch, sessionChargeToken: 'app_charge_secret' })

  // 1. Raw token in X-Holosol-Session: charged the spec price
  const r1 = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'X-Holosol-Session': 'valid_session_token_12345' },
    rawBody: '{}',
  })
  assert.equal(r1.status, 200)
  assert.equal(r1.headers['x-ftl-x402-auth'], 'holosol-session')
  assert.equal(r1.headers['x-ftl-x402-charged-usdc-micro'], '500')
  assert.equal(fetchedUrls.length, 1)
  assert.equal(chargeBodies[0].microUsdc, 500)
  assert.equal(chargeBodies[0].sessionToken, 'valid_session_token_12345')
  assert.equal(chargeAuth[0], 'Bearer app_charge_secret')

  // 2. Full https://holosol.xyz/s/<token> URL is charged again (no cache)
  const r2 = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'X-Holosol-Session': 'https://holosol.xyz/s/valid_session_token_12345' },
    rawBody: '{}',
  })
  assert.equal(r2.status, 200)
  assert.equal(fetchedUrls.length, 2)
  assert.equal(handlerRuns, 2)

  // 3. Unfunded session returns 402 with Zero-SDK /x402/claim guidance, and the handler never runs
  const r3 = await paywall.handleRequest(spec, {
    method: 'POST',
    url: spec.path,
    headers: { 'X-Holosol-Session': 'expired_session_token_999' },
    rawBody: '{}',
  })
  assert.equal(r3.status, 402)
  assert.equal(handlerRuns, 2)
  assert.match((r3.body.error as any).message, /Zero-SDK/)
  assert.match((r3.body.error as any).message, /\/x402\/claim/)

  // 4. SSRF attempts are rejected locally with ZERO outbound fetch
  const beforeSsrf = fetchedUrls.length
  for (const evil of [
    'https://evil.example/s/valid_session_token_12345',
    'http://holosol.xyz/s/valid_session_token_12345',
    'https://holosol.xyz:8443/s/valid_session_token_12345',
    'https://holosol.xyz/s/../../admin',
    'https://holosol.xyz/s/valid_session_token_12345?x=1',
  ]) {
    assert.equal(parseHolosolSessionValue(evil).ok, false, evil)
    const rr = await paywall.handleRequest(spec, {
      method: 'POST',
      url: spec.path,
      headers: { 'X-Holosol-Session': evil },
      rawBody: '{}',
    })
    assert.equal(rr.status, 402, evil)
  }
  assert.equal(fetchedUrls.length, beforeSsrf)
})

test('Holosol session is refused with no outbound call when the app charge token is unset', async () => {
  let fetches = 0
  const mockFetch: typeof fetch = (async () => {
    fetches += 1
    return Response.json({ ok: true })
  }) as typeof fetch
  const prev = process.env.HOLOSOL_APP_CHARGE_TOKEN
  delete process.env.HOLOSOL_APP_CHARGE_TOKEN
  try {
    const spec = makeSampleSpec()
    const paywall = createX402Paywall({ fetch: mockFetch })
    const r = await paywall.handleRequest(spec, {
      method: 'POST',
      url: spec.path,
      headers: { 'X-Holosol-Session': 'valid_session_token_12345' },
      rawBody: '{}',
    })
    assert.equal(r.status, 402)
    assert.equal(fetches, 0)
  } finally {
    if (prev !== undefined) process.env.HOLOSOL_APP_CHARGE_TOKEN = prev
  }
})

test('tracks per-endpoint and per-facilitator funnel stats accurately', async () => {
  const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/verify')) {
      return Response.json({ isValid: true, payer: 'PayerStats11111111111111111111111111111111' })
    }
    if (url.endsWith('/settle')) {
      return Response.json({ success: true, transaction: `5StatsSig_${Math.random().toString(36).slice(2)}` })
    }
    if (url.endsWith('/x402/session/charge')) return Response.json({ ok: true, creditsRemaining: 10 })
    return Response.json({ jsonrpc: '2.0', id: 1, result: 1 })
  }) as typeof fetch

  const specA = makeSampleSpec({ id: 'lp-zap-in', path: '/api/x402/lp-zap/in', priceUsdcMicro: 500 })
  const specB = makeSampleSpec({ id: 'quote-route', path: '/api/x402/quote', priceUsdcMicro: 250 })
  const paywall = createX402Paywall({ fetch: mockFetch, fleetToken: 'fleet_secret_token_xyz', sessionChargeToken: 'app_charge_secret' })

  // Endpoint A: 1 unpaid 402, 1 PayAI paid (500), 1 fleet bypass, 1 session
  await paywall.handleRequest(specA, { method: 'POST', url: specA.path, headers: {}, rawBody: '' })
  await paywall.handleRequest(specA, {
    method: 'POST',
    url: specA.path,
    headers: { 'PAYMENT-SIGNATURE': makePaymentSignatureHeader({ facilitatorId: 'payai', amount: '500', tx: 'tx_stat_a1' }) },
    rawBody: '{}',
  })
  await paywall.handleRequest(specA, {
    method: 'POST',
    url: specA.path,
    headers: { 'X-Holosol-Fleet-Token': 'fleet_secret_token_xyz' },
    rawBody: '{}',
  })
  await paywall.handleRequest(specA, {
    method: 'POST',
    url: specA.path,
    headers: { 'X-Holosol-Session': 'valid_session_stats_12345' },
    rawBody: '{}',
  })

  // Endpoint B: 1 Kobaru paid (250)
  await paywall.handleRequest(specB, {
    method: 'POST',
    url: specB.path,
    headers: { 'PAYMENT-SIGNATURE': makePaymentSignatureHeader({ facilitatorId: 'kobaru', amount: '250', tx: 'tx_stat_b1' }) },
    rawBody: '{}',
  })

  const statsA = paywall.getEndpointStats('lp-zap-in')!
  assert.equal(statsA.requestsTotal, 4)
  assert.equal(statsA.challengesIssued, 1)
  assert.equal(statsA.paymentAttempts, 1)
  assert.equal(statsA.verifySucceeded, 1)
  assert.equal(statsA.settleSucceeded, 1)
  assert.equal(statsA.fleetBypassAccepted, 1)
  assert.equal(statsA.sessionAccepted, 1)
  assert.equal(statsA.deliveredOk, 3)
  assert.equal(statsA.revenueUsdcMicro, 500)
  assert.equal(statsA.revenueUsd, 0.0005)
  assert.equal(statsA.byFacilitator.payai.settleOk, 1)
  assert.equal(statsA.byFacilitator.payai.revenueUsdcMicro, 500)
  assert.equal(statsA.conversionRate, 0.75)
  assert.equal(statsA.paidConversionRate, 0.5)

  const snap = paywall.getStats()
  assert.equal(snap.totals.requestsTotal, 5)
  assert.equal(snap.totals.settleSucceeded, 2)
  assert.equal(snap.totals.revenueUsdcMicro, 750)
  assert.equal(snap.totals.revenueUsd, 0.00075)
  assert.equal(snap.endpoints['quote-route'].byFacilitator.kobaru.settleOk, 1)
})

test('Node HTTP router handles /api/x402/*, /s/<token>/api/x402/*, OPTIONS, 405, 413, and isolates throwing handlers', async () => {
  const specOk = makeSampleSpec()
  const specCrash = makeSampleSpec({
    id: 'crash-probe',
    path: '/api/x402/crash-probe',
    handler: async () => {
      throw new Error('secret_internal_db_password_leak')
    },
  })

  const router = createX402Router([specOk, specCrash], {
    fleetToken: 'fleet_http_token_123456',
    maxBodyBytes: 1024,
    sessionCharger: async (token) => ({ valid: token === 'path_session_token_98765', creditsRemaining: 100 }),
  })

  const server = http.createServer(async (req, res) => {
    const handled = await router.handle(req, res)
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  try {
    // OPTIONS preflight
    const opt = await fetch(`${base}/api/x402/lp-zap/in`, { method: 'OPTIONS' })
    assert.equal(opt.status, 204)

    // GET rejected with 405
    const getRes = await fetch(`${base}/api/x402/lp-zap/in`, { method: 'GET' })
    assert.equal(getRes.status, 405)

    // Empty POST -> 402 + PAYMENT-REQUIRED
    const emptyRes = await fetch(`${base}/api/x402/lp-zap/in`, { method: 'POST' })
    assert.equal(emptyRes.status, 402)
    assert.ok(emptyRes.headers.get('payment-required'))

    // Session-prefixed URL /s/<token>/api/x402/lp-zap/in -> 200
    const pathSessionRes = await fetch(`${base}/s/path_session_token_98765/api/x402/lp-zap/in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ via: 'path-session' }),
    })
    assert.equal(pathSessionRes.status, 200)
    const pathSessionBody = (await pathSessionRes.json()) as any
    assert.equal(pathSessionBody.authKind, 'holosol-session')
    assert.deepEqual(pathSessionBody.echo, { via: 'path-session' })

    // Oversized body -> 413
    const bigRes = await fetch(`${base}/api/x402/lp-zap/in`, {
      method: 'POST',
      headers: { 'X-Holosol-Fleet-Token': 'fleet_http_token_123456' },
      body: 'x'.repeat(2048),
    })
    assert.equal(bigRes.status, 413)

    // Throwing handler returns clean JSON 500 without leaking raw error message/stack
    const crashRes = await fetch(`${base}/api/x402/crash-probe`, {
      method: 'POST',
      headers: { 'X-Holosol-Fleet-Token': 'fleet_http_token_123456' },
      body: '{}',
    })
    assert.equal(crashRes.status, 500)
    const crashText = await crashRes.text()
    assert.ok(!crashText.includes('secret_internal_db_password_leak'))
    assert.ok(!crashText.includes('at '))
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})

test('validateEndpointSpec enforces pay v0.30.0 summary length (24..63), leading verb, and priceUsdcMicro >= 100', () => {
  assert.deepEqual(validateEndpointSpec(makeSampleSpec()), [])

  const badShort = validateEndpointSpec(makeSampleSpec({ summary: 'Too short' }))
  assert.ok(badShort.some((i) => i.field === 'summary'))

  const badLong = validateEndpointSpec(makeSampleSpec({ summary: 'Plan ' + 'x'.repeat(65) }))
  assert.ok(badLong.some((i) => i.field === 'summary'))

  const badPrice = validateEndpointSpec(makeSampleSpec({ priceUsdcMicro: 50 }))
  assert.ok(badPrice.some((i) => i.field === 'priceUsdcMicro'))

  const badPath = validateEndpointSpec(makeSampleSpec({ path: '/api/other' }))
  assert.ok(badPath.some((i) => i.field === 'path'))
})
