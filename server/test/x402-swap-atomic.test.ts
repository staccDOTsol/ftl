import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js'
import {
  SWAP_ATOMIC_COMPOSER_PROGRAM_ID,
  SWAP_ATOMIC_MAX_STEPS,
  SWAP_ATOMIC_PRICE_USDC_MICRO,
  handleSwapAtomic,
  swapAtomicEndpoint,
  validateSwapAtomicRequest,
} from '../src/x402/endpoints/swap-atomic.ts'
import { FEE_BPS, FEE_RECIPIENT, LP_ZAP_DECLARED_PROGRAM_ID } from '../src/solana/compose.ts'
import { DirectRouteError, unsignedV0, unsignedV1, type LocalIntent } from '../src/solana/self-router.ts'
import { transactionVersion } from '../src/solana/router.ts'

const SOL = 'So11111111111111111111111111111111111111112'
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
const LP_ZAP = LP_ZAP_DECLARED_PROGRAM_ID
const WALLET = Keypair.fromSeed(new Uint8Array(32).fill(11)).publicKey
const WALLET_STR = WALLET.toBase58()
const POOL_1 = Keypair.fromSeed(new Uint8Array(32).fill(21)).publicKey.toBase58()
const POOL_2 = Keypair.fromSeed(new Uint8Array(32).fill(22)).publicKey.toBase58()
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()

function buildSampleV0(composed = false): string {
  const ix = composed
    ? new TransactionInstruction({
        programId: new PublicKey(LP_ZAP),
        keys: [{ pubkey: WALLET, isSigner: true, isWritable: true }],
        data: Buffer.from([0, 0, 0, 0]),
      })
    : SystemProgram.transfer({ fromPubkey: WALLET, toPubkey: WALLET, lamports: 0 })
  return unsignedV0(WALLET, BLOCKHASH, [ix], composed ? 1_400_000 : 800_000, {
    allowPrograms: composed ? [new PublicKey(LP_ZAP)] : [],
  })
}

function buildSampleV1(): string {
  const ix = SystemProgram.transfer({ fromPubkey: WALLET, toPubkey: WALLET, lamports: 0 })
  return unsignedV1(WALLET, BLOCKHASH, [ix], 800_000)
}

function sampleQuote(intent: LocalIntent, opts: { composed?: boolean; outAmount?: string; minOut?: string } = {}) {
  const outAmount = opts.outAmount ?? '1845210'
  const otherAmountThreshold = opts.minOut ?? '1826757'
  if (opts.composed) {
    return {
      inputMint: intent.inputMint,
      outputMint: intent.outputMint,
      inAmount: intent.amount,
      outAmount,
      otherAmountThreshold,
      swapMode: 'ExactIn',
      slippageBps: intent.slippageBps,
      transactionVersion: intent.transactionVersion,
      priceImpactPct: null,
      contextSlot: 340_000_000,
      composed: true,
      hops: 2,
      composerFeeBps: Number(FEE_BPS),
      composerProgramId: LP_ZAP,
      composerFeeRecipient: FEE_RECIPIENT.toBase58(),
      routePlan: [
        {
          percent: 100,
          swapInfo: {
            ammKey: POOL_1,
            label: 'Raydium CLMM',
            inputMint: intent.inputMint,
            outputMint: USDT,
            inAmount: intent.amount,
            outAmount: '1848000',
            feeAmount: '1848',
            feeMint: intent.inputMint,
          },
        },
        {
          percent: 100,
          swapInfo: {
            ammKey: POOL_2,
            label: 'Orca Whirlpool',
            inputMint: USDT,
            outputMint: intent.outputMint,
            inAmount: '1847815',
            outAmount,
            feeAmount: '185',
            feeMint: USDT,
          },
        },
      ],
    }
  }
  return {
    inputMint: intent.inputMint,
    outputMint: intent.outputMint,
    inAmount: intent.amount,
    outAmount,
    otherAmountThreshold,
    swapMode: 'ExactIn',
    slippageBps: intent.slippageBps,
    transactionVersion: intent.transactionVersion,
    priceImpactPct: null,
    contextSlot: 340_000_000,
    routePlan: [
      {
        percent: 100,
        swapInfo: {
          ammKey: POOL_1,
          label: 'Meteora DAMM v2',
          inputMint: intent.inputMint,
          outputMint: intent.outputMint,
          inAmount: intent.amount,
          outAmount,
          feeAmount: '1000',
          feeMint: intent.inputMint,
        },
      },
    ],
  }
}

test('endpoint spec complies with x402 v2 & pay v0.30.0 schema constraints', () => {
  assert.equal(swapAtomicEndpoint.id, 'swap-atomic')
  assert.equal(swapAtomicEndpoint.path, '/api/x402/swap/atomic')
  assert.equal(swapAtomicEndpoint.method, 'POST')
  assert.equal(swapAtomicEndpoint.priceUsdcMicro, 200)
  assert.equal(SWAP_ATOMIC_PRICE_USDC_MICRO, 200)
  assert.ok(swapAtomicEndpoint.priceUsdcMicro >= 100)
  assert.ok(
    swapAtomicEndpoint.summary.length >= 24 && swapAtomicEndpoint.summary.length <= 63,
    `summary length ${swapAtomicEndpoint.summary.length} out of 24..63 bounds`,
  )
  assert.match(swapAtomicEndpoint.summary, /^(Quote|Build|Execute|Route|Compute|Fetch|Simulate)\b/)
  assert.ok(swapAtomicEndpoint.description.includes(LP_ZAP))
  assert.ok(swapAtomicEndpoint.tags.length >= 3)
  assert.equal(swapAtomicEndpoint.inputSchema.type, 'object')
  assert.equal(swapAtomicEndpoint.outputSchema.type, 'object')
  assert.deepEqual(swapAtomicEndpoint.inputSchema.required, ['inputMint', 'outputMint', 'amount'])

  // inputExample itself must pass strict validation
  const validated = validateSwapAtomicRequest(swapAtomicEndpoint.inputExample)
  assert.equal(validated.inputMint, SOL)
  assert.equal(validated.outputMint, USDC)
  assert.equal(validated.transactionVersion, '0')
  assert.equal(validated.mode, 'build')
})

test('happy path: quote mode returns 37-DEX direct self-router quote without aggregator API key', async () => {
  let seenIntent: LocalIntent | null = null
  const res = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '10000000', slippageBps: 50 },
    {
      localRouter: {
        quote: async intent => {
          seenIntent = intent
          return { quote: sampleQuote(intent), priced: {} as any }
        },
        swap: async () => {
          throw new Error('swap should not be called in quote mode')
        },
      },
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'quote')
  assert.equal(res.body.router, 'solana-self-router')
  assert.equal(res.body.zeroAggregatorApiKey, true)
  assert.equal(res.body.indexedDexCount, 37)
  assert.equal(res.body.transaction, null)
  assert.deepEqual(seenIntent, {
    inputMint: SOL,
    outputMint: USDC,
    amount: '10000000',
    slippageBps: 50,
    transactionVersion: '0',
  })

  const quote = res.body.quote as Record<string, any>
  assert.equal(quote.outAmount, '1845210')
  assert.equal(quote.hops, 1)
  assert.equal(quote.composed, false)
  const composer = res.body.composer as Record<string, any>
  assert.equal(composer.programId, SWAP_ATOMIC_COMPOSER_PROGRAM_ID)
  assert.equal(composer.feeBps, 1)
  assert.equal(composer.used, false)
})

test('happy path: build mode returns 2-hop atomic lp-zap unsigned V0 transaction', async () => {
  const v0Wire = buildSampleV0(true)
  let swapArgs: { intent: LocalIntent; wallet: string; minimum: string } | null = null

  const res = await handleSwapAtomic(
    {
      inputMint: SOL,
      outputMint: USDC,
      amount: '10000000',
      slippageBps: 100,
      userPublicKey: WALLET_STR,
    },
    {
      localRouter: {
        quote: async () => {
          throw new Error('quote should not be called separately in single-pass build mode')
        },
        swap: async (intent, wallet, minimum) => {
          swapArgs = { intent, wallet, minimum }
          return {
            transactionVersion: intent.transactionVersion,
            swapTransaction: v0Wire,
            lastValidBlockHeight: 315_000_000,
            prioritizationFeeLamports: 0,
            composed: true,
            hops: 2,
            quoteResponse: sampleQuote(intent, { composed: true }),
          }
        },
      },
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'build')
  assert.equal(swapArgs!.wallet, WALLET_STR)
  assert.equal(swapArgs!.minimum, '1')
  assert.equal(swapArgs!.intent.transactionVersion, '0')

  const tx = res.body.transaction as Record<string, any>
  assert.equal(tx.swapTransaction, v0Wire)
  assert.equal(tx.encoding, 'base64')
  assert.equal(tx.transactionVersion, '0')
  assert.equal(transactionVersion(tx.swapTransaction), '0')
  assert.equal(tx.feePayer, WALLET_STR)
  assert.equal(tx.unsigned, true)
  assert.equal(tx.simulated, true)
  assert.equal(tx.lastValidBlockHeight, 315_000_000)

  const composer = res.body.composer as Record<string, any>
  assert.equal(composer.programId, LP_ZAP)
  assert.equal(composer.feeBps, 1)
  assert.equal(composer.enabled, true)
  assert.equal(composer.used, true)

  const quote = res.body.quote as Record<string, any>
  assert.equal(quote.hops, 2)
  assert.equal(quote.composed, true)
  assert.equal(quote.routePlan.length, 2)
})

test('supports minOutAmount floor enforcement, maxHops=1, and transactionVersion=1', async () => {
  const v1Wire = buildSampleV1()
  let seenMin = ''
  const okV1 = await handleSwapAtomic(
    {
      inputMint: SOL,
      outputMint: USDC,
      amount: '10000000',
      userPublicKey: WALLET_STR,
      minOutAmount: '1800000',
      maxHops: 1,
      transactionVersion: '1',
    },
    {
      localRouter: {
        quote: async () => {
          throw new Error('unused')
        },
        swap: async (intent, _wallet, minimum) => {
          seenMin = minimum
          return {
            transactionVersion: '1',
            swapTransaction: v1Wire,
            lastValidBlockHeight: 315_000_111,
            prioritizationFeeLamports: 0,
            quoteResponse: sampleQuote(intent, { minOut: minimum }),
          }
        },
      },
    },
  )

  assert.equal(okV1.status, 200)
  assert.equal(seenMin, '1800000')
  assert.equal((okV1.body.composer as any).enabled, false)
  assert.equal((okV1.body.transaction as any).transactionVersion, '1')
  assert.equal(transactionVersion((okV1.body.transaction as any).swapTransaction), '1')

  // Quote mode returns 409 if quoted output < minOutAmount
  const lowQuote = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '10000000', minOutAmount: '999999999' },
    {
      localRouter: {
        quote: async intent => ({
          quote: sampleQuote(intent, { outAmount: '1000', minOut: '990' }),
          priced: {} as any,
        }),
        swap: async () => {
          throw new Error('unused')
        },
      },
    },
  )
  assert.equal(lowQuote.status, 409)
  assert.equal(lowQuote.body.code, 'SLIPPAGE_FLOOR_NOT_MET')

  // Router returning otherAmountThreshold > outAmount fails closed with 502
  const invalidMin = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '10000000' },
    {
      localRouter: {
        quote: async intent => ({
          quote: sampleQuote(intent, { outAmount: '1000', minOut: '2000' }),
          priced: {} as any,
        }),
        swap: async () => {
          throw new Error('unused')
        },
      },
    },
  )
  assert.equal(invalidMin.status, 502)
  assert.equal(invalidMin.body.ok, false)
})

test('adversarial: rejects invalid pubkeys, identical mints, and malformed body with 400', async () => {
  const badBodies: unknown[] = [
    null,
    [],
    'not-an-object',
    { inputMint: 'bad-pubkey', outputMint: USDC, amount: '1000' },
    { inputMint: SOL, outputMint: '1'.repeat(44), amount: '1000' },
    { inputMint: SOL, outputMint: SOL, amount: '1000' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', userPublicKey: 'not-base58-0OIl' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', payer: 'short' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', mode: 'build' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', mode: 'yolo' },
    { inputMint: SOL, outputMint: USDC, amount: '0' },
    { inputMint: SOL, outputMint: USDC, amount: '-500' },
    { inputMint: SOL, outputMint: USDC, amount: '1.5' },
    { inputMint: SOL, outputMint: USDC, amount: '18446744073709551616' }, // u64::MAX + 1
    { inputMint: SOL, outputMint: USDC, amount: 1000 },
    { inputMint: SOL, outputMint: USDC, amount: '1000', minOutAmount: '0' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', slippageBps: -1 },
    { inputMint: SOL, outputMint: USDC, amount: '1000', slippageBps: 1001 },
    { inputMint: SOL, outputMint: USDC, amount: '1000', slippageBps: 12.5 },
    { inputMint: SOL, outputMint: USDC, amount: '1000', transactionVersion: '2' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', maxHops: 0 },
    { inputMint: SOL, outputMint: USDC, amount: '1000', maxHops: 3 },
    { inputMint: SOL, outputMint: USDC, amount: '1000', maxHops: 9 },
  ]

  for (const bad of badBodies) {
    const res = await handleSwapAtomic(bad as any, {})
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.status}`)
    assert.equal(res.body.ok, false)
    assert.equal(typeof res.body.error, 'string')
    assert.equal(typeof res.body.code, 'string')
  }
})

test('adversarial: rejects self-compose of ETZVHjJs... with 400 across every field and route plan', async () => {
  const selfComposePayloads: Record<string, unknown>[] = [
    { inputMint: LP_ZAP, outputMint: USDC, amount: '1000' },
    { inputMint: SOL, outputMint: LP_ZAP, amount: '1000' },
    { inputMint: SOL, outputMint: USDC, amount: '1000', userPublicKey: LP_ZAP },
    { inputMint: SOL, outputMint: USDC, amount: '1000', payer: LP_ZAP },
    { inputMint: SOL, outputMint: USDC, amount: '1000', composerProgramId: LP_ZAP },
    { inputMint: SOL, outputMint: USDC, amount: '1000', programId: LP_ZAP },
    { inputMint: SOL, outputMint: USDC, amount: '1000', targetProgram: LP_ZAP },
    { inputMint: SOL, outputMint: USDC, amount: '1000', intermediateMints: [LP_ZAP] },
    { inputMint: SOL, outputMint: USDC, amount: '1000', steps: [{ programId: LP_ZAP }] },
    { inputMint: SOL, outputMint: USDC, amount: '1000', steps: [{ accounts: [LP_ZAP] }] },
  ]

  for (const payload of selfComposePayloads) {
    const res = await handleSwapAtomic(payload, {})
    assert.equal(res.status, 400, `expected 400 self-compose rejection for ${JSON.stringify(payload)}`)
    assert.equal(res.body.code, 'SELF_COMPOSE_FORBIDDEN')
  }

  // Also fail closed if router ever emitted lp-zap as an inner step ammKey
  const routerSelfCompose = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '1000' },
    {
      localRouter: {
        quote: async intent => {
          const q = sampleQuote(intent)
          q.routePlan[0].swapInfo.ammKey = LP_ZAP
          return { quote: q, priced: {} as any }
        },
        swap: async () => {
          throw new Error('unused')
        },
      },
    },
  )
  assert.equal(routerSelfCompose.status, 400)
  assert.equal(routerSelfCompose.body.code, 'SELF_COMPOSE_FORBIDDEN')
})

test('adversarial: enforces <= 8 step & array bounds and rejects client override tampering', async () => {
  const nineSteps = Array.from({ length: SWAP_ATOMIC_MAX_STEPS + 1 }, () => ({ programId: POOL_1 }))
  const tooManySteps = await handleSwapAtomic({ inputMint: SOL, outputMint: USDC, amount: '1000', steps: nineSteps }, {})
  assert.equal(tooManySteps.status, 400)
  assert.equal(tooManySteps.body.code, 'STEP_LIMIT_EXCEEDED')

  const nineIntermediates = Array.from({ length: SWAP_ATOMIC_MAX_STEPS + 1 }, () => USDT)
  const tooManyIntermediates = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '1000', intermediateMints: nineIntermediates },
    {},
  )
  assert.equal(tooManyIntermediates.status, 400)
  assert.equal(tooManyIntermediates.body.code, 'ARRAY_LIMIT_EXCEEDED')

  // Client-supplied executable steps or fee/destination overrides are blocked
  for (const override of [
    { feeAccount: WALLET_STR },
    { feeRecipient: WALLET_STR },
    { destinationTokenAccount: WALLET_STR },
    { routePlan: [] },
    { accounts: [] },
    { steps: [{ programId: POOL_1 }] },
  ]) {
    const res = await handleSwapAtomic({ inputMint: SOL, outputMint: USDC, amount: '1000', ...override }, {})
    assert.equal(res.status, 400)
    assert.equal(res.body.ok, false)
  }

  // Router returning > 8 legs fails closed with 502
  const bloatedRoute = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '1000' },
    {
      localRouter: {
        quote: async intent => {
          const q = sampleQuote(intent)
          q.routePlan = Array.from({ length: SWAP_ATOMIC_MAX_STEPS + 1 }, () => q.routePlan[0])
          return { quote: q, priced: {} as any }
        },
        swap: async () => {
          throw new Error('unused')
        },
      },
    },
  )
  assert.equal(bloatedRoute.status, 502)
  assert.equal(bloatedRoute.body.ok, false)
})

test('error handling: never throws uncaught 500 and redacts URLs, IPs, secrets, and stack traces', async () => {
  // Transient DirectRouteError with embedded URL + IP
  const transient = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '1000' },
    {
      localRouter: {
        quote: async () => {
          throw new DirectRouteError(
            503,
            'Upstream RPC failed at https://rpc.internal.example/?api-key=secret-token-999 from 10.24.8.12:8899',
            5,
          )
        },
        swap: async () => {
          throw new Error('unused')
        },
      },
    },
  )
  assert.equal(transient.status, 503)
  assert.equal(transient.body.retryAfter, 5)
  const serialized = JSON.stringify(transient.body)
  assert.equal(serialized.includes('secret-token-999'), false)
  assert.equal(serialized.includes('rpc.internal.example'), false)
  assert.equal(serialized.includes('10.24.8.12'), false)

  // Unexpected runtime crash must return structured JSON, never throw, never leak error/stack
  const unexpected = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '1000' },
    {
      localRouter: {
        quote: async () => {
          throw new Error('FATAL_INTERNAL_SECRET_XYZ at /Users/stacc/private/key.ts:99')
        },
        swap: async () => {
          throw new Error('unused')
        },
      },
    },
  )
  assert.equal(unexpected.status, 503)
  assert.equal(unexpected.body.ok, false)
  assert.equal(unexpected.body.code, 'ROUTER_UNAVAILABLE')
  const unexpectedStr = JSON.stringify(unexpected.body)
  assert.equal(unexpectedStr.includes('FATAL_INTERNAL_SECRET_XYZ'), false)
  assert.equal(unexpectedStr.includes('/Users/stacc'), false)

  // Mismatched tx version from router fails closed with 502
  const versionMismatch = await handleSwapAtomic(
    { inputMint: SOL, outputMint: USDC, amount: '1000', userPublicKey: WALLET_STR, transactionVersion: '0' },
    {
      localRouter: {
        quote: async () => {
          throw new Error('unused')
        },
        swap: async intent => ({
          transactionVersion: '1',
          swapTransaction: buildSampleV1(),
          lastValidBlockHeight: 315_000_000,
          prioritizationFeeLamports: 0,
          quoteResponse: sampleQuote(intent),
        }),
      },
    },
  )
  assert.equal(versionMismatch.status, 502)
  assert.equal(versionMismatch.body.ok, false)
})

test('paywall context compatibility: accepts router and options via ctx.services', async () => {
  const res = await swapAtomicEndpoint.handler(
    { inputMint: SOL, outputMint: USDC, amount: '5000000' },
    {
      requestId: 'req-swap-atomic-1',
      endpointId: 'swap-atomic',
      path: '/api/x402/swap/atomic',
      url: new URL('https://ftl.holosol.xyz/api/x402/swap/atomic'),
      headers: { 'content-type': 'application/json' },
      payment: { authKind: 'x402', settledAt: '2026-12-13T00:00:00Z' },
      services: {
        composerProgramId: LP_ZAP,
        localRouter: {
          quote: async (intent: LocalIntent) => ({ quote: sampleQuote(intent), priced: {} as any }),
          swap: async () => {
            throw new Error('unused')
          },
        },
      },
    },
  )
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal((res.body.composer as any).programId, LP_ZAP)
})
