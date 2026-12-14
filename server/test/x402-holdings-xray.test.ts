import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  holdingsXrayEndpoint,
  LP_ZAP_PROGRAM_ID,
  sanitizeProviderError,
  validateHoldingsXrayInput,
  type X402HandlerContext,
} from '../src/x402/endpoints/holdings-xray.ts'
import { SOL_MINT, type HoldingsCatalog } from '../src/solana/holdings.ts'

const OWNER = 'DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy'
const BREAD = '53cTDPa69sUXtn4FiuXiKEipJGkUUaNxoisBiuSFkd5i'
const DUST = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
const POOL_1 = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'
const POS_1 = '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP'
const POS_2 = 'GhFJh9xhWQULf6W1WJLNTViiTWEs4wAj3FevZ616wxL2'
const POS_3 = 'HqznL4EpJTbWZmqqetb4sJPftBUN1s6uNdQURBAfAsBr'
const ACC_BREAD = '2iXtA8oeZqUU5pofxK971TCEvFGfems2AcDRaZHKD2pQ'
const ACC_EMPTY = '5eUm8K9YiCqAxtyZgmmN1NGhmD3D2C9Azp2Za7nxwhiN'
const ACC_WSOL = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'
const ACC_DUST = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
const SECRET_RPC = 'https://secret-rpc.example/?api-key=SUPER_SECRET_RPC_KEY_12345'
const SECRET_DAS = 'https://secret-das.example/?api-key=SUPER_SECRET_DAS_KEY_67890'

const tokenRow = (address: string, symbol: string, image?: string, pools = 1, fundedPools = 1, score = 50) => ({
  chain: 'solana' as const,
  address,
  symbol,
  name: symbol,
  image,
  decimals: 6,
  launchedTs: null,
  launchVenue: null,
  graduatedTs: null,
  firstPoolTs: 1,
  pools,
  fundedPools,
  lpWallets: 1,
  events: 1,
  lastTs: 1,
  score,
  flags: [],
})

const poolRow = (address: string, token: string, funded: boolean, venue = 'orca') => ({
  chain: 'solana' as const,
  address,
  venue,
  token,
  quote: SOL_MINT,
  feeBps: 30,
  createdTs: 1,
  creator: null,
  liqEvents: 1,
  funded,
})

const catalog: HoldingsCatalog = {
  token: mint => (mint === BREAD ? tokenRow(BREAD, 'BREAD', 'https://cdn.example/bread.png', 2, 1) : null),
  pools: mint =>
    mint === BREAD
      ? [poolRow(POOL_1, BREAD, true, 'orca'), poolRow(POS_1, BREAD, false, 'raydium-cpmm')]
      : mint === DUST
        ? [poolRow(USDT, DUST, true, 'meteora-dlmm')]
        : [],
  hot: () => [tokenRow(USDC, 'USDC', undefined, 5, 4, 95)],
}

const tokenAccountRow = (
  pubkey: string,
  mint: string,
  amount: string,
  decimals = 6,
  extra: Record<string, unknown> = {},
  program = TOKEN_PROGRAM,
) => ({
  pubkey,
  account: {
    owner: program,
    data: {
      program: program === TOKEN_PROGRAM ? 'spl-token' : 'spl-token-2022',
      parsed: {
        type: 'account',
        info: {
          mint,
          owner: OWNER,
          tokenAmount: { amount, decimals, uiAmountString: amount },
          ...extra,
        },
      },
    },
  },
})

const rpcOk = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })

function buildHappyContext(calls: { url: string; body: any }[] = []): X402HandlerContext {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ url, body })

    if (body?.method === 'getBalance') {
      return rpcOk({ context: { slot: 320_123_456 }, value: 1_500_000_000 })
    }
    if (body?.method === 'getTokenAccountsByOwner') {
      const program = body.params?.[1]?.programId
      if (program === TOKEN_PROGRAM) {
        return rpcOk({
          context: { slot: 320_123_456 },
          value: [
            tokenAccountRow(ACC_BREAD, BREAD, '2500000', 6),
            tokenAccountRow(ACC_EMPTY, USDC, '0', 6),
            tokenAccountRow(ACC_WSOL, SOL_MINT, '300000000', 9, { isNative: true }),
          ],
        })
      }
      if (program === TOKEN_2022) {
        return rpcOk({
          context: { slot: 320_123_456 },
          value: [tokenAccountRow(ACC_DUST, DUST, '42000000', 6, {}, TOKEN_2022)],
        })
      }
    }
    if (body?.method === 'getAssetBatch') {
      return rpcOk([
        {
          id: DUST,
          content: {
            metadata: { name: 'Dust Protocol', symbol: 'DUST' },
            links: { image: 'ipfs://QmYwAPJzv5CZsnAzt8auVZRn2X4f4m4a7k5jK3d1111111' },
          },
          token_info: { decimals: 6, token_program: TOKEN_2022 },
        },
      ])
    }
    return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `unknown method at ${SECRET_RPC}` } })
  }

  return {
    rpcUrl: SECRET_RPC,
    dasUrl: SECRET_DAS,
    composerProgramId: LP_ZAP_PROGRAM_ID,
    fetch: mockFetch,
    dasFetch: mockFetch,
    catalog,
    now: () => 1_765_606_000_000,
    router: {
      positions: async () => ({
        positions: [
          {
            venue: 'orca',
            pool: POOL_1,
            position: POS_1,
            mintA: SOL_MINT,
            mintB: BREAD,
            liquidity: '5000',
          },
          {
            venue: 'meteora-dlmm',
            pool: USDC,
            position: POS_2,
            mintA: DUST,
            mintB: SOL_MINT,
            liquidity: null,
            removalMode: 'percentage',
          },
          {
            venue: 'raydium-clmm',
            pool: POOL_1,
            position: POS_3,
            mintA: BREAD,
            mintB: SOL_MINT,
            liquidity: '0',
          },
        ],
        errors: [
          {
            venue: 'pumpswap',
            error: `upstream error at https://router.internal/v1?api-key=leak999 10.0.0.5:8080`,
          },
        ],
      }),
      liquidityQuote: async (intent: any) => ({
        amounts: [
          { mint: SOL_MINT, direction: 'credit', expectedRaw: '400000000', minRaw: '396000000', decimals: 9 },
          {
            mint: intent.pool === POOL_1 ? BREAD : DUST,
            direction: 'credit',
            expectedRaw: '1000000',
            minRaw: '990000',
            decimals: 6,
          },
        ],
      }),
      quote: async (params: URLSearchParams) => ({
        inputMint: params.get('inputMint'),
        outputMint: params.get('outputMint'),
        inAmount: params.get('amount'),
        outAmount: '250000000',
        otherAmountThreshold: '247500000',
      }),
    },
  }
}

test('endpoint descriptor meets x402 v2 & pay v0.30.0 compliance requirements', () => {
  assert.equal(holdingsXrayEndpoint.id, 'holdings-xray')
  assert.equal(holdingsXrayEndpoint.path, '/api/x402/holdings/xray')
  assert.equal(holdingsXrayEndpoint.method, 'POST')
  assert.equal(holdingsXrayEndpoint.priceUsdcMicro, 300)
  assert.ok(holdingsXrayEndpoint.priceUsdcMicro >= 100)

  const summary = holdingsXrayEndpoint.summary
  assert.ok(summary.length >= 24 && summary.length <= 63, `summary length ${summary.length} out of 24..63`)
  assert.match(summary, /^[A-Z][a-z]+\s/, 'summary must start with a capitalized leading action verb')
  assert.ok(!summary.includes('—') && !summary.includes('–') && !summary.includes('--'))

  assert.equal(holdingsXrayEndpoint.inputSchema.type, 'object')
  assert.equal(holdingsXrayEndpoint.inputSchema.additionalProperties, false)
  assert.deepEqual(holdingsXrayEndpoint.inputSchema.required, ['owner'])
  assert.equal(holdingsXrayEndpoint.outputSchema.type, 'object')
  assert.ok(Array.isArray(holdingsXrayEndpoint.outputSchema.required))

  const validatedExample = validateHoldingsXrayInput(holdingsXrayEndpoint.inputExample)
  assert.equal(validatedExample.owner, holdingsXrayEndpoint.inputExample.owner)

  // Verify PAYMENT-REQUIRED bazaar header budget stays well under 12,288 bytes.
  const bazaarEnvelope = {
    x402Version: 2,
    resource: { url: `https://ftl.holosol.xyz${holdingsXrayEndpoint.path}`, description: holdingsXrayEndpoint.description, mimeType: 'application/json' },
    extensions: {
      bazaar: {
        info: {
          input: { type: 'http', method: 'POST', bodyType: 'json', body: holdingsXrayEndpoint.inputExample },
          output: { type: 'json', example: holdingsXrayEndpoint.outputExample },
        },
        schema: {
          input: holdingsXrayEndpoint.inputSchema,
          output: holdingsXrayEndpoint.outputSchema,
        },
      },
    },
  }
  const b64Bytes = Buffer.byteLength(Buffer.from(JSON.stringify(bazaarEnvelope)).toString('base64'))
  assert.ok(b64Bytes < 10_000, `bazaar envelope base64 size ${b64Bytes} exceeds budget`)
})

test('works cleanly when dependencies are injected via paywall ctx.services', async () => {
  const happy = buildHappyContext()
  const paywallCtx: X402HandlerContext = {
    requestId: 'req-123',
    endpointId: 'holdings-xray',
    path: '/api/x402/holdings/xray',
    url: new URL('https://ftl.holosol.xyz/api/x402/holdings/xray'),
    headers: {},
    payment: { authKind: 'x402', settledAt: '2026-12-13T00:00:00Z' },
    services: {
      rpcUrl: happy.rpcUrl,
      dasUrl: happy.dasUrl,
      composerProgramId: happy.composerProgramId,
      fetch: happy.fetch,
      dasFetch: happy.dasFetch,
      catalog: happy.catalog,
      router: happy.router,
      now: happy.now,
    },
  }
  const res = await holdingsXrayEndpoint.handler({ owner: OWNER }, paywallCtx)
  assert.equal(res.status, 200)
  assert.equal((res.body as any).positions.activeCount, 2)
  assert.equal((res.body as any).unwindPreview.estimatedTotalReceiveSol, '1.3')
})

test('happy path returns holdings, 37-DEX active LP positions, DAS metadata, and live unwind preview', async () => {
  const calls: { url: string; body: any }[] = []
  const ctx = buildHappyContext(calls)
  const res = await holdingsXrayEndpoint.handler({ owner: OWNER }, ctx)

  assert.equal(res.status, 200)
  const data = res.body as any

  assert.equal(data.owner, OWNER)
  assert.deepEqual(data.sol, {
    lamports: '1500000000',
    ui: '1.5',
    wrappedLamports: '300000000',
    wrappedUi: '0.3',
    totalLamports: '1800000000',
    totalUi: '1.8',
  })

  // Zero-balance ACC_EMPTY dropped; Token + Token-2022 + WSOL retained.
  assert.equal(data.tokens.length, 3)
  const bread = data.tokens.find((t: any) => t.mint === BREAD)
  const dust = data.tokens.find((t: any) => t.mint === DUST)
  const wsol = data.tokens.find((t: any) => t.wrappedSol)
  assert.equal(bread.uiAmount, '2.5')
  assert.equal(bread.metadata.source, 'ftl')
  assert.equal(bread.metadata.symbol, 'BREAD')
  assert.equal(bread.poolsCount, 2)
  assert.equal(bread.fundedPoolsCount, 1)

  // DUST enriched via DAS getAssetBatch with ipfs:// rewritten to filebase gateway.
  assert.equal(dust.program, 'token-2022')
  assert.equal(dust.metadata.source, 'das')
  assert.equal(dust.metadata.symbol, 'DUST')
  assert.equal(dust.metadata.name, 'Dust Protocol')
  assert.match(dust.metadata.image, /^https:\/\/ipfs\.filebase\.io\/ipfs\//)
  assert.equal(wsol.amount, '300000000')

  // Active LP positions (zero-liquidity Raydium CLMM filtered out; venue error sanitized).
  assert.equal(data.positions.activeCount, 2)
  assert.equal(data.positions.totalScannedCount, 3)
  assert.equal(data.positions.emptyFilteredCount, 1)
  assert.equal(data.positions.status, 'partial')
  assert.equal(data.positions.positions.length, 2)
  assert.equal(data.positions.positions[0].venueLabel, 'Orca')
  assert.equal(data.positions.positions[0].poolKind, 'concentrated')
  assert.equal(data.positions.positions[0].indexedDex, true)
  assert.equal(data.positions.positions[1].tokenA.symbol, 'DUST')
  assert.equal(data.positions.errors.length, 1)
  assert.ok(!data.positions.errors[0].error.includes('router.internal'))
  assert.ok(!data.positions.errors[0].error.includes('leak999'))
  assert.ok(!data.positions.errors[0].error.includes('10.0.0.5'))

  // 37-DEX registry coverage reported accurately.
  assert.equal(data.dexCoverage.indexedDexCount, 37)
  assert.equal(data.dexCoverage.composerProgramId, LP_ZAP_PROGRAM_ID)
  assert.equal(data.dexCoverage.composerFeeBps, 1)
  assert.deepEqual(data.dexCoverage.activePositionVenues, ['orca', 'meteora-dlmm'])

  // Live unwind preview for both active positions: (400M + 250M) * 2 = 1.3 SOL.
  assert.equal(data.unwindPreview.enabled, true)
  assert.equal(data.unwindPreview.previewedCount, 2)
  assert.equal(data.unwindPreview.truncated, false)
  assert.equal(data.unwindPreview.estimatedTotalReceiveLamports, '1300000000')
  assert.equal(data.unwindPreview.estimatedTotalReceiveSol, '1.3')
  assert.equal(data.unwindPreview.positions[0].quoteStatus, 'live')
  assert.equal(data.unwindPreview.positions[0].mode, 'composed')
  assert.equal(data.unwindPreview.positions[0].steps.length, 2)
  assert.equal(data.unwindPreview.positions[0].recommendedEndpoint, '/api/x402/lp-zap/out')
  assert.equal(data.unwindPreview.wrappedSol.lamports, '300000000')
  assert.equal(data.unwindPreview.wrappedSol.ui, '0.3')

  // Ranked actions present (exit, sell, add, unwrap, buy).
  assert.ok(data.actions.some((a: any) => a.kind === 'exit'))
  assert.ok(data.actions.some((a: any) => a.kind === 'unwrap'))

  // Metadata + no secrets anywhere in serialized response.
  assert.equal(data.meta.slot, 320_123_456)
  assert.equal(data.meta.priceUsdcMicro, 300)
  const serialized = JSON.stringify(data)
  assert.ok(!serialized.includes('SUPER_SECRET_RPC_KEY'))
  assert.ok(!serialized.includes('SUPER_SECRET_DAS_KEY'))
  assert.ok(!serialized.includes('secret-rpc.example'))
  assert.ok(!serialized.includes('secret-das.example'))
})

test('supports mint/venue filtering, maxUnwindSteps truncation, and optional DAS/unwind disable', async () => {
  const calls: { url: string; body: any }[] = []
  const ctx = buildHappyContext(calls)

  const filtered = await holdingsXrayEndpoint.handler(
    {
      owner: OWNER,
      venues: ['orca'],
      mints: [BREAD],
      includeDas: false,
      maxUnwindSteps: 1,
    },
    ctx,
  )
  assert.equal(filtered.status, 200)
  const fb = filtered.body as any
  assert.equal(fb.tokens.length, 1)
  assert.equal(fb.tokens[0].mint, BREAD)
  assert.equal(fb.positions.positions.length, 1)
  assert.equal(fb.positions.positions[0].venue, 'orca')
  assert.equal(fb.das.status, 'skipped')
  assert.equal(calls.filter(c => c.body?.method === 'getAssetBatch').length, 0)

  // Truncation check when 2 active positions exist and maxUnwindSteps=1.
  const trunc = await holdingsXrayEndpoint.handler(
    {
      owner: OWNER,
      maxUnwindSteps: 1,
      quoteUnwind: false,
    },
    ctx,
  )
  assert.equal(trunc.status, 200)
  const tb = trunc.body as any
  assert.equal(tb.unwindPreview.totalActivePositions, 2)
  assert.equal(tb.unwindPreview.previewedCount, 1)
  assert.equal(tb.unwindPreview.truncated, true)
  assert.equal(tb.unwindPreview.positions[0].quoteStatus, 'estimated')

  // Unwind preview disabled check.
  const noUnwind = await holdingsXrayEndpoint.handler(
    {
      owner: OWNER,
      includeUnwindPreview: false,
    },
    ctx,
  )
  assert.equal(noUnwind.status, 200)
  assert.equal((noUnwind.body as any).unwindPreview.enabled, false)
  assert.equal((noUnwind.body as any).unwindPreview.positions.length, 0)
})

test('DAS falls back cleanly from getAssetBatch to single getAsset', async () => {
  const calls: string[] = []
  const ctx = buildHappyContext()
  const baseFetch = ctx.fetch!
  ctx.dasFetch = async (input, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push(body?.method ?? 'unknown')
    if (body?.method === 'getAssetBatch') {
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } })
    }
    if (body?.method === 'getAsset') {
      return rpcOk({
        id: body.params.id,
        content: { metadata: { name: 'Fallback Dust', symbol: 'FDUST' } },
        token_info: { decimals: 6, token_program: TOKEN_2022 },
      })
    }
    return baseFetch(input, init)
  }

  const res = await holdingsXrayEndpoint.handler({ owner: OWNER }, ctx)
  assert.equal(res.status, 200)
  assert.ok(calls.includes('getAssetBatch'))
  assert.ok(calls.includes('getAsset'))
  const dust = (res.body as any).tokens.find((t: any) => t.mint === DUST)
  assert.equal(dust.metadata.symbol, 'FDUST')
  assert.equal(dust.metadata.source, 'das')
})

test('adversarial inputs: rejects invalid pubkeys, self-compose, oversized arrays, prototype keys, and bad types', async () => {
  const calls: { url: string; body: any }[] = []
  const ctx = buildHappyContext(calls)

  // Non-object bodies
  for (const badBody of [null, undefined, [], 'owner', 123, true] as any[]) {
    const r = await holdingsXrayEndpoint.handler(badBody, ctx)
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'INVALID_BODY')
  }

  // Prototype pollution keys via JSON.parse
  const protoBody = JSON.parse(`{"owner":"${OWNER}","__proto__":{"polluted":true}}`)
  const protoRes = await holdingsXrayEndpoint.handler(protoBody, ctx)
  assert.equal(protoRes.status, 400)
  assert.equal(protoRes.body.code, 'FORBIDDEN_KEY')

  const ctorRes = await holdingsXrayEndpoint.handler({ owner: OWNER, constructor: {} } as any, ctx)
  assert.equal(ctorRes.status, 400)
  assert.equal(ctorRes.body.code, 'FORBIDDEN_KEY')

  // Invalid owner pubkeys (including evil toString object)
  const evilObj = { toString() { throw new Error('boom') } }
  for (const badOwner of ['', 'abc', '1'.repeat(44), 'not-base58-!', 999, evilObj]) {
    const r = await holdingsXrayEndpoint.handler({ owner: badOwner as any }, ctx)
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'INVALID_OWNER')
  }

  // Self-compose of lp-zap program ID rejected everywhere with 400
  const selfCases: Record<string, unknown>[] = [
    { owner: LP_ZAP_PROGRAM_ID },
    { owner: OWNER, mints: [LP_ZAP_PROGRAM_ID] },
    { owner: OWNER, programId: LP_ZAP_PROGRAM_ID },
    { owner: OWNER, instructions: [{ programId: LP_ZAP_PROGRAM_ID }] },
    { owner: OWNER, steps: [{ programId: LP_ZAP_PROGRAM_ID }] },
  ]
  for (const payload of selfCases) {
    const r = await holdingsXrayEndpoint.handler(payload, ctx)
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'SELF_COMPOSE_DISALLOWED')
    assert.match(String(r.body.error), /Self-composition of lp-zap/)
  }

  // Bounded array / step limits (> 8 rejected)
  const tooManyMints = await holdingsXrayEndpoint.handler(
    { owner: OWNER, mints: Array.from({ length: 9 }, () => BREAD) },
    ctx,
  )
  assert.equal(tooManyMints.status, 400)
  assert.equal(tooManyMints.body.code, 'STEP_LIMIT_EXCEEDED')

  const tooManyVenues = await holdingsXrayEndpoint.handler(
    { owner: OWNER, venues: Array.from({ length: 9 }, () => 'orca') },
    ctx,
  )
  assert.equal(tooManyVenues.status, 400)
  assert.equal(tooManyVenues.body.code, 'STEP_LIMIT_EXCEEDED')

  const tooManySteps = await holdingsXrayEndpoint.handler(
    { owner: OWNER, steps: Array.from({ length: 9 }, (_, i) => ({ idx: i })) },
    ctx,
  )
  assert.equal(tooManySteps.status, 400)
  assert.equal(tooManySteps.body.code, 'STEP_LIMIT_EXCEEDED')

  const tooManyUnwind = await holdingsXrayEndpoint.handler({ owner: OWNER, maxUnwindSteps: 9 }, ctx)
  assert.equal(tooManyUnwind.status, 400)

  const zeroUnwind = await holdingsXrayEndpoint.handler({ owner: OWNER, maxUnwindSteps: 0 }, ctx)
  assert.equal(zeroUnwind.status, 400)

  // Invalid venue, slippage, flags, and unknown fields
  assert.equal((await holdingsXrayEndpoint.handler({ owner: OWNER, venues: ['evil-dex'] }, ctx)).status, 400)
  assert.equal((await holdingsXrayEndpoint.handler({ owner: OWNER, slippageBps: 9999 }, ctx)).status, 400)
  assert.equal((await holdingsXrayEndpoint.handler({ owner: OWNER, includeDas: 'yes' as any }, ctx)).status, 400)
  assert.equal((await holdingsXrayEndpoint.handler({ owner: OWNER, unknownExtra: 1 }, ctx)).status, 400)

  // Zero upstream calls should have been made across every rejected request.
  assert.equal(calls.length, 0)
})

test('upstream failures and partial errors degrade safely without uncaught 500 or secret leaks', async () => {
  // Unconfigured RPC -> clean 503
  const unconfigured = await holdingsXrayEndpoint.handler({ owner: OWNER }, { rpcUrl: undefined })
  assert.equal(unconfigured.status, 503)
  assert.equal(unconfigured.body.code, 'RPC_UNCONFIGURED')

  // RPC throws network error containing secret URL + bearer token + IP -> clean 503, zero leaks
  const failingFetch: typeof fetch = async () => {
    throw new Error(`connect ECONNREFUSED 10.20.30.40:8899 at ${SECRET_RPC} Bearer topsecret_token_xyz`)
  }
  const netErr = await holdingsXrayEndpoint.handler(
    { owner: OWNER },
    { rpcUrl: SECRET_RPC, dasUrl: SECRET_DAS, fetch: failingFetch },
  )
  assert.equal(netErr.status, 503)
  assert.equal(netErr.body.code, 'UPSTREAM_UNAVAILABLE')
  const netText = JSON.stringify(netErr.body)
  assert.ok(!netText.includes('SUPER_SECRET'))
  assert.ok(!netText.includes('10.20.30.40'))
  assert.ok(!netText.includes('topsecret_token_xyz'))
  assert.ok(!netText.includes('Error:'))

  // RPC 429 -> clean 429
  const rateLimited = await holdingsXrayEndpoint.handler(
    { owner: OWNER },
    { rpcUrl: SECRET_RPC, fetch: async () => new Response('too many requests', { status: 429 }) },
  )
  assert.equal(rateLimited.status, 429)
  assert.equal(rateLimited.body.code, 'UPSTREAM_RATE_LIMITED')

  // Partial failure: positions throws with secrets + unwind quote throws with secrets + DAS fails
  const ctx = buildHappyContext()
  ctx.dasFetch = async () => new Response('das down', { status: 503 })
  ctx.router = {
    positions: async () => {
      throw new Error(`positions failed at https://internal.router/pos?api-key=MY_SECRET_123 Bearer abcdef12345`)
    },
  }
  const partial = await holdingsXrayEndpoint.handler({ owner: OWNER }, ctx)
  assert.equal(partial.status, 200)
  const pb = partial.body as any
  assert.equal(pb.positions.status, 'unavailable')
  assert.equal(pb.das.status, 'unavailable')
  const partialText = JSON.stringify(pb)
  assert.ok(!partialText.includes('internal.router'))
  assert.ok(!partialText.includes('MY_SECRET_123'))
  assert.ok(!partialText.includes('abcdef12345'))

  // Direct sanitizer unit check
  const cleaned = sanitizeProviderError(
    'Error calling https://rpc.secret.io/v1?api-key=xyz from 192.168.1.5:8899 Bearer tok123',
    'fallback',
  )
  assert.ok(!cleaned.includes('rpc.secret.io'))
  assert.ok(!cleaned.includes('192.168.1.5'))
  assert.ok(!cleaned.includes('tok123'))
})
