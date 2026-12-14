import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import {
  afterComposerFee,
  composerFee,
  decodeCompose,
  FEE_BPS,
  FEE_RECIPIENT,
  LP_ZAP_DECLARED_PROGRAM_ID,
} from '../src/solana/compose.ts'
import { decodeV1 } from '../src/solana/transaction-v1.ts'
import { SOL_MINT } from '../src/solana/zap.ts'
import { WSOL_MINT } from '../src/solana/zap-compose.ts'
import type { PoolStats } from '../src/solana/pool-stats.ts'
import type { PoolSummary, TokenSummary } from '../../shared/types.ts'
import lpZapInEndpoint, {
  handleLpZapIn,
  LP_ZAP_IN_PATH,
  LP_ZAP_IN_PRICE_USDC_MICRO,
  validateLpZapInRequest,
  type X402HandlerContext,
} from '../src/x402/endpoints/lp-zap-in.ts'

const OWNER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
const POOL_CPMM = '4xp7kN4nVt19caq4kM629vL8vJEqpSFVdZAh27wvYPh8'
const POOL_DLMM = '8j9Um4D4WLinJn4znDwAGv7CNShFZ2bSajvhUSJcsQQB'
const RAYDIUM_CPMM_PROG = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
const METEORA_DLMM_PROG = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'
const BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi'
const SYSTEM = SystemProgram.programId.toBase58()

const u64le = (v: bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(v)
  return b
}

function buildUnsignedV0Wire(instructions: TransactionInstruction[]): string {
  const msg = new TransactionMessage({
    payerKey: new PublicKey(OWNER),
    recentBlockhash: BLOCKHASH,
    instructions,
  }).compileToV0Message()
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64')
}

function makeSwapTxV0(amountIn: bigint, minOut: bigint, programId = RAYDIUM_CPMM_PROG): string {
  const payer = new PublicKey(OWNER)
  const setup = SystemProgram.transfer({ fromPubkey: payer, toPubkey: payer, lamports: 1 })
  const swap = new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
    data: Buffer.concat([Buffer.from([9]), u64le(amountIn), u64le(minOut), Buffer.from([7])]),
  })
  const cleanup = SystemProgram.transfer({ fromPubkey: payer, toPubkey: payer, lamports: 2 })
  return buildUnsignedV0Wire([setup, swap, cleanup])
}

function makeAddTxV0(liquidity: bigint, tokenLimit: bigint, solLimit: bigint, programId = RAYDIUM_CPMM_PROG): string {
  const payer = new PublicKey(OWNER)
  const add = new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
    data: Buffer.concat([Buffer.from([8]), u64le(liquidity), u64le(tokenLimit), u64le(solLimit)]),
  })
  return buildUnsignedV0Wire([add])
}

function poolRow(address: string, venue: string, extra: Partial<PoolSummary> = {}): PoolSummary {
  return {
    chain: 'solana',
    address,
    venue,
    token: MINT,
    quote: SOL_MINT,
    feeBps: 25,
    createdTs: 1,
    creator: null,
    liqEvents: 5,
    funded: true,
    ...extra,
  }
}

function tokenRow(extra: Partial<TokenSummary> = {}): TokenSummary {
  return {
    chain: 'solana',
    address: MINT,
    symbol: 'BONK',
    name: 'Bonk',
    image: null,
    decimals: 5,
    launchedTs: null,
    launchVenue: null,
    graduatedTs: null,
    firstPoolTs: 1,
    pools: 2,
    fundedPools: 2,
    lpWallets: 10,
    events: 20,
    lastTs: 100,
    score: 50,
    flags: [],
    ...extra,
  }
}

function mockStats(venue: PoolStats['venue'], pool: string, tvlUsd: number): PoolStats {
  return {
    venue,
    pool,
    tvlUsd,
    volume24hUsd: 50_000,
    fees24hUsd: 125,
    feeRateBps: 25,
    feeApr: 18.25,
    rewardApr: null,
    totalApr: 18.25,
    source: 'mock',
    fetchedAt: 1_797_142_000_000,
  }
}

function makeMockRpcFetch(opts: {
  mintOwner?: string
  simErr?: unknown
  unitsConsumed?: number
  logs?: string[]
  failSim?: boolean
} = {}): typeof fetch {
  const mintOwner = opts.mintOwner ?? TOKEN_PROGRAM_ID.toBase58()
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    let result: unknown
    if (req.method === 'getAccountInfo') {
      result = { context: { slot: 1 }, value: { owner: mintOwner, lamports: 1_461_600, data: ['', 'base64'], executable: false } }
    } else if (req.method === 'getLatestBlockhash') {
      result = { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 320_100_450 } }
    } else if (req.method === 'simulateTransaction') {
      if (opts.failSim) throw new Error('RPC timeout to https://secret-rpc.internal/?api-key=secret12345')
      result = {
        context: { slot: 1 },
        value: {
          err: opts.simErr ?? null,
          unitsConsumed: opts.unitsConsumed ?? 214_500,
          logs: opts.logs ?? [
            `Program ${LP_ZAP_DECLARED_PROGRAM_ID} invoke [1]`,
            'Program log: compose ok',
            `Program ${LP_ZAP_DECLARED_PROGRAM_ID} success`,
          ],
        },
      }
    } else {
      result = null
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id ?? 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

function makeHappyContext(overrides: Partial<X402HandlerContext> = {}): X402HandlerContext {
  const expectedOut = 995_000_000n
  const minOut = 985_050_000n
  const liquidity = 6_965_000_000n
  const tokenLimit = 995_000_000n
  const solLimit = 49_750_000n

  return {
    rpcUrl: 'https://rpc.example.invalid/',
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
    now: () => 1_797_142_131_000,
    fetch: makeMockRpcFetch(),
    poolStats: async (venue, pool) => mockStats(venue, pool, pool === POOL_CPMM ? 250_000 : 120_000),
    catalog: {
      token: mint => (mint === MINT ? tokenRow() : null),
      pools: () => [poolRow(POOL_CPMM, 'raydium-cpmm'), poolRow(POOL_DLMM, 'meteora-dlmm')],
    },
    router: {
      quote: async q => ({
        inputMint: q.get('inputMint'),
        outputMint: q.get('outputMint'),
        inAmount: q.get('amount'),
        outAmount: expectedOut.toString(),
        otherAmountThreshold: minOut.toString(),
      }),
      buildSwap: async body => {
        const amountIn = BigInt(body.quoteResponse.inAmount)
        return {
          composed: false,
          swapTransaction: makeSwapTxV0(amountIn, minOut),
          lastValidBlockHeight: 320_100_450,
          quoteResponse: body.quoteResponse,
        }
      },
      liquidityQuote: async (intent: any) => ({
        quoteId: `q-${intent.pool}`,
        venue: intent.venue,
        pool: intent.pool,
        mintA: MINT,
        mintB: SOL_MINT,
        amounts: [
          { mint: MINT, direction: 'debit', expectedRaw: expectedOut.toString(), limitRaw: tokenLimit.toString(), decimals: 5 },
          { mint: WSOL_MINT, direction: 'debit', expectedRaw: '44750000', limitRaw: solLimit.toString(), decimals: 9 },
        ],
        details: { liquidity: liquidity.toString() },
      }),
      liquidityBuild: async (req: any) => ({
        pool: POOL_CPMM,
        position: null,
        quote: {
          quoteId: req.quoteId,
          mintA: MINT,
          mintB: SOL_MINT,
          amounts: [
            { mint: MINT, direction: 'debit', expectedRaw: expectedOut.toString(), limitRaw: tokenLimit.toString(), decimals: 5 },
            { mint: WSOL_MINT, direction: 'debit', expectedRaw: '44750000', limitRaw: solLimit.toString(), decimals: 9 },
          ],
          details: { liquidity: liquidity.toString() },
        },
        transactions: [
          {
            transaction: makeAddTxV0(liquidity, tokenLimit, solLimit),
            lastValidBlockHeight: 320_100_450,
          },
        ],
      }),
      liquidityPositions: async () => ({ positions: [] }),
    },
    ...overrides,
  }
}

test('endpoint descriptor complies with X402EndpointSpec and pay v0.30.0 rules', () => {
  assert.equal(lpZapInEndpoint.id, 'lp-zap-in')
  assert.equal(lpZapInEndpoint.path, LP_ZAP_IN_PATH)
  assert.equal(lpZapInEndpoint.path, '/api/x402/lp-zap/in')
  assert.equal(lpZapInEndpoint.method, 'POST')
  assert.equal(lpZapInEndpoint.priceUsdcMicro, LP_ZAP_IN_PRICE_USDC_MICRO)
  assert.ok(lpZapInEndpoint.priceUsdcMicro >= 100, 'priceUsdcMicro must be >= 100')
  assert.ok(
    lpZapInEndpoint.summary.length >= 24 && lpZapInEndpoint.summary.length <= 63,
    `summary length ${lpZapInEndpoint.summary.length} must be 24..63`,
  )
  assert.match(lpZapInEndpoint.summary, /^[A-Z][a-z]+\s/, 'summary must start with a leading action verb')
  assert.ok(lpZapInEndpoint.description.length > 40)
  assert.ok(Array.isArray(lpZapInEndpoint.tags) && lpZapInEndpoint.tags.length >= 3)
  assert.equal(typeof lpZapInEndpoint.handler, 'function')
  assert.equal((lpZapInEndpoint.inputSchema as any).type, 'object')
  assert.equal((lpZapInEndpoint.outputSchema as any).type, 'object')
  // inputExample itself must pass strict validation
  const validated = validateLpZapInRequest(lpZapInEndpoint.inputExample)
  assert.equal(validated.owner, OWNER)
  assert.equal(validated.mint, MINT)
})

test('happy path V0: builds 1-tx atomic lp-zap compose tx, runs live sim quote, and emits full CU/slippage/fee disclosure', async () => {
  const ctx = makeHappyContext()
  const res = await lpZapInEndpoint.handler({
    owner: OWNER,
    mint: MINT,
    amount: '100000000', // 0.1 SOL
    slippageBps: 100,
    preference: 'auto',
    transactionVersion: '0',
    simulate: true,
  }, ctx)

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.mode, 'composed')
  assert.equal(b.atomic, true)
  assert.equal(b.direction, 'in')
  assert.equal(b.transactionVersion, '0')
  assert.equal(b.blockhash, BLOCKHASH)
  assert.equal(b.lastValidBlockHeight, 320_100_450)
  assert.equal(b.builtAtMs, 1_797_142_131_000)
  assert.equal(b.expiresAtMs, 1_797_142_191_000)
  assert.equal(b.pool.venue, 'raydium-cpmm')
  assert.equal(b.pool.pool, POOL_CPMM)
  assert.equal(b.split.swapLamports, '49750000')
  assert.equal(b.split.keepLamports, '49750000')
  assert.equal(b.split.bufferLamports, '500000')

  // Decode the actual V0 transaction wire and verify the mainnet lp-zap compose instruction.
  const tx = VersionedTransaction.deserialize(Buffer.from(b.transaction, 'base64'))
  const msg = TransactionMessage.decompile(tx.message)
  const composeIx = msg.instructions.find(ix => ix.programId.toBase58() === LP_ZAP_DECLARED_PROGRAM_ID)
  assert.ok(composeIx, 'V0 transaction must contain the lp-zap compose instruction')
  const desc = decodeCompose(composeIx!.data)
  assert.equal(desc.steps.length, 2)
  assert.equal(desc.watch.length, 1)
  assert.ok(desc.steps[0].fee !== null, 'swap step carries 1 bp in-kind composer fee')
  assert.equal(desc.steps[1].fee, null)
  assert.equal(desc.steps[1].patches.length, 3, 'add step carries 3 proven dynamic delta patches')
  const composeKeys = composeIx!.keys.map(k => k.pubkey.toBase58())
  assert.ok(composeKeys.includes(FEE_RECIPIENT.toBase58()), 'FEE_RECIPIENT must be wired into compose accounts')

  // Verify live simulation quote.
  assert.equal(b.simulation.attempted, true)
  assert.equal(b.simulation.ok, true)
  assert.equal(b.simulation.err, null)
  assert.equal(b.simulation.unitsConsumed, 214_500)
  assert.equal(b.simulation.recommendedComputeUnitLimit, Math.ceil(214_500 * 1.25))
  assert.equal(b.simulation.feeLamports, 5_000)

  // Verify CU / slippage / fee disclosure.
  const expectedFee = composerFee(995_000_000n)
  const expectedNet = afterComposerFee(995_000_000n)
  assert.equal(b.disclosure.custody, 'non-custodial')
  assert.equal(b.disclosure.atomic, true)
  assert.equal(b.disclosure.composerProgramId, LP_ZAP_DECLARED_PROGRAM_ID)
  assert.equal(b.disclosure.composerFeeBps, Number(FEE_BPS))
  assert.equal(b.disclosure.composerFeeRecipient, FEE_RECIPIENT.toBase58())
  assert.equal(b.disclosure.composerFeeEstimatedRaw, expectedFee.toString())
  assert.equal(b.disclosure.netTokenAfterComposerFeeRaw, expectedNet.toString())
  assert.equal(b.disclosure.slippageBps, 100)
  assert.equal(b.disclosure.slippagePercent, '1%')
  assert.equal(b.disclosure.computeUnitLimit, 1_400_000)
  assert.equal(b.disclosure.simulatedComputeUnits, 214_500)
  assert.equal(b.disclosure.x402EndpointPriceUsdcMicro, 500)
  assert.deepEqual(b.disclosure.expectedSigners, [OWNER])
})

test('happy path V1 + Token-2022 + post-execution checks encodes SIMD-0385 wire cleanly', async () => {
  const ctx = makeHappyContext({
    fetch: makeMockRpcFetch({ mintOwner: TOKEN_2022_PROGRAM_ID.toBase58() }),
  })
  const res = await handleLpZapIn({
    owner: OWNER,
    mint: MINT,
    amount: '100000000',
    transactionVersion: '1',
    computeUnitLimit: 600_000,
    checks: [{ watch: POOL_CPMM, kind: 'min', bound: '1' }],
  }, ctx)

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.mode, 'composed')
  assert.equal(b.transactionVersion, '1')
  assert.equal(b.tokenProgram, TOKEN_2022_PROGRAM_ID.toBase58())
  assert.equal(b.simulation.attempted, false)
  assert.match(b.simulation.note, /transactionVersion "0"/)

  const decodedV1 = decodeV1(Buffer.from(b.transaction, 'base64'), { requireResources: true })
  const composeIx = decodedV1.ixs.find(ix => new PublicKey(decodedV1.keys[ix.prog]).toBase58() === LP_ZAP_DECLARED_PROGRAM_ID)
  assert.ok(composeIx, 'V1 tx must carry the lp-zap compose instruction')
  const desc = decodeCompose(composeIx!.data)
  assert.equal(desc.checks.length, 1)
  assert.equal(desc.checks[0].bound, 1n)
})

test('candidate failover tries next ranked pool if first candidate is unprovable; sequential fallback is opt-in', async () => {
  const unprovableAdd = buildUnsignedV0Wire([
    new TransactionInstruction({
      programId: new PublicKey(RAYDIUM_CPMM_PROG),
      keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3, 4]), // no locatable u64 amounts
    }),
  ])

  // Case 1: Pool 1 unprovable, Pool 2 provable -> succeeds atomically on Pool 2
  const base = makeHappyContext()
  const failoverCtx = makeHappyContext({
    router: {
      ...base.router!,
      liquidityBuild: async (req: any) => {
        const normal = await base.router!.liquidityBuild(req)
        if (req.quoteId === `q-${POOL_CPMM}`) {
          return { ...normal, transactions: [{ transaction: unprovableAdd, lastValidBlockHeight: 320_100_450 }] }
        }
        return {
          ...normal,
          pool: POOL_DLMM,
          transactions: [{ transaction: makeAddTxV0(6_965_000_000n, 995_000_000n, 49_750_000n, METEORA_DLMM_PROG), lastValidBlockHeight: 320_100_450 }],
        }
      },
    },
  })
  const failoverRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, failoverCtx)
  assert.equal(failoverRes.status, 200)
  assert.equal(failoverRes.body.mode, 'composed')
  assert.equal((failoverRes.body.pool as any).pool, POOL_DLMM)

  // Case 2: All candidates unprovable -> 422 by default
  const noneProvableCtx = makeHappyContext({
    router: {
      ...base.router!,
      liquidityBuild: async (req: any) => {
        const normal = await base.router!.liquidityBuild(req)
        return { ...normal, transactions: [{ transaction: unprovableAdd, lastValidBlockHeight: 320_100_450 }] }
      },
    },
  })
  const strictRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, noneProvableCtx)
  assert.equal(strictRes.status, 422)
  assert.equal(strictRes.body.code, 'COMPOSE_PROOF_UNAVAILABLE')

  // Case 3: All candidates unprovable + allowSequentialFallback: true -> 200 sequential step 0
  const fallbackRes = await handleLpZapIn(
    { owner: OWNER, mint: MINT, amount: '100000000', allowSequentialFallback: true },
    noneProvableCtx,
  )
  assert.equal(fallbackRes.status, 200)
  assert.equal(fallbackRes.body.mode, 'sequential')
  assert.equal(fallbackRes.body.atomic, false)
  assert.equal((fallbackRes.body.disclosure as any).composerFeeBps, 0)
})

test('adversarial validation: rejects invalid pubkeys, bad amounts, enums, and oversized arrays with 400', async () => {
  const ctx = makeHappyContext()

  const badCases: { name: string; body: any; code?: string }[] = [
    { name: 'null body', body: null, code: 'INVALID_BODY' },
    { name: 'array body', body: [], code: 'INVALID_BODY' },
    { name: 'invalid owner pubkey', body: { owner: 'not-a-pubkey', mint: MINT, amount: '100000000' }, code: 'INVALID_PUBKEY' },
    { name: 'system program owner', body: { owner: SYSTEM, mint: MINT, amount: '100000000' }, code: 'INVALID_PUBKEY' },
    { name: 'invalid mint pubkey', body: { owner: OWNER, mint: '0xdeadbeef', amount: '100000000' }, code: 'INVALID_PUBKEY' },
    { name: 'native SOL as target mint', body: { owner: OWNER, mint: SOL_MINT, amount: '100000000' }, code: 'INVALID_MINT' },
    { name: 'zero amount', body: { owner: OWNER, mint: MINT, amount: '0' }, code: 'INVALID_AMOUNT' },
    { name: 'negative amount', body: { owner: OWNER, mint: MINT, amount: '-1000000' }, code: 'INVALID_AMOUNT' },
    { name: 'below min deposit', body: { owner: OWNER, mint: MINT, amount: '999999' }, code: 'INVALID_AMOUNT' },
    { name: 'above u64 max', body: { owner: OWNER, mint: MINT, amount: '18446744073709551616' }, code: 'INVALID_AMOUNT' },
    { name: 'numeric amount', body: { owner: OWNER, mint: MINT, amount: 100000000 }, code: 'INVALID_AMOUNT' },
    { name: 'slippage > 1000', body: { owner: OWNER, mint: MINT, amount: '100000000', slippageBps: 1001 }, code: 'INVALID_SLIPPAGE' },
    { name: 'negative slippage', body: { owner: OWNER, mint: MINT, amount: '100000000', slippageBps: -1 }, code: 'INVALID_SLIPPAGE' },
    { name: 'bad preference', body: { owner: OWNER, mint: MINT, amount: '100000000', preference: 'degen' }, code: 'INVALID_PREFERENCE' },
    { name: 'invalid pool pubkey', body: { owner: OWNER, mint: MINT, amount: '100000000', pool: 'bad' }, code: 'INVALID_PUBKEY' },
    { name: 'unsupported venue', body: { owner: OWNER, mint: MINT, amount: '100000000', venue: 'evil-dex' }, code: 'INVALID_VENUE' },
    { name: 'bad tx version', body: { owner: OWNER, mint: MINT, amount: '100000000', transactionVersion: '2' }, code: 'INVALID_TX_VERSION' },
    { name: 'computeUnitLimit too high', body: { owner: OWNER, mint: MINT, amount: '100000000', computeUnitLimit: 2_000_000 }, code: 'INVALID_COMPUTE_UNITS' },
    { name: 'simulate non-boolean', body: { owner: OWNER, mint: MINT, amount: '100000000', simulate: 'true' }, code: 'INVALID_SIMULATE' },
    { name: 'steps > 8', body: { owner: OWNER, mint: MINT, amount: '100000000', steps: Array(9).fill({}) }, code: 'TOO_MANY_STEPS' },
    { name: 'instructions > 8', body: { owner: OWNER, mint: MINT, amount: '100000000', instructions: Array(9).fill({}) }, code: 'TOO_MANY_STEPS' },
    { name: 'checks > 16', body: { owner: OWNER, mint: MINT, amount: '100000000', checks: Array(17).fill({ watch: POOL_CPMM, kind: 'min', bound: '1' }) }, code: 'TOO_MANY_CHECKS' },
  ]

  for (const tc of badCases) {
    const res = await handleLpZapIn(tc.body, ctx)
    assert.equal(res.status, 400, `${tc.name}: expected HTTP 400, got ${res.status}`)
    if (tc.code) assert.equal(res.body.code, tc.code, `${tc.name}: expected code ${tc.code}, got ${res.body.code}`)
    assert.equal(typeof res.body.error, 'string')
  }
})

test('adversarial self-compose protection: rejects ETZVHjJs... in request fields AND built upstream instructions with 400', async () => {
  const ctx = makeHappyContext()

  const requestVectors: Record<string, unknown>[] = [
    { owner: LP_ZAP_DECLARED_PROGRAM_ID, mint: MINT, amount: '100000000' },
    { owner: OWNER, mint: LP_ZAP_DECLARED_PROGRAM_ID, amount: '100000000' },
    { owner: OWNER, mint: MINT, amount: '100000000', pool: LP_ZAP_DECLARED_PROGRAM_ID },
    { owner: OWNER, mint: MINT, amount: '100000000', programId: LP_ZAP_DECLARED_PROGRAM_ID },
    { owner: OWNER, mint: MINT, amount: '100000000', steps: [{ programId: LP_ZAP_DECLARED_PROGRAM_ID }] },
    { owner: OWNER, mint: MINT, amount: '100000000', instructions: [{ keys: [{ pubkey: LP_ZAP_DECLARED_PROGRAM_ID }] }] },
    { owner: OWNER, mint: MINT, amount: '100000000', checks: [{ watch: LP_ZAP_DECLARED_PROGRAM_ID, kind: 'min', bound: '1' }] },
  ]

  for (const body of requestVectors) {
    const res = await handleLpZapIn(body, ctx)
    assert.equal(res.status, 400)
    assert.equal(res.body.code, 'SELF_COMPOSE_DISALLOWED')
  }

  // Upstream router returns pre-composed swap -> rejected 400
  const base = makeHappyContext()
  const nestedSwapCtx = makeHappyContext({
    router: {
      ...base.router!,
      buildSwap: async body => ({
        composed: true,
        swapTransaction: makeSwapTxV0(BigInt(body.quoteResponse.inAmount), 985_050_000n),
        quoteResponse: body.quoteResponse,
      }),
    },
  })
  const nestedRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, nestedSwapCtx)
  assert.equal(nestedRes.status, 400)
  assert.equal(nestedRes.body.code, 'SELF_COMPOSE_DISALLOWED')

  // Upstream router returns a swap instruction targeting ETZVHjJs... -> rejected 400
  const evilSwapCtx = makeHappyContext({
    router: {
      ...base.router!,
      buildSwap: async body => ({
        composed: false,
        swapTransaction: makeSwapTxV0(BigInt(body.quoteResponse.inAmount), 985_050_000n, LP_ZAP_DECLARED_PROGRAM_ID),
        quoteResponse: body.quoteResponse,
      }),
    },
  })
  const evilSwapRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, evilSwapCtx)
  assert.equal(evilSwapRes.status, 400)
  assert.equal(evilSwapRes.body.code, 'SELF_COMPOSE_DISALLOWED')

  // Upstream router returns an add instruction targeting ETZVHjJs... -> rejected 400
  const evilAddCtx = makeHappyContext({
    router: {
      ...base.router!,
      liquidityBuild: async req => {
        const normal = await base.router!.liquidityBuild(req)
        return {
          ...normal,
          transactions: [
            {
              transaction: makeAddTxV0(6_965_000_000n, 995_000_000n, 49_750_000n, LP_ZAP_DECLARED_PROGRAM_ID),
              lastValidBlockHeight: 320_100_450,
            },
          ],
        }
      },
    },
  })
  const evilAddRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, evilAddCtx)
  assert.equal(evilAddRes.status, 400)
  assert.equal(evilAddRes.body.code, 'SELF_COMPOSE_DISALLOWED')
})

test('error sanitization: never throws uncaught 500 or leaks URLs, IPs, bearer tokens, or stack traces', async () => {
  const leakyCtx = makeHappyContext({
    router: {
      ...makeHappyContext().router!,
      quote: async () => {
        const err: any = new Error(
          'Upstream failure for https://internal.rpc.secret/?api-key=abc123456789 from 203.0.113.99:8899 with Bearer super-secret-jwt-token\n    at Object.quote (/Users/stacc/secret/router.ts:42:11)',
        )
        err.status = 502
        throw err
      },
    },
  })
  const res = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, leakyCtx)
  assert.equal(res.status, 502)
  const serialized = JSON.stringify(res.body)
  assert.ok(!serialized.includes('internal.rpc.secret'), 'must redact upstream URLs')
  assert.ok(!serialized.includes('abc123456789'), 'must redact api keys')
  assert.ok(!serialized.includes('203.0.113.99'), 'must redact raw IPs')
  assert.ok(!serialized.includes('super-secret-jwt-token'), 'must redact bearer tokens')
  assert.ok(!serialized.includes('Object.quote'), 'must not leak stack frames')
  assert.ok(!serialized.includes('/Users/stacc'), 'must not leak local file paths')
  assert.ok(!('stack' in res.body), 'must not include stack property')

  // Unhandled unexpected runtime throw collapses cleanly to 503 with fixed safe message.
  const crashCtx = makeHappyContext({
    router: {
      ...makeHappyContext().router!,
      quote: async () => {
        throw new TypeError('Cannot read properties of undefined at /Users/stacc/secret/file.ts:42')
      },
    },
  })
  const crashRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, crashCtx)
  assert.equal(crashRes.status, 503)
  assert.equal(crashRes.body.code, 'SERVICE_UNAVAILABLE')
  assert.ok(!JSON.stringify(crashRes.body).includes('/Users/stacc'))

  // Simulation RPC failure still returns built tx cleanly without leaking URLs or crashing.
  const simFailCtx = makeHappyContext({
    fetch: makeMockRpcFetch({ failSim: true }),
  })
  const simFailRes = await handleLpZapIn({ owner: OWNER, mint: MINT, amount: '100000000' }, simFailCtx)
  assert.equal(simFailRes.status, 200)
  assert.equal((simFailRes.body.simulation as any).attempted, true)
  assert.equal((simFailRes.body.simulation as any).ok, null)
  assert.ok(!JSON.stringify(simFailRes.body).includes('secret-rpc.internal'))
})

test('paywall context compatibility: reads dependencies from ctx.services seamlessly', async () => {
  const flat = makeHappyContext()
  const paywallCtx: X402HandlerContext = {
    requestId: 'req-123',
    endpointId: 'lp-zap-in',
    path: LP_ZAP_IN_PATH,
    url: new URL('https://ftl.holosol.xyz/api/x402/lp-zap/in'),
    headers: { 'content-type': 'application/json' },
    payment: { authKind: 'x402', settledAt: '2026-12-13T00:00:00.000Z', amount: '500' },
    services: {
      rpcUrl: flat.rpcUrl,
      composerProgramId: flat.composerProgramId,
      now: flat.now,
      fetch: flat.fetch,
      poolStats: flat.poolStats,
      catalog: flat.catalog,
      router: flat.router,
    },
  }
  const res = await lpZapInEndpoint.handler({ owner: OWNER, mint: MINT, amount: '100000000' }, paywallCtx)
  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'composed')
  assert.equal(res.body.atomic, true)
})

