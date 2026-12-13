import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import {
  FEE_BPS,
  FEE_RECIPIENT,
  LP_ZAP_DECLARED_PROGRAM_ID,
  afterComposerFee,
  composerFee,
  decodeCompose,
} from '../src/solana/compose.ts'
import lpRebalanceDefault, {
  LP_ZAP_PROGRAM_ID,
  REBALANCE_VENUES,
  VENUE_PROGRAM_IDS,
  computeRebalanceRatio,
  computeTargetShareA,
  endpoint,
  lpRebalanceEndpoint,
  type X402HandlerContext,
} from '../src/x402/endpoints/lp-rebalance.ts'

const OWNER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const OTHER_SIGNER = '4xp7kN4nVt19caq4kM629vL8vJEqpSFVdZAh27wvYPh8'
const POOL = '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv'
const POSITION = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'
const SOL_MINT = 'So11111111111111111111111111111111111111112'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N'
const RAYDIUM_CLMM = VENUE_PROGRAM_IDS['raydium-clmm']
const METEORA_DLMM = VENUE_PROGRAM_IDS['meteora-dlmm']

const u64 = (v: bigint): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(v)
  return b
}

function buildUnsignedV0(payer: string, ixs: TransactionInstruction[]): string {
  const msg = new TransactionMessage({
    payerKey: new PublicKey(payer),
    recentBlockhash: BLOCKHASH,
    instructions: ixs,
  }).compileToV0Message()
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64')
}

function makeIx(
  programId: string,
  data: Buffer,
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[] = [
    { pubkey: OWNER, isSigner: true, isWritable: true },
  ],
): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: keys.map(k => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data,
  })
}

function makeRawIx(
  programId: string,
  data: Buffer,
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[] = [
    { pubkey: OWNER, isSigner: true, isWritable: true },
  ],
) {
  return { programId, keys, data: data.toString('base64') }
}

// ---- 1. x402 v2 & pay v0.30.0 Schema Compliance -----------------------------

test('x402 endpoint descriptor satisfies pay v0.30.0 and schema requirements', () => {
  assert.equal(lpRebalanceDefault, lpRebalanceEndpoint)
  assert.equal(endpoint, lpRebalanceEndpoint)
  assert.equal(lpRebalanceEndpoint.id, 'lp-rebalance')
  assert.equal(lpRebalanceEndpoint.path, '/api/x402/lp-zap/rebalance')
  assert.equal(lpRebalanceEndpoint.method, 'POST')
  assert.equal(lpRebalanceEndpoint.priceUsdcMicro, 800)
  assert.ok(lpRebalanceEndpoint.priceUsdcMicro >= 100, 'priceUsdcMicro >= 100')

  const { summary } = lpRebalanceEndpoint
  assert.ok(
    summary.length >= 24 && summary.length <= 63,
    `summary length ${summary.length} must be within 24..63`,
  )
  assert.match(summary, /^[A-Z][a-z]+ /, 'summary must start with a capitalized leading action verb')
  assert.ok(lpRebalanceEndpoint.description.includes(LP_ZAP_DECLARED_PROGRAM_ID))
  assert.ok(Array.isArray(lpRebalanceEndpoint.tags) && lpRebalanceEndpoint.tags.length >= 3)
  assert.equal(lpRebalanceEndpoint.inputSchema.type, 'object')
  assert.equal(lpRebalanceEndpoint.outputSchema.type, 'object')
  assert.equal(lpRebalanceEndpoint.inputExample.venue, 'raydium-clmm')
  assert.equal(lpRebalanceEndpoint.outputExample.composerProgramId, LP_ZAP_PROGRAM_ID)
  assert.deepEqual([...REBALANCE_VENUES], ['raydium-clmm', 'orca', 'meteora-dlmm'])
})

// ---- 2. CLMM / DLMM Concentrated Liquidity Ratio Math -----------------------

test('computeTargetShareA handles CLMM sqrt-price, out-of-range, DLMM bins, and explicit ratio', () => {
  // Symmetric geometric bounds around P=100 (Pa=81, Pb=121 -> sqrtPa=9, sqrtP=10, sqrtPb=11)
  // dx = 1/10 - 1/11 = 1/110 -> dx*P = 100/110 = 10/11; dy = 10 - 9 = 1 -> shareA = (10/11)/(21/11) = 10/21
  const share = computeTargetShareA({ lowerPrice: 81, upperPrice: 121, currentPrice: 100 })
  assert.ok(Math.abs(share - 10 / 21) < 1e-9, `expected ~10/21, got ${share}`)

  // Out of range below -> 100% Token A; above -> 0% Token A
  assert.equal(computeTargetShareA({ lowerPrice: 150, upperPrice: 200, currentPrice: 120 }), 1)
  assert.equal(computeTargetShareA({ lowerPrice: 100, upperPrice: 150, currentPrice: 160 }), 0)

  // DLMM bins: min=-10, max=10, active=0 -> symmetric 0.5
  assert.equal(computeTargetShareA({ minBinId: -10, maxBinId: 10, activeBinId: 0 }), 0.5)
  // DLMM skewed above active: min=0, max=10, active=0 -> 10.5 / 11
  assert.ok(Math.abs(computeTargetShareA({ minBinId: 0, maxBinId: 10, activeBinId: 0 }) - 10.5 / 11) < 1e-9)

  // Explicit override
  assert.equal(computeTargetShareA({ targetRatioBpsA: 6500, lowerPrice: 100, upperPrice: 200, currentPrice: 150 }), 0.65)
})

test('computeRebalanceRatio plans A_TO_B, B_TO_A, and no-op within tolerance with 1 bp fee', () => {
  // 100% SOL (2 SOL @ $150 = $300), 0 USDC -> target 50/50 -> swap 1 SOL -> ~$150 USDC minus 1 bp fee
  const aToB = computeRebalanceRatio({
    mintA: SOL_MINT,
    mintB: USDC_MINT,
    amountARaw: 2_000_000_000n,
    amountBRaw: 0n,
    decimalsA: 9,
    decimalsB: 6,
    spotPrice: 150,
    range: { targetRatioBpsA: 5000 },
    toleranceBps: 50,
  })
  assert.equal(aToB.direction, 'A_TO_B')
  assert.equal(aToB.swapInputMint, SOL_MINT)
  assert.equal(aToB.swapOutputMint, USDC_MINT)
  assert.equal(aToB.swapAmountRaw, '1000000000')
  assert.equal(aToB.expectedOutputGrossRaw, '150000000')
  assert.equal(aToB.composerFeeRaw, composerFee(150_000_000n).toString())
  assert.equal(aToB.expectedOutputNetRaw, afterComposerFee(150_000_000n).toString())
  assert.equal(aToB.postSwapAmountARaw, '1000000000')
  assert.equal(aToB.postSwapAmountBRaw, afterComposerFee(150_000_000n).toString())

  // Already balanced (1 SOL @ $150 + 150 USDC) within 50 bps -> direction = 'none'
  const balanced = computeRebalanceRatio({
    mintA: SOL_MINT,
    mintB: USDC_MINT,
    amountARaw: 1_000_000_000n,
    amountBRaw: 150_000_000n,
    decimalsA: 9,
    decimalsB: 6,
    spotPrice: 150,
    range: { targetRatioBpsA: 5000 },
    toleranceBps: 50,
  })
  assert.equal(balanced.direction, 'none')
  assert.equal(balanced.swapAmountRaw, '0')
})

// ---- 3. Full 3-Phase Live Router Atomic Rebalance (Withdraw + Swap + Add + Sim)

test('happy path: full 3-phase Raydium CLMM rebalance composes ETZVHjJs tx with delta patches and simulates cleanly', async () => {
  const withdrawnSol = 2_000_000_000n
  const swapIn = 1_000_000_000n
  const swapOutGross = 150_000_000n
  const swapMinOut = 148_500_000n
  const swapOutNet = afterComposerFee(swapOutGross) // 149_985_000n
  const addLiquidity = 8_999_100_000n
  const addSolLimit = 1_000_000_000n

  const removeIx = makeIx(RAYDIUM_CLMM, Buffer.concat([Buffer.from([0x11, 0x22]), u64(withdrawnSol)]))
  const removeTx = buildUnsignedV0(OWNER, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    removeIx,
  ])

  const swapIx = makeIx(RAYDIUM_CLMM, Buffer.concat([Buffer.from([0x33]), u64(swapIn), u64(swapMinOut), Buffer.from([1])]))
  const swapTx = buildUnsignedV0(OWNER, [swapIx])

  const addIx = makeIx(
    RAYDIUM_CLMM,
    Buffer.concat([Buffer.from([0x44]), u64(addLiquidity), u64(swapOutNet), u64(addSolLimit)]),
  )
  const addTx = buildUnsignedV0(OWNER, [addIx])

  const removeQuoteId = '11111111-1111-4111-8111-111111111111'
  const addQuoteId = '22222222-2222-4222-8222-222222222222'
  let simCalledWithTx = ''

  const ctx: X402HandlerContext = {
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
    now: () => 1_760_000_000_000,
    rpc: async (method, params) => {
      if (method === 'getAccountInfo') {
        return { value: { owner: TOKEN_PROGRAM_ID.toBase58() } }
      }
      if (method === 'getLatestBlockhash') {
        return { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 330_000_000 } }
      }
      if (method === 'simulateTransaction') {
        simCalledWithTx = String(params[0])
        return { value: { err: null, logs: ['Program ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ invoke [1]', 'Program ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ success'], unitsConsumed: 362_410 } }
      }
      throw new Error(`Unexpected RPC method: ${method}`)
    },
    router: {
      liquidityPositions: async () => ({
        positions: [
          { venue: 'raydium-clmm', pool: POOL, position: POSITION, mintA: SOL_MINT, mintB: USDC_MINT, liquidity: '5000000000' },
        ],
      }),
      liquidityQuote: async (intent: any) => {
        if (intent.operation === 'remove') {
          return {
            quoteId: removeQuoteId,
            owner: OWNER,
            venue: 'raydium-clmm',
            operation: 'remove',
            amounts: [
              { mint: SOL_MINT, direction: 'credit', decimals: 9, expectedRaw: withdrawnSol.toString() },
              { mint: USDC_MINT, direction: 'credit', decimals: 6, expectedRaw: '0' },
            ],
            expiresAt: 1_760_000_060_000,
          }
        }
        return {
          quoteId: addQuoteId,
          owner: OWNER,
          venue: 'raydium-clmm',
          operation: 'add',
          amounts: [
            { mint: USDC_MINT, direction: 'debit', decimals: 6, expectedRaw: swapOutNet.toString(), limitRaw: swapOutNet.toString() },
            { mint: SOL_MINT, direction: 'debit', decimals: 9, expectedRaw: '950000000', limitRaw: addSolLimit.toString() },
          ],
          details: { liquidity: addLiquidity.toString() },
          expiresAt: 1_760_000_060_000,
        }
      },
      quote: async (q: URLSearchParams) => ({
        inputMint: q.get('inputMint'),
        outputMint: q.get('outputMint'),
        inAmount: q.get('amount'),
        outAmount: swapOutGross.toString(),
        otherAmountThreshold: swapMinOut.toString(),
        slippageBps: Number(q.get('slippageBps')),
        swapMode: 'ExactIn',
        routePlan: [{ percent: 100 }],
      }),
      buildSwap: async (b: any) => ({
        swapTransaction: swapTx,
        lastValidBlockHeight: 330_000_000,
        transactionVersion: '0',
        quoteResponse: b.quoteResponse,
      }),
      liquidityBuild: async (b: any) => {
        if (b.quoteId === removeQuoteId) {
          return {
            pool: POOL,
            position: POSITION,
            quote: { quoteId: removeQuoteId, owner: OWNER, transactionVersion: '0' },
            transactions: [{ transaction: removeTx, lastValidBlockHeight: 330_000_000, transactionVersion: '0', expectedSigners: [OWNER] }],
          }
        }
        return {
          pool: POOL,
          position: POSITION,
          quote: {
            quoteId: addQuoteId,
            owner: OWNER,
            transactionVersion: '0',
            amounts: [
              { mint: USDC_MINT, direction: 'debit', decimals: 6, expectedRaw: swapOutNet.toString(), limitRaw: swapOutNet.toString() },
              { mint: SOL_MINT, direction: 'debit', decimals: 9, expectedRaw: '950000000', limitRaw: addSolLimit.toString() },
            ],
            details: { liquidity: addLiquidity.toString() },
          },
          transactions: [{ transaction: addTx, lastValidBlockHeight: 330_000_000, transactionVersion: '0', expectedSigners: [OWNER] }],
        }
      },
    },
  }

  const res = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      slippageBps: 100,
      newRange: { targetRatioBpsA: 5000, currentPrice: 150, rangeWidthPct: 20 },
      transactionVersion: '0',
      simulate: true,
    },
    ctx,
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'atomic')
  assert.equal(res.body.composed, true)
  assert.equal(res.body.composerProgramId, LP_ZAP_DECLARED_PROGRAM_ID)
  assert.equal(res.body.composerFeeBps, Number(FEE_BPS))
  assert.equal(res.body.composerFeeRecipient, FEE_RECIPIENT.toBase58())
  assert.equal(res.body.stepCount, 3)
  assert.equal(res.body.feeSteps, 1)
  assert.equal(res.body.provenSwapPatches, 2)
  assert.equal(res.body.provenAddPatches, 3)
  assert.deepEqual(res.body.phases, ['remove', 'swap', 'add'])
  assert.equal((res.body.simulation as any).ok, true)
  assert.equal((res.body.simulation as any).unitsConsumed, 362_410)
  assert.equal(simCalledWithTx, res.body.transaction)

  // Decode the actual serialized Solana v0 wire transaction & lp-zap compose instruction!
  const vtx = VersionedTransaction.deserialize(Buffer.from(String(res.body.transaction), 'base64'))
  const decompiled = TransactionMessage.decompile(vtx.message)
  const composeIx = decompiled.instructions.find(ix => ix.programId.toBase58() === LP_ZAP_DECLARED_PROGRAM_ID)
  assert.ok(composeIx, 'transaction must contain an outer lp-zap compose instruction')
  const desc = decodeCompose(composeIx.data)
  assert.equal(desc.steps.length, 3, '3 composed steps: withdraw, re-ratio swap, open new range')
  assert.equal(desc.steps[0].fee, null, 'withdraw step is not fee-charged')
  assert.ok(desc.steps[1].fee !== null, 're-ratio swap step charges 1 bp composer fee in kind')
  assert.equal(desc.steps[1].patches.length, 2, 'swap amountIn and minOut patched from withdraw delta')
  assert.equal(desc.steps[2].fee, null, 'open new range deposit is not fee-charged')
  assert.equal(desc.steps[2].patches.length, 3, 'new range deposit liquidity & bounds patched from swap delta')
  assert.ok(composeIx.keys.some(k => k.pubkey.equals(FEE_RECIPIENT)))
})

// ---- 4. Balanced Meteora DLMM Rebalance (No Swap Needed -> 2-Step Compose) --

test('happy path: balanced Meteora DLMM rebalance skips re-ratio swap and composes 2-step tx', async () => {
  const withdrawnA = 1_000_000_000n
  const withdrawnB = 150_000_000n
  const removeIx = makeIx(METEORA_DLMM, Buffer.concat([Buffer.from([0x01]), u64(withdrawnA)]))
  const addIx = makeIx(METEORA_DLMM, Buffer.concat([Buffer.from([0x02]), u64(withdrawnA), u64(withdrawnB)]))
  const removeTx = buildUnsignedV0(OWNER, [removeIx])
  const addTx = buildUnsignedV0(OWNER, [addIx])
  const removeQuoteId = '33333333-3333-4333-8333-333333333333'
  const addQuoteId = '44444444-4444-4444-8444-444444444444'

  let swapCalled = false
  const ctx: X402HandlerContext = {
    rpc: async method => {
      if (method === 'getAccountInfo') return { value: { owner: TOKEN_PROGRAM_ID.toBase58() } }
      if (method === 'getLatestBlockhash') return { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 330_000_001 } }
      if (method === 'simulateTransaction') return { value: { err: null, logs: [], unitsConsumed: 210_000 } }
      throw new Error(`unexpected ${method}`)
    },
    router: {
      quote: async () => {
        swapCalled = true
        throw new Error('swap should not be called for balanced rebalance')
      },
      liquidityQuote: async (intent: any) =>
        intent.operation === 'remove'
          ? {
              quoteId: removeQuoteId,
              owner: OWNER,
              venue: 'meteora-dlmm',
              operation: 'remove',
              amounts: [
                { mint: SOL_MINT, direction: 'credit', decimals: 9, expectedRaw: withdrawnA.toString() },
                { mint: USDC_MINT, direction: 'credit', decimals: 6, expectedRaw: withdrawnB.toString() },
              ],
              expiresAt: Date.now() + 60_000,
            }
          : {
              quoteId: addQuoteId,
              owner: OWNER,
              venue: 'meteora-dlmm',
              operation: 'add',
              amounts: [
                { mint: SOL_MINT, direction: 'debit', decimals: 9, expectedRaw: withdrawnA.toString(), limitRaw: withdrawnA.toString() },
                { mint: USDC_MINT, direction: 'debit', decimals: 6, expectedRaw: withdrawnB.toString(), limitRaw: withdrawnB.toString() },
              ],
              details: {},
              expiresAt: Date.now() + 60_000,
            },
      liquidityBuild: async (b: any) => ({
        pool: POOL,
        position: POSITION,
        quote: { quoteId: b.quoteId, owner: OWNER, transactionVersion: '0' },
        transactions: [
          {
            transaction: b.quoteId === removeQuoteId ? removeTx : addTx,
            lastValidBlockHeight: 330_000_001,
            transactionVersion: '0',
            expectedSigners: [OWNER],
          },
        ],
      }),
    },
  }

  const res = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'meteora-dlmm',
      pool: POOL,
      position: POSITION,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      newRange: { minBinId: -20, maxBinId: 20, activeBinId: 0, strategy: 'spot', currentPrice: 150 },
      simulate: true,
    },
    ctx,
  )

  assert.equal(swapCalled, false)
  assert.equal(res.status, 200)
  assert.equal(res.body.composed, true)
  assert.equal(res.body.stepCount, 2)
  assert.equal(res.body.feeSteps, 0)
  assert.deepEqual(res.body.phases, ['remove', 'add'])
})

// ---- 5. Custom Steps Atomic Composition + Checks ----------------------------

test('happy path: customSteps atomic composition encodes patches, fee, and checks', async () => {
  const usdcAta = getAssociatedTokenAddressSync(
    new PublicKey(USDC_MINT),
    new PublicKey(OWNER),
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58()

  const res = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'orca',
      pool: POOL,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      recentBlockhash: BLOCKHASH,
      simulate: false,
      newRange: { lowerPrice: 140, upperPrice: 180, currentPrice: 160 },
      currentBalances: { amountARaw: '1500000000', amountBRaw: '50000000', decimalsA: 9, decimalsB: 6, spotPrice: 160 },
      customSteps: [
        { phase: 'remove', action: makeRawIx(VENUE_PROGRAM_IDS.orca, Buffer.concat([Buffer.from([1]), u64(1_500_000_000n)])) },
        {
          phase: 'swap',
          action: makeRawIx(VENUE_PROGRAM_IDS.orca, Buffer.concat([Buffer.from([2]), u64(500_000_000n), u64(75_000_000n)])),
          output: { account: usdcAta, mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM_ID.toBase58() },
        },
        {
          phase: 'add',
          action: makeRawIx(VENUE_PROGRAM_IDS.orca, Buffer.concat([Buffer.from([3]), u64(75_000_000n)])),
          amountFrom: [{ dataOffset: 1, account: usdcAta, step: 1, mode: 0 }],
        },
      ],
      checks: [{ account: usdcAta, kind: 'min', bound: '1' }],
    },
    {},
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.composed, true)
  assert.equal(res.body.stepCount, 3)
  assert.equal(res.body.patchCount, 1)
  assert.equal(res.body.checkCount, 1)
  assert.equal(res.body.feeSteps, 1)
  assert.equal(typeof res.body.transaction, 'string')
})

// ---- 6. Standalone Plan Mode & Sequential Fallback --------------------------

test('standalone plan mode succeeds deterministically without router or RPC', async () => {
  const res = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'meteora-dlmm',
      pool: POOL,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      mode: 'plan',
      newRange: { minBinId: -15, maxBinId: 15, activeBinId: 0, strategy: 'curve' },
      currentBalances: { amountARaw: '3000000000', amountBRaw: '0', decimalsA: 9, decimalsB: 6, spotPrice: 150 },
    },
    { poolStats: async () => ({ venue: 'meteora-dlmm', pool: POOL, tvlUsd: 500_000, volume24hUsd: 2_000_000, fees24hUsd: 4000, feeRateBps: 20, feeApr: 292, rewardApr: null, totalApr: 292, source: 'mock', fetchedAt: 1 }) },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'plan')
  assert.equal(res.body.composed, false)
  assert.equal(res.body.transaction, null)
  const ratio = (res.body.rebalancePlan as any).ratioCalculation
  assert.equal(ratio.direction, 'A_TO_B')
  assert.equal(ratio.swapAmountRaw, '1500000000')
})

test('extra ephemeral signer falls back cleanly to sequential unless requireAtomic is true', async () => {
  const removeTx = buildUnsignedV0(OWNER, [makeIx(RAYDIUM_CLMM, Buffer.concat([Buffer.from([1]), u64(1_000_000_000n)]))])
  // Add tx requires an ephemeral position NFT signer besides owner
  const addWithExtraSigner = makeIx(RAYDIUM_CLMM, Buffer.concat([Buffer.from([2]), u64(1_000_000_000n)]), [
    { pubkey: OWNER, isSigner: true, isWritable: true },
    { pubkey: OTHER_SIGNER, isSigner: true, isWritable: true },
  ])
  const addTx = buildUnsignedV0(OWNER, [addWithExtraSigner])

  const makeCtx = (): X402HandlerContext => ({
    router: {
      liquidityQuote: async (intent: any) => ({
        quoteId: intent.operation === 'remove' ? '55555555-5555-4555-8555-555555555555' : '66666666-6666-4666-8666-666666666666',
        owner: OWNER,
        venue: 'raydium-clmm',
        operation: intent.operation,
        amounts: [
          { mint: SOL_MINT, direction: intent.operation === 'remove' ? 'credit' : 'debit', decimals: 9, expectedRaw: '1000000000' },
          { mint: USDC_MINT, direction: intent.operation === 'remove' ? 'credit' : 'debit', decimals: 6, expectedRaw: '150000000' },
        ],
        expiresAt: Date.now() + 60_000,
      }),
      liquidityBuild: async (b: any) => ({
        pool: POOL,
        position: POSITION,
        quote: { quoteId: b.quoteId, owner: OWNER, transactionVersion: '0' },
        transactions: [
          {
            transaction: b.quoteId.startsWith('5') ? removeTx : addTx,
            lastValidBlockHeight: 330_000_002,
            transactionVersion: '0',
            expectedSigners: b.quoteId.startsWith('5') ? [OWNER] : [OWNER, OTHER_SIGNER],
          },
        ],
      }),
    },
  })

  const fallbackRes = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      position: POSITION,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      newRange: { targetRatioBpsA: 5000, currentPrice: 150 },
    },
    makeCtx(),
  )
  assert.equal(fallbackRes.status, 200)
  assert.equal(fallbackRes.body.mode, 'sequential')
  assert.equal(fallbackRes.body.composed, false)
  assert.equal((fallbackRes.body.transactions as any[]).length, 2)

  const strictRes = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      position: POSITION,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      requireAtomic: true,
      newRange: { targetRatioBpsA: 5000, currentPrice: 150 },
    },
    makeCtx(),
  )
  assert.equal(strictRes.status, 422)
  assert.equal(strictRes.body.ok, false)
  assert.equal(strictRes.body.code, 'ATOMIC_COMPOSE_UNAVAILABLE')
})

// ---- 7. Adversarial Validation, Self-Compose Rejection & Secret Redaction ---

test('adversarial: rejects invalid bodies, invalid pubkeys, bad venues, and prototype keys with 400', async () => {
  for (const badBody of [null, [], 'str', 42] as any[]) {
    const r = await lpRebalanceEndpoint.handler(badBody, {})
    assert.equal(r.status, 400)
    assert.equal(r.body.ok, false)
  }

  // Invalid owner pubkey
  const badOwner = await lpRebalanceEndpoint.handler({ owner: 'not-a-pubkey', venue: 'orca', pool: POOL }, {})
  assert.equal(badOwner.status, 400)
  assert.equal(badOwner.body.code, 'INVALID_PUBKEY')

  // Invalid pool pubkey
  const badPool = await lpRebalanceEndpoint.handler({ owner: OWNER, venue: 'orca', pool: '0xdeadbeef' }, {})
  assert.equal(badPool.status, 400)
  assert.equal(badPool.body.code, 'INVALID_PUBKEY')

  // Non-CLMM/DLMM venue and prototype keys
  for (const venue of ['pumpswap', 'raydium-cpmm', 'constructor', '__proto__', 'toString']) {
    const r = await lpRebalanceEndpoint.handler({ owner: OWNER, venue, pool: POOL }, {})
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'INVALID_VENUE')
  }

  // Duplicate mintA/mintB
  const dupMint = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'orca', pool: POOL, mintA: SOL_MINT, mintB: SOL_MINT },
    {},
  )
  assert.equal(dupMint.status, 400)
  assert.equal(dupMint.body.code, 'DUPLICATE_MINT')

  // Bad range bounds
  const badRange = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'orca', pool: POOL, newRange: { lowerPrice: 200, upperPrice: 100 } },
    {},
  )
  assert.equal(badRange.status, 400)
  assert.equal(badRange.body.code, 'INVALID_RANGE')

  const tooManyBins = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'meteora-dlmm', pool: POOL, newRange: { minBinId: 0, maxBinId: 100 } },
    {},
  )
  assert.equal(tooManyBins.status, 400)
  assert.equal(tooManyBins.body.code, 'INVALID_RANGE')
})

test('adversarial: strictly rejects self-composition of ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ (400)', async () => {
  // 1. lp-zap as customStep action programId
  const selfProg = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      customSteps: [{ action: makeRawIx(LP_ZAP_DECLARED_PROGRAM_ID, Buffer.from([0])) }],
    },
    {},
  )
  assert.equal(selfProg.status, 400)
  assert.equal(selfProg.body.code, 'SELF_COMPOSE_DISALLOWED')

  // 2. lp-zap smuggled inside step account keys
  const selfKey = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      customSteps: [
        {
          action: makeRawIx(RAYDIUM_CLMM, Buffer.from([1, 2, 3]), [
            { pubkey: OWNER, isSigner: true, isWritable: true },
            { pubkey: LP_ZAP_DECLARED_PROGRAM_ID, isSigner: false, isWritable: false },
          ]),
        },
      ],
    },
    {},
  )
  assert.equal(selfKey.status, 400)
  assert.equal(selfKey.body.code, 'SELF_COMPOSE_DISALLOWED')

  // 3. lp-zap as pool address
  const selfPool = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'orca', pool: LP_ZAP_DECLARED_PROGRAM_ID },
    {},
  )
  assert.equal(selfPool.status, 400)
  assert.equal(selfPool.body.code, 'SELF_COMPOSE_DISALLOWED')

  // 4. Router-built swap returning composed=true (nested composer attack)
  const removeTx = buildUnsignedV0(OWNER, [makeIx(RAYDIUM_CLMM, Buffer.concat([Buffer.from([1]), u64(2_000_000_000n)]))])
  const nestedSwapRes = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      position: POSITION,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      newRange: { targetRatioBpsA: 5000, currentPrice: 150 },
    },
    {
      router: {
        liquidityQuote: async (intent: any) => ({
          quoteId: intent.operation === 'remove' ? '77777777-7777-4777-8777-777777777777' : '88888888-8888-4888-8888-888888888888',
          owner: OWNER,
          venue: 'raydium-clmm',
          operation: intent.operation,
          amounts: [
            { mint: SOL_MINT, direction: intent.operation === 'remove' ? 'credit' : 'debit', decimals: 9, expectedRaw: '2000000000' },
            { mint: USDC_MINT, direction: intent.operation === 'remove' ? 'credit' : 'debit', decimals: 6, expectedRaw: '0' },
          ],
          expiresAt: Date.now() + 60_000,
        }),
        quote: async (q: URLSearchParams) => ({
          inputMint: q.get('inputMint'),
          outputMint: q.get('outputMint'),
          inAmount: q.get('amount'),
          outAmount: '150000000',
          otherAmountThreshold: '148000000',
          slippageBps: 100,
          swapMode: 'ExactIn',
          routePlan: [{ percent: 100 }],
        }),
        buildSwap: async (b: any) => ({
          composed: true,
          hops: 2,
          swapTransaction: removeTx,
          lastValidBlockHeight: 330_000_000,
          quoteResponse: b.quoteResponse,
        }),
        liquidityBuild: async (b: any) => ({
          pool: POOL,
          position: POSITION,
          quote: { quoteId: b.quoteId, owner: OWNER, transactionVersion: '0' },
          transactions: [{ transaction: removeTx, lastValidBlockHeight: 330_000_000, transactionVersion: '0', expectedSigners: [OWNER] }],
        }),
      },
    },
  )
  assert.equal(nestedSwapRes.status, 400)
  assert.equal(nestedSwapRes.body.code, 'SELF_COMPOSE_DISALLOWED')
})

test('adversarial: enforces <= 8 steps, account/data/patch/check bounds, and non-owner signer rejection', async () => {
  // > 8 steps (9 steps)
  const nineSteps = Array.from({ length: 9 }, () => ({ action: makeRawIx(RAYDIUM_CLMM, Buffer.from([1, 2, 3])) }))
  const r9 = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'raydium-clmm', pool: POOL, customSteps: nineSteps },
    {},
  )
  assert.equal(r9.status, 400)
  assert.equal(r9.body.code, 'TOO_MANY_STEPS')

  // > 1024 byte step data
  const bigData = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'raydium-clmm', pool: POOL, customSteps: [{ action: makeRawIx(RAYDIUM_CLMM, Buffer.alloc(1025, 7)) }] },
    {},
  )
  assert.equal(bigData.status, 400)
  assert.equal(bigData.body.code, 'STEP_DATA_TOO_LARGE')

  // > 48 accounts in a step
  const manyKeys = Array.from({ length: 49 }, () => ({ pubkey: POOL, isSigner: false, isWritable: false }))
  const r49 = await lpRebalanceEndpoint.handler(
    { owner: OWNER, venue: 'raydium-clmm', pool: POOL, customSteps: [{ action: makeRawIx(RAYDIUM_CLMM, Buffer.from([1]), manyKeys) }] },
    {},
  )
  assert.equal(r49.status, 400)
  assert.equal(r49.body.code, 'TOO_MANY_ACCOUNTS')

  // Patch referencing current or future step
  const badPatchStep = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      customSteps: [
        {
          action: makeRawIx(RAYDIUM_CLMM, Buffer.alloc(16, 1)),
          amountFrom: [{ dataOffset: 0, account: POOL, step: 0, mode: 0 }],
        },
      ],
    },
    {},
  )
  assert.equal(badPatchStep.status, 400)
  assert.equal(badPatchStep.body.code, 'INVALID_PATCH')

  // Non-owner signer inside customSteps
  const extraSigner = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      customSteps: [
        {
          action: makeRawIx(RAYDIUM_CLMM, Buffer.from([1, 2]), [
            { pubkey: OWNER, isSigner: true, isWritable: true },
            { pubkey: OTHER_SIGNER, isSigner: true, isWritable: false },
          ]),
        },
      ],
    },
    {},
  )
  assert.equal(extraSigner.status, 400)
  assert.equal(extraSigner.body.code, 'UNEXPECTED_SIGNER')
})

test('adversarial: never throws uncaught 500 and never leaks URLs, IPs, secrets, or stack traces', async () => {
  const res = await lpRebalanceEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      position: POSITION,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
    },
    {
      router: {
        liquidityQuote: async () => {
          throw new Error('Upstream failed at https://secret-rpc.internal:8899/?api-key=TOP_SECRET_KEY from 10.24.0.99:443')
        },
      },
    },
  )

  assert.equal(res.status, 503)
  assert.equal(res.body.ok, false)
  const serialized = JSON.stringify(res.body)
  assert.ok(!serialized.includes('secret-rpc.internal'), 'must not leak upstream URL')
  assert.ok(!serialized.includes('TOP_SECRET_KEY'), 'must not leak query secrets')
  assert.ok(!serialized.includes('10.24.0.99'), 'must not leak internal IP')
  assert.ok(!serialized.includes('handleLpRebalance'), 'must not leak stack trace')
})

test('catalog.ts compatibility: accepts wallet/rangeWidthBps/lowerTick/upperTick and ctx.services', async () => {
  const res = await lpRebalanceEndpoint.handler(
    {
      wallet: OWNER,
      pool: POOL,
      position: POSITION,
      mintA: SOL_MINT,
      mintB: USDC_MINT,
      rangeWidthBps: 500,
      lowerTick: -2000,
      upperTick: 2000,
      mode: 'plan',
      currentBalances: { amountARaw: '1000000000', amountBRaw: '0', decimalsA: 9, decimalsB: 6, spotPrice: 150 },
    },
    {
      services: {
        composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
        poolStats: async () => null as any,
      },
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.programId, LP_ZAP_DECLARED_PROGRAM_ID)
  assert.equal(res.body.feeBps, 1)
  assert.equal(res.body.txBase64, null)
  assert.ok(res.body.plan && typeof res.body.plan === 'object')
  assert.equal((res.body.rebalancePlan as any).newRange.rangeWidthPct, 5)
  assert.equal((res.body.rebalancePlan as any).newRange.tickLower, -2000)
  assert.equal((res.body.rebalancePlan as any).newRange.tickUpper, 2000)
})
