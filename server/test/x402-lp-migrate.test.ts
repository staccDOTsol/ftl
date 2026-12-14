import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token'
import {
  FEE_RECIPIENT,
  LP_ZAP_DECLARED_PROGRAM_ID,
  decodeCompose,
} from '../src/solana/compose.ts'
import { SOL_MINT } from '../src/solana/zap.ts'
import {
  LP_MIGRATE_PATH,
  LP_MIGRATE_PRICE_USDC_MICRO,
  SUPPORTED_MIGRATION_VENUES,
  handleLpMigrate,
  lpMigrateEndpoint,
  sanitizeErrorMessage,
  validateMigrateRequest,
  type X402HandlerContext,
} from '../src/x402/endpoints/lp-migrate.ts'

const OWNER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const OTHER_WALLET = '331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth'
const TOKEN_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const SRC_POOL = '4xp7kN4nVt19caq4kM629vL8vJEqpSFVdZAh27wvYPh8'
const DST_POOL = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'
const POS_NFT = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N'
const PUMPSWAP_PROG = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA'
const METEORA_DAMM_V2_PROG = 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG'
const ORCA_PROG = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const RAYDIUM_CLMM_PROG = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'
const SAROS_DLMM_PROG = '1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE'
const STABBLE_PROG = 'swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ'

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(v)
  return b
}

function encodeV0Wire(payer: string, instructions: TransactionInstruction[]): string {
  const msg = new TransactionMessage({
    payerKey: new PublicKey(payer),
    recentBlockhash: BLOCKHASH,
    instructions,
  }).compileToV0Message()
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64')
}

function makeMockRpc(opts: { simOk?: boolean; units?: number } = {}) {
  return async (method: string, params: unknown[]): Promise<any> => {
    if (method === 'getLatestBlockhash') {
      return { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 330_000_000 } }
    }
    if (method === 'getAccountInfo') {
      return { value: { owner: TOKEN_PROGRAM_ID.toBase58(), data: ['', 'base64'] } }
    }
    if (method === 'simulateTransaction') {
      return {
        value: {
          err: opts.simOk === false ? { InstructionError: [0, { Custom: 6001 }] } : null,
          unitsConsumed: opts.units ?? 245_000,
          logs: ['Program ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ invoke [1]', 'Program ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ success'],
        },
      }
    }
    throw new Error(`Unexpected RPC method ${method} (${JSON.stringify(params).slice(0, 40)})`)
  }
}

test('endpoint descriptor meets x402 v2 & pay v0.30.0 compliance requirements', () => {
  assert.equal(lpMigrateEndpoint.id, 'lp-migrate')
  assert.equal(lpMigrateEndpoint.path, LP_MIGRATE_PATH)
  assert.equal(lpMigrateEndpoint.path, '/api/x402/lp-zap/migrate')
  assert.equal(lpMigrateEndpoint.method, 'POST')
  assert.equal(lpMigrateEndpoint.priceUsdcMicro, LP_MIGRATE_PRICE_USDC_MICRO)
  assert.equal(lpMigrateEndpoint.priceUsdcMicro, 1000)
  assert.ok(lpMigrateEndpoint.priceUsdcMicro >= 100)

  // Summary: 24..63 chars with leading action verb
  assert.ok(
    lpMigrateEndpoint.summary.length >= 24 && lpMigrateEndpoint.summary.length <= 63,
    `summary length ${lpMigrateEndpoint.summary.length} must be in 24..63`,
  )
  assert.match(lpMigrateEndpoint.summary, /^[A-Z][a-z]+\s/, 'summary must begin with a leading action verb')
  assert.ok(SUPPORTED_MIGRATION_VENUES.length >= 37, `expected >= 37 DEX venues, got ${SUPPORTED_MIGRATION_VENUES.length}`)
  assert.ok(lpMigrateEndpoint.tags.includes('lp-migrate'))
  assert.equal((lpMigrateEndpoint.inputSchema as any).type, 'object')
  assert.equal((lpMigrateEndpoint.outputSchema as any).type, 'object')

  // inputExample must itself pass strict validation
  const validated = validateMigrateRequest(lpMigrateEndpoint.inputExample)
  assert.equal(validated.owner, lpMigrateEndpoint.inputExample.owner)
  assert.equal(validated.source.venue, 'pumpswap')
  assert.equal(validated.target.venue, 'meteora-damm-v2')
})

test('happy path: managed cross-venue atomic LP migration (pumpswap -> meteora-damm-v2) composes 1 V0 tx via ETZVHjJs... + sim', async () => {
  const withdrawToken = 995_000_000n
  const withdrawSol = 450_000_000n
  const liquidity = 6_965_000_000n
  const tokenLimit = 995_000_000n
  const solLimit = 450_000_000n

  const removeIx = new TransactionInstruction({
    programId: new PublicKey(PUMPSWAP_PROG),
    keys: [
      { pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(SRC_POOL), isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0x01, 0x02, 0x03, 0x04]), u64(1_000_000n)]),
  })
  const addIx = new TransactionInstruction({
    programId: new PublicKey(METEORA_DAMM_V2_PROG),
    keys: [
      { pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(DST_POOL), isSigner: false, isWritable: true },
    ],
    data: Buffer.concat([Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]), u64(liquidity), u64(tokenLimit), u64(solLimit)]),
  })

  const removeTxWire = encodeV0Wire(OWNER, [removeIx])
  const addTxWire = encodeV0Wire(OWNER, [addIx])
  const addQuotePayload = {
    quoteId: 'q-add-1',
    owner: OWNER,
    venue: 'meteora-damm-v2',
    operation: 'add',
    amounts: [
      { mint: TOKEN_MINT, direction: 'debit', expectedRaw: withdrawToken.toString(), limitRaw: tokenLimit.toString() },
      { mint: SOL_MINT, direction: 'debit', expectedRaw: withdrawSol.toString(), limitRaw: solLimit.toString() },
    ],
    details: { liquidity: liquidity.toString() },
    expiresAt: Date.now() + 60_000,
  }

  const ctx: X402HandlerContext = {
    rpc: makeMockRpc({ simOk: true, units: 268_420 }),
    now: () => 1_797_142_131_000,
    poolStats: async (venue, pool) => ({
      venue,
      pool,
      tvlUsd: venue === 'pumpswap' ? 120_000 : 850_000,
      volume24hUsd: venue === 'pumpswap' ? 80_000 : 1_200_000,
      fees24hUsd: venue === 'pumpswap' ? 200 : 3_600,
      feeRateBps: venue === 'pumpswap' ? 25 : 30,
      feeApr: venue === 'pumpswap' ? 60.8 : 154.6,
      rewardApr: null,
      totalApr: venue === 'pumpswap' ? 60.8 : 154.6,
      source: 'test-fixture',
      fetchedAt: 1_797_142_131_000,
    }),
    router: {
      liquidityPositions: async () => ({
        positions: [
          {
            venue: 'pumpswap',
            pool: SRC_POOL,
            position: POS_NFT,
            mintA: TOKEN_MINT,
            mintB: SOL_MINT,
            liquidity: '1000000',
          },
        ],
      }),
      liquidityQuote: async (intent: any) => {
        if (intent.operation === 'remove') {
          return {
            quoteId: 'q-remove-1',
            owner: OWNER,
            venue: 'pumpswap',
            operation: 'remove',
            amounts: [
              { mint: TOKEN_MINT, direction: 'credit', expectedRaw: withdrawToken.toString() },
              { mint: SOL_MINT, direction: 'credit', expectedRaw: withdrawSol.toString() },
            ],
            expiresAt: Date.now() + 60_000,
          }
        }
        return addQuotePayload
      },
      liquidityBuild: async (intent: any) => {
        if (intent.quoteId === 'q-remove-1') {
          return { transactions: [{ transaction: removeTxWire, lastValidBlockHeight: 330_000_000 }] }
        }
        return { transactions: [{ transaction: addTxWire, lastValidBlockHeight: 330_000_000 }], quote: addQuotePayload }
      },
      quote: async () => {
        throw new Error('rebalance swap should not be called for balanced withdrawal')
      },
      buildSwap: async () => {
        throw new Error('rebalance swap should not be called for balanced withdrawal')
      },
    },
  }

  const res = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    mintB: SOL_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'meteora-damm-v2', pool: DST_POOL },
    slippageBps: 100,
    rebalanceSwap: true,
    transactionVersion: '0',
    simulate: true,
  }, ctx)

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'composed')
  assert.deepEqual((res.body.plan as any).stages, ['withdraw', 'deposit'])
  assert.equal((res.body.plan as any).stepCount, 2)
  assert.equal((res.body.plan as any).rebalanceIncluded, false)
  assert.equal((res.body.yieldComparison as any).aprDeltaPct, 93.8)
  assert.equal((res.body.yieldComparison as any).feeRateDeltaBps, 5)
  assert.equal((res.body.simulation as any).ok, true)
  assert.equal((res.body.simulation as any).unitsConsumed, 268_420)
  assert.equal((res.body.disclosure as any).composerProgramId, LP_ZAP_DECLARED_PROGRAM_ID)
  assert.equal((res.body.disclosure as any).composerFeeBps, 1)
  assert.equal((res.body.disclosure as any).composerFeeRecipient, FEE_RECIPIENT.toBase58())

  // Deserialize composed V0 transaction and inspect lp-zap payload byte-for-byte
  const txBase64 = (res.body.transaction as any).base64 as string
  const tx = VersionedTransaction.deserialize(Buffer.from(txBase64, 'base64'))
  const msg = TransactionMessage.decompile(tx.message)
  const composeIx = msg.instructions.find(ix => ix.programId.toBase58() === LP_ZAP_DECLARED_PROGRAM_ID)
  assert.ok(composeIx, 'V0 tx must contain lp-zap compose instruction')
  const desc = decodeCompose(composeIx!.data)
  assert.equal(desc.steps.length, 2)
  assert.ok(desc.steps[0].fee, 'withdraw step charges 1 bp composer fee in kind')
  assert.equal(desc.steps[1].patches.length, 3, 'deposit step patches liquidity + token bound + sol bound')
  assert.equal(desc.steps[1].patches[0].fromStep, 0)
})

test('happy path: cross-venue migration with single-sided CLMM withdrawal auto-inserts delta-patched rebalance swap (3 steps)', async () => {
  const withdrawnToken = 1_000_000_000n
  const swapIn = 500_000_000n
  const swapOut = 250_000_000n
  const swapMinOut = 247_500_000n
  const postSwapToken = withdrawnToken - swapIn
  const postSwapSol = swapOut - 25_000n // after 1 bp fee
  const liquidity = 3_500_000_000n

  const removeIx = new TransactionInstruction({
    programId: new PublicKey(RAYDIUM_CLMM_PROG),
    keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
    data: Buffer.concat([Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), u64(9_999n)]),
  })
  const swapIx = new TransactionInstruction({
    programId: new PublicKey(PUMPSWAP_PROG),
    keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
    data: Buffer.concat([Buffer.from([9]), u64(swapIn), u64(swapMinOut), Buffer.from([7])]),
  })
  const addIx = new TransactionInstruction({
    programId: new PublicKey(ORCA_PROG),
    keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
    data: Buffer.concat([Buffer.from([8]), u64(liquidity), u64(postSwapToken), u64(postSwapSol)]),
  })

  const addQuotePayload = {
    quoteId: 'q-add-orca',
    owner: OWNER,
    venue: 'orca',
    operation: 'add',
    amounts: [
      { mint: TOKEN_MINT, direction: 'debit', expectedRaw: postSwapToken.toString(), limitRaw: postSwapToken.toString() },
      { mint: SOL_MINT, direction: 'debit', expectedRaw: postSwapSol.toString(), limitRaw: postSwapSol.toString() },
    ],
    details: { liquidity: liquidity.toString() },
    expiresAt: Date.now() + 60_000,
  }

  const ctx: X402HandlerContext = {
    rpc: makeMockRpc({ simOk: true, units: 392_000 }),
    router: {
      liquidityPositions: async () => ({
        positions: [{ venue: 'raydium-clmm', pool: SRC_POOL, position: POS_NFT, mintA: TOKEN_MINT, mintB: SOL_MINT, liquidity: '500000' }],
      }),
      liquidityQuote: async (intent: any) => {
        if (intent.operation === 'remove') {
          return {
            quoteId: 'q-rem-clmm',
            owner: OWNER,
            venue: 'raydium-clmm',
            operation: 'remove',
            amounts: [
              { mint: TOKEN_MINT, direction: 'credit', expectedRaw: withdrawnToken.toString() },
              { mint: SOL_MINT, direction: 'credit', expectedRaw: '0' },
            ],
            expiresAt: Date.now() + 60_000,
          }
        }
        return addQuotePayload
      },
      liquidityBuild: async (intent: any) => {
        if (intent.quoteId === 'q-rem-clmm') {
          return { transactions: [{ transaction: encodeV0Wire(OWNER, [removeIx]), lastValidBlockHeight: 330_000_000 }] }
        }
        return { transactions: [{ transaction: encodeV0Wire(OWNER, [addIx]), lastValidBlockHeight: 330_000_000 }], quote: addQuotePayload }
      },
      quote: async (q) => ({
        inputMint: q.get('inputMint'),
        outputMint: q.get('outputMint'),
        inAmount: q.get('amount'),
        outAmount: swapOut.toString(),
        otherAmountThreshold: swapMinOut.toString(),
        slippageBps: 100,
        swapMode: 'ExactIn',
      }),
      buildSwap: async (b) => ({
        swapTransaction: encodeV0Wire(OWNER, [swapIx]),
        lastValidBlockHeight: 330_000_000,
        quoteResponse: b.quoteResponse,
      }),
    },
  }

  const res = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    mintB: SOL_MINT,
    source: { venue: 'raydium-clmm', pool: SRC_POOL, position: POS_NFT },
    target: { venue: 'orca', pool: DST_POOL, rangeWidthPct: 50 },
    rebalanceSwap: true,
    slippageBps: 100,
  }, ctx)

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'composed')
  assert.deepEqual((res.body.plan as any).stages, ['withdraw', 'rebalance', 'deposit'])
  assert.equal((res.body.plan as any).rebalanceIncluded, true)
  assert.equal((res.body.plan as any).rebalance.inputMint, TOKEN_MINT)
  assert.equal((res.body.plan as any).rebalance.outputMint, SOL_MINT)

  const tx = VersionedTransaction.deserialize(Buffer.from((res.body.transaction as any).base64, 'base64'))
  const composeIx = TransactionMessage.decompile(tx.message).instructions.find(ix => ix.programId.toBase58() === LP_ZAP_DECLARED_PROGRAM_ID)!
  const desc = decodeCompose(composeIx.data)
  assert.equal(desc.steps.length, 3)
  assert.equal(desc.steps[0].fee, null)
  assert.equal(desc.steps[1].patches.length, 2, 'rebalance swap patches amountIn + minOut from withdraw delta')
  assert.ok(desc.steps[1].fee, 'rebalance swap pays 1 bp composer fee on output')
  assert.ok(desc.steps[2].patches.length >= 2, 'target deposit patches from cumulative delta since step 0')
})

test('happy path: universal 37-DEX custom steps[] composes saros-dlmm -> stabble-stable with minOutA check', async () => {
  const tokenAta = getAssociatedTokenAddressSync(new PublicKey(TOKEN_MINT), new PublicKey(OWNER)).toBase58()
  const withdrawData = Buffer.concat([Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]), u64(100_000n)]).toString('base64')
  const depositData = Buffer.concat([Buffer.from([8, 7, 6, 5, 4, 3, 2, 1]), u64(0n)]).toString('base64')

  const res = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    mintB: USDC_MINT,
    source: { venue: 'saros-dlmm', pool: SRC_POOL },
    target: { venue: 'stabble-stable', pool: DST_POOL },
    minOutA: '1000',
    transactionVersion: '0',
    steps: [
      {
        stage: 'withdraw',
        programId: SAROS_DLMM_PROG,
        keys: [
          { pubkey: OWNER, isSigner: true, isWritable: true },
          { pubkey: SRC_POOL, isSigner: false, isWritable: true },
        ],
        data: withdrawData,
        fee: { watch: tokenAta, mint: TOKEN_MINT },
      },
      {
        stage: 'deposit',
        programId: STABBLE_PROG,
        keys: [
          { pubkey: OWNER, isSigner: true, isWritable: true },
          { pubkey: DST_POOL, isSigner: false, isWritable: true },
        ],
        data: depositData,
        patches: [{ dataOffset: 8, watch: tokenAta, fromStep: 0, mode: 0 }],
      },
    ],
  }, { rpc: makeMockRpc({ simOk: true }) })

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'composed')
  assert.equal((res.body.plan as any).customSteps, true)
  assert.deepEqual((res.body.plan as any).stages, ['withdraw', 'deposit'])

  const tx = VersionedTransaction.deserialize(Buffer.from((res.body.transaction as any).base64, 'base64'))
  const composeIx = TransactionMessage.decompile(tx.message).instructions.find(ix => ix.programId.toBase58() === LP_ZAP_DECLARED_PROGRAM_ID)!
  const desc = decodeCompose(composeIx.data)
  assert.equal(desc.steps.length, 2)
  assert.equal(desc.checks.length, 1)
  assert.equal(desc.checks[0].bound, 1000n)
})

test('honest fallback: unprovable deposit offsets fall back to sequential mode with explicit reason', async () => {
  const removeIx = new TransactionInstruction({
    programId: new PublicKey(PUMPSWAP_PROG),
    keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
    data: Buffer.from([1, 2, 3, 4]),
  })
  // Opaque deposit instruction whose bytes do not contain the quoted amounts
  const opaqueAddIx = new TransactionInstruction({
    programId: new PublicKey(ORCA_PROG),
    keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
    data: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  })
  const addQuotePayload = {
    quoteId: 'q-add-opaque',
    owner: OWNER,
    venue: 'orca',
    operation: 'add',
    amounts: [
      { mint: TOKEN_MINT, direction: 'debit', expectedRaw: '500000000', limitRaw: '500000000' },
      { mint: SOL_MINT, direction: 'debit', expectedRaw: '250000000', limitRaw: '250000000' },
    ],
    details: { liquidity: '999999999' },
    expiresAt: Date.now() + 60_000,
  }

  const res = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    mintB: SOL_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    rebalanceSwap: false,
  }, {
    rpc: makeMockRpc(),
    router: {
      liquidityPositions: async () => ({
        positions: [{ venue: 'pumpswap', pool: SRC_POOL, position: POS_NFT, mintA: TOKEN_MINT, mintB: SOL_MINT, liquidity: '100' }],
      }),
      liquidityQuote: async (intent: any) => intent.operation === 'remove'
        ? {
            quoteId: 'q-rem',
            owner: OWNER,
            venue: 'pumpswap',
            operation: 'remove',
            amounts: [
              { mint: TOKEN_MINT, direction: 'credit', expectedRaw: '500000000' },
              { mint: SOL_MINT, direction: 'credit', expectedRaw: '250000000' },
            ],
            expiresAt: Date.now() + 60_000,
          }
        : addQuotePayload,
      liquidityBuild: async (intent: any) => intent.quoteId === 'q-rem'
        ? { transactions: [{ transaction: encodeV0Wire(OWNER, [removeIx]), lastValidBlockHeight: 330_000_000 }] }
        : { transactions: [{ transaction: encodeV0Wire(OWNER, [opaqueAddIx]), lastValidBlockHeight: 330_000_000 }], quote: addQuotePayload },
      quote: async () => { throw new Error('unused') },
      buildSwap: async () => { throw new Error('unused') },
    },
  })

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'sequential')
  assert.equal(typeof res.body.composeFallbackReason, 'string')
  assert.equal((res.body.transactions as any[]).length, 2)
})

test('non-native 37-DEX venue without custom steps returns structured 422 with venue metadata', async () => {
  const res = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    mintB: SOL_MINT,
    source: { venue: 'saros-dlmm', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
  }, {})

  assert.equal(res.status, 422)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.code, 'VENUE_REQUIRES_CUSTOM_STEPS')
  assert.ok(Array.isArray((res.body.source as any).knownInstructions))
  assert.ok(((res.body.source as any).knownInstructions as string[]).length > 0)
})

test('adversarial: rejects invalid pubkeys, same-pool no-op, same-mint pair, and unknown venues with 400', async () => {
  const cases: { label: string; payload: any; code: string }[] = [
    { label: 'null body', payload: null, code: 'INVALID_REQUEST' },
    { label: 'array body', payload: [], code: 'INVALID_REQUEST' },
    {
      label: 'invalid owner pubkey',
      payload: { owner: 'not-a-pubkey', mintA: TOKEN_MINT, source: { venue: 'pumpswap', pool: SRC_POOL }, target: { venue: 'orca', pool: DST_POOL } },
      code: 'INVALID_PUBKEY',
    },
    {
      label: 'invalid source pool pubkey',
      payload: { owner: OWNER, mintA: TOKEN_MINT, source: { venue: 'pumpswap', pool: '0xdeadbeef' }, target: { venue: 'orca', pool: DST_POOL } },
      code: 'INVALID_PUBKEY',
    },
    {
      label: 'same mintA and mintB',
      payload: { owner: OWNER, mintA: SOL_MINT, mintB: SOL_MINT, source: { venue: 'pumpswap', pool: SRC_POOL }, target: { venue: 'orca', pool: DST_POOL } },
      code: 'INVALID_PAIR',
    },
    {
      label: 'same venue and same pool',
      payload: { owner: OWNER, mintA: TOKEN_MINT, source: { venue: 'orca', pool: SRC_POOL }, target: { venue: 'orca', pool: SRC_POOL } },
      code: 'SAME_POOL_MIGRATION',
    },
    {
      label: 'unsupported DEX venue',
      payload: { owner: OWNER, mintA: TOKEN_MINT, source: { venue: 'uniswap-v3', pool: SRC_POOL }, target: { venue: 'orca', pool: DST_POOL } },
      code: 'UNSUPPORTED_VENUE',
    },
    {
      label: 'slippage out of bounds',
      payload: { owner: OWNER, mintA: TOKEN_MINT, source: { venue: 'pumpswap', pool: SRC_POOL }, target: { venue: 'orca', pool: DST_POOL }, slippageBps: 5000 },
      code: 'INVALID_SLIPPAGE',
    },
    {
      label: 'removeBps out of bounds',
      payload: { owner: OWNER, mintA: TOKEN_MINT, source: { venue: 'pumpswap', pool: SRC_POOL, removeBps: 0 }, target: { venue: 'orca', pool: DST_POOL } },
      code: 'INVALID_REMOVE_BPS',
    },
    {
      label: 'prototype pollution in target.parameters',
      payload: { owner: OWNER, mintA: TOKEN_MINT, source: { venue: 'pumpswap', pool: SRC_POOL }, target: { venue: 'orca', pool: DST_POOL, parameters: JSON.parse('{"constructor":"pollute"}') } },
      code: 'INVALID_TARGET_PARAMS',
    },
  ]

  for (const c of cases) {
    const res = await handleLpMigrate(c.payload, {})
    assert.equal(res.status, 400, `${c.label}: expected 400, got ${res.status}`)
    assert.equal(res.body.ok, false, `${c.label}: expected ok=false`)
    assert.equal(res.body.code, c.code, `${c.label}: expected ${c.code}, got ${res.body.code}`)
  }
})

test('adversarial: strictly rejects self-compose of ETZVHjJs... across inputs, custom steps, and upstream router instructions', async () => {
  // 1. In source.pool
  const r1 = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: LP_ZAP_DECLARED_PROGRAM_ID },
    target: { venue: 'orca', pool: DST_POOL },
  }, {})
  assert.equal(r1.status, 400)
  assert.equal(r1.body.code, 'SELF_COMPOSE_FORBIDDEN')

  // 2. In custom steps[].programId
  const r2 = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    steps: [{
      programId: LP_ZAP_DECLARED_PROGRAM_ID,
      keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }],
      data: Buffer.from([0]).toString('base64'),
    }],
  }, {})
  assert.equal(r2.status, 400)
  assert.equal(r2.body.code, 'SELF_COMPOSE_FORBIDDEN')

  // 3. In custom steps[].keys[].pubkey
  const r3 = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    steps: [{
      programId: PUMPSWAP_PROG,
      keys: [{ pubkey: LP_ZAP_DECLARED_PROGRAM_ID, isSigner: false, isWritable: false }],
      data: Buffer.from([1, 2, 3]).toString('base64'),
    }],
  }, {})
  assert.equal(r3.status, 400)
  assert.equal(r3.body.code, 'SELF_COMPOSE_FORBIDDEN')

  // 4. Inside upstream router-returned withdraw instruction (defense in depth)
  const evilIx = new TransactionInstruction({
    programId: new PublicKey(LP_ZAP_DECLARED_PROGRAM_ID),
    keys: [{ pubkey: new PublicKey(OWNER), isSigner: true, isWritable: true }],
    data: Buffer.from([0]),
  })
  const r4 = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    mintB: SOL_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    rebalanceSwap: false,
  }, {
    rpc: makeMockRpc(),
    router: {
      liquidityPositions: async () => ({
        positions: [{ venue: 'pumpswap', pool: SRC_POOL, position: POS_NFT, mintA: TOKEN_MINT, mintB: SOL_MINT, liquidity: '100' }],
      }),
      liquidityQuote: async (intent: any) => ({
        quoteId: intent.operation === 'remove' ? 'q-r' : 'q-a',
        owner: OWNER,
        venue: intent.venue,
        operation: intent.operation,
        amounts: [
          { mint: TOKEN_MINT, direction: intent.operation === 'remove' ? 'credit' : 'debit', expectedRaw: '500' },
          { mint: SOL_MINT, direction: intent.operation === 'remove' ? 'credit' : 'debit', expectedRaw: '500' },
        ],
        expiresAt: Date.now() + 60_000,
      }),
      liquidityBuild: async () => ({
        transactions: [{ transaction: encodeV0Wire(OWNER, [evilIx]), lastValidBlockHeight: 330_000_000 }],
      }),
      quote: async () => { throw new Error('unused') },
      buildSwap: async () => { throw new Error('unused') },
    },
  })
  assert.equal(r4.status, 400)
  assert.equal(r4.body.code, 'SELF_COMPOSE_FORBIDDEN')
})

test('adversarial: bounds custom steps <= 8, rejects foreign signers, bad patches, and oversized payloads', async () => {
  const validStep = {
    programId: PUMPSWAP_PROG,
    keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }],
    data: Buffer.alloc(16, 1).toString('base64'),
  }

  // > 8 steps rejected
  const tooMany = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    steps: Array.from({ length: 9 }, () => validStep),
  }, {})
  assert.equal(tooMany.status, 400)
  assert.equal(tooMany.body.code, 'STEP_LIMIT_EXCEEDED')

  // Foreign signer rejected
  const foreignSigner = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    steps: [{
      programId: PUMPSWAP_PROG,
      keys: [{ pubkey: OTHER_WALLET, isSigner: true, isWritable: false }],
      data: Buffer.from([1, 2]).toString('base64'),
    }],
  }, {})
  assert.equal(foreignSigner.status, 400)
  assert.equal(foreignSigner.body.code, 'FOREIGN_SIGNER_FORBIDDEN')

  // Bad patch (fromStep >= idx)
  const badPatch = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    steps: [{
      ...validStep,
      patches: [{ dataOffset: 0, watch: SRC_POOL, fromStep: 0, mode: 0 }],
    }],
  }, {})
  assert.equal(badPatch.status, 400)
  assert.equal(badPatch.body.code, 'INVALID_PATCH')

  // Oversized data (> 1024 bytes)
  const hugeData = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
    steps: [{
      programId: PUMPSWAP_PROG,
      keys: [],
      data: Buffer.alloc(1025, 7).toString('base64'),
    }],
  }, {})
  assert.equal(hugeData.status, 400)
  assert.equal(hugeData.body.code, 'INVALID_INSTRUCTION_DATA')
})

test('security hygiene: never throws uncaught 500 and redacts URLs, Bearer tokens, IPs, and stack traces', async () => {
  const sanitized = sanitizeErrorMessage(
    'Failed calling https://rpc.secret.internal/v1?api_key=sk_live_12345 with Bearer eyJhbGciOi from 10.20.30.40:8899\n    at secretFn (/app/src/secret.ts:42:10)',
  )
  assert.ok(!sanitized.includes('secret.internal'))
  assert.ok(!sanitized.includes('sk_live_12345'))
  assert.ok(!sanitized.includes('eyJhbGciOi'))
  assert.ok(!sanitized.includes('10.20.30.40'))
  assert.ok(!sanitized.includes('secretFn'))

  const res = await handleLpMigrate({
    owner: OWNER,
    mintA: TOKEN_MINT,
    source: { venue: 'pumpswap', pool: SRC_POOL },
    target: { venue: 'orca', pool: DST_POOL },
  }, {
    router: {
      liquidityPositions: async () => {
        throw new Error('Upstream https://private-helius.example/?api-key=TOPSECRET failed Bearer SECRET_TOK at 192.168.1.50:8080\n    at internalStack (/root/keys.ts:1:1)')
      },
      liquidityQuote: async () => { throw new Error('unused') },
      liquidityBuild: async () => { throw new Error('unused') },
      quote: async () => { throw new Error('unused') },
      buildSwap: async () => { throw new Error('unused') },
    },
  })

  assert.equal(res.status, 503)
  assert.equal(res.body.ok, false)
  const serialized = JSON.stringify(res.body)
  assert.ok(!serialized.includes('TOPSECRET'))
  assert.ok(!serialized.includes('SECRET_TOK'))
  assert.ok(!serialized.includes('private-helius.example'))
  assert.ok(!serialized.includes('192.168.1.50'))
  assert.ok(!serialized.includes('/root/keys.ts'))
})

test('paywall integration: resolves rpc and services cleanly from ctx.services envelope', async () => {
  const tokenAta = getAssociatedTokenAddressSync(new PublicKey(TOKEN_MINT), new PublicKey(OWNER)).toBase58()
  const res = await lpMigrateEndpoint.handler(
    {
      owner: OWNER,
      mintA: TOKEN_MINT,
      mintB: SOL_MINT,
      source: { venue: 'saros-dlmm', pool: SRC_POOL },
      target: { venue: 'stabble-stable', pool: DST_POOL },
      steps: [
        {
          stage: 'withdraw',
          programId: SAROS_DLMM_PROG,
          keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }],
          data: Buffer.concat([Buffer.from([1, 2, 3, 4]), u64(50_000n)]).toString('base64'),
          fee: { watch: tokenAta, mint: TOKEN_MINT },
        },
        {
          stage: 'deposit',
          programId: STABBLE_PROG,
          keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }],
          data: Buffer.concat([Buffer.from([4, 3, 2, 1]), u64(0n)]).toString('base64'),
          patches: [{ dataOffset: 4, watch: tokenAta, fromStep: 0, mode: 0 }],
        },
      ],
    },
    {
      requestId: 'req-paywall-test',
      endpointId: 'lp-migrate',
      path: LP_MIGRATE_PATH,
      url: new URL(`https://ftl.holosol.xyz${LP_MIGRATE_PATH}`),
      headers: {},
      payment: { authKind: 'fleet-bypass', tag: 'stacc', settledAt: '2026-12-13T00:00:00Z' },
      services: {
        rpc: makeMockRpc({ simOk: true, units: 190_000 }),
        now: () => 1_797_142_200_000,
      },
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.mode, 'composed')
  assert.equal((res.body.simulation as any).unitsConsumed, 190_000)
})
