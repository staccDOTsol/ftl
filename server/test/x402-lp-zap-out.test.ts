import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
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
import { decodeV1 } from '../src/solana/transaction-v1.ts'
import { SOL_MINT, type RawInstruction, type ZapRouter } from '../src/solana/zap.ts'
import lpZapOutDefault, {
  LP_ZAP_OUT_PRICE_USDC_MICRO,
  USDC_MINT,
  endpoint as lpZapOutAlias,
  lpZapOutEndpoint,
  type X402HandlerContext,
} from '../src/x402/endpoints/lp-zap-out.ts'

const OWNER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'
const POSITION = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'
const TOKEN_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
const OTHER_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'
const VENUE_PROG = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
const BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi'
const COMPOSER = LP_ZAP_DECLARED_PROGRAM_ID

const u64 = (v: bigint): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(v)
  return b
}

function makeV0Tx(payer: string, ixs: TransactionInstruction[]): string {
  const msg = new TransactionMessage({
    payerKey: new PublicKey(payer),
    recentBlockhash: BLOCKHASH,
    instructions: ixs,
  }).compileToV0Message()
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64')
}

function makeSwapIx(programId: string, payer: string, amountIn: bigint, minOut: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [{ pubkey: new PublicKey(payer), isSigner: true, isWritable: true }],
    data: Buffer.concat([Buffer.from([9]), u64(amountIn), u64(minOut), Buffer.from([7])]),
  })
}

function makeRemoveIx(programId: string, payer: string): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [
      { pubkey: new PublicKey(payer), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(POOL), isSigner: false, isWritable: true },
    ],
    data: Buffer.from([5, 5, 5, 5, 1, 2, 3, 4]),
  })
}

function makeRawIx(ix: TransactionInstruction): RawInstruction {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(ix.data).toString('base64'),
  }
}

function makeMockRpcFetch(opts: { simOk?: boolean; simErr?: unknown; cu?: number } = {}): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    let result: unknown
    if (req.method === 'getAccountInfo') {
      result = {
        context: { slot: 310_000_000 },
        value: {
          owner: TOKEN_PROGRAM_ID.toBase58(),
          lamports: 1_461_600,
          data: ['', 'base64'],
          executable: false,
        },
      }
    } else if (req.method === 'getLatestBlockhash') {
      result = {
        context: { slot: 310_000_000 },
        value: { blockhash: BLOCKHASH, lastValidBlockHeight: 310_000_150 },
      }
    } else if (req.method === 'simulateTransaction') {
      result = {
        context: { slot: 310_000_000 },
        value: {
          err: opts.simOk === false ? (opts.simErr ?? { InstructionError: [0, { Custom: 1 }] }) : null,
          logs: [`Program ${COMPOSER} invoke [1]`, `Program ${COMPOSER} success`],
          unitsConsumed: opts.cu ?? 184_220,
        },
      }
    } else {
      throw new Error(`Unexpected RPC method: ${req.method}`)
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id ?? 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

test('x402 endpoint descriptor & pay v0.30.0 schema compliance', () => {
  assert.equal(lpZapOutEndpoint, lpZapOutDefault)
  assert.equal(lpZapOutEndpoint, lpZapOutAlias)
  assert.equal(lpZapOutEndpoint.id, 'lp-zap-out')
  assert.equal(lpZapOutEndpoint.path, '/api/x402/lp-zap/out')
  assert.equal(lpZapOutEndpoint.method, 'POST')
  assert.equal(lpZapOutEndpoint.priceUsdcMicro, 500)
  assert.equal(lpZapOutEndpoint.priceUsdcMicro, LP_ZAP_OUT_PRICE_USDC_MICRO)
  assert.ok(lpZapOutEndpoint.priceUsdcMicro >= 100)

  // pay v0.30.0 summary constraints: 24..63 chars, leading action verb
  assert.ok(
    lpZapOutEndpoint.summary.length >= 24 && lpZapOutEndpoint.summary.length <= 63,
    `summary length ${lpZapOutEndpoint.summary.length} must be in [24, 63]`,
  )
  assert.match(lpZapOutEndpoint.summary, /^[A-Z][a-z]+ /, 'summary must begin with a capitalized action verb')
  assert.ok(lpZapOutEndpoint.description.length >= 40)
  assert.ok(Array.isArray(lpZapOutEndpoint.tags) && lpZapOutEndpoint.tags.length >= 3)
  assert.equal((lpZapOutEndpoint.inputSchema as any).type, 'object')
  assert.equal((lpZapOutEndpoint.outputSchema as any).type, 'object')
  assert.ok(lpZapOutEndpoint.inputExample.owner)
  assert.ok(lpZapOutEndpoint.outputExample.mode)
})

test('happy path: position-mode 1-tx atomic LP zap-out back to SOL (V0 + live sim)', async () => {
  const tokenCredit = 5_000_000n
  const solCredit = 500_000_000n
  const swapExpectedOut = 1_000_000_000n
  const swapMinOut = 985_000_000n

  const removeTx = makeV0Tx(OWNER, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    makeRemoveIx(VENUE_PROG, OWNER),
  ])
  const swapTx = makeV0Tx(OWNER, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    SystemProgram.transfer({ fromPubkey: new PublicKey(OWNER), toPubkey: new PublicKey(OWNER), lamports: 0 }),
    makeSwapIx(VENUE_PROG, OWNER, tokenCredit, swapMinOut),
  ])

  const router: ZapRouter = {
    async liquidityPositions() {
      return {
        positions: [
          {
            venue: 'raydium-cpmm',
            pool: POOL,
            position: POSITION,
            mintA: TOKEN_MINT,
            mintB: SOL_MINT,
            liquidity: '100000000',
            removalMode: 'liquidity',
          },
        ],
        errors: [],
      }
    },
    async liquidityQuote() {
      return {
        quoteId: 'q-remove-1',
        amounts: [
          { mint: TOKEN_MINT, direction: 'credit', expectedRaw: tokenCredit.toString(), decimals: 5 },
          { mint: SOL_MINT, direction: 'credit', expectedRaw: solCredit.toString(), decimals: 9 },
        ],
      }
    },
    async liquidityBuild() {
      return {
        transactions: [{ transaction: removeTx, lastValidBlockHeight: 310_000_100 }],
        quote: { quoteId: 'q-remove-1' },
        pool: POOL,
        position: POSITION,
      }
    },
    async quote(params) {
      assert.equal(params.get('inputMint'), TOKEN_MINT)
      assert.equal(params.get('outputMint'), SOL_MINT)
      assert.equal(params.get('amount'), tokenCredit.toString())
      return {
        inAmount: tokenCredit.toString(),
        outAmount: swapExpectedOut.toString(),
        otherAmountThreshold: swapMinOut.toString(),
      }
    },
    async buildSwap(req) {
      return {
        swapTransaction: swapTx,
        lastValidBlockHeight: 310_000_100,
        quoteResponse: req.quoteResponse,
      }
    },
  }

  const ctx: X402HandlerContext = {
    rpcUrl: 'https://mock.rpc.local/',
    fetch: makeMockRpcFetch({ simOk: true, cu: 192_450 }),
    composerProgramId: COMPOSER,
    router,
    now: () => 1_797_142_000_000,
  }

  const res = await lpZapOutEndpoint.handler(
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, outputMint: 'SOL', slippageBps: 100 },
    ctx,
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'composed')
  assert.equal(res.body.direction, 'out')
  assert.equal(res.body.outputMint, SOL_MINT)
  assert.equal(res.body.outputSymbol, 'SOL')
  assert.equal(res.body.position, POSITION)

  const composer = res.body.composer as any
  assert.equal(composer.programId, COMPOSER)
  assert.equal(composer.feeBps, 1)
  assert.equal(composer.feeRecipient, FEE_RECIPIENT.toBase58())
  assert.equal(composer.stepsCount, 2)
  assert.equal(composer.patchedLegs, 1)

  const quote = res.body.quote as any
  // 1 bp of 1_000_000_000 = 100_000; net swap = 999_900_000; + 500_000_000 direct SOL = 1_499_900_000
  assert.equal(quote.composerFeeRaw, '100000')
  assert.equal(quote.directOutputRaw, '500000000')
  assert.equal(quote.expectedOutputRaw, '1499900000')
  assert.equal(quote.expectedOutputUi, '1.4999')
  assert.equal(quote.swapLegs.length, 1)
  assert.equal(quote.swapLegs[0].deltaPatched, true)

  const sim = res.body.simulation as any
  assert.equal(sim.ok, true)
  assert.equal(sim.unitsConsumed, 192_450)

  // Decode actual V0 transaction bytes & verify compose payload structure!
  const tx = VersionedTransaction.deserialize(Buffer.from(String(res.body.transaction), 'base64'))
  const msg = TransactionMessage.decompile(tx.message)
  const composeIx = msg.instructions.find(ix => ix.programId.toBase58() === COMPOSER)
  assert.ok(composeIx, 'V0 tx must invoke mainnet lp-zap composer')
  const desc = decodeCompose(composeIx!.data)
  assert.equal(desc.steps.length, 2)
  assert.equal(desc.steps[0].fee, null, 'withdrawal step is not fee-charged')
  assert.equal(desc.steps[1].patches.length, 2, 'swap step patches both amountIn and minOut from step 0')
  assert.equal(desc.steps[1].patches[0].mode, 0)
  assert.equal(desc.steps[1].patches[0].fromStep, 0)
  assert.equal(desc.steps[1].patches[1].mode, 1)
  assert.equal(desc.steps[1].patches[1].fromStep, 0)
  assert.ok(desc.steps[1].fee, 'swap leg charges 1 bp composer fee on output ATA')
})

test('happy path: 2-leg atomic LP zap-out back to USDC with partial removeBps (50%) and V1 tx', async () => {
  const tokenCredit = 8_000_000n
  const solCredit = 400_000_000n
  const usdcFromToken = 40_000_000n
  const usdcFromTokenMin = 39_600_000n
  const usdcFromSol = 60_000_000n
  const usdcFromSolMin = 59_400_000n

  let capturedIntent: any = null

  const removeTx = makeV0Tx(OWNER, [makeRemoveIx(VENUE_PROG, OWNER)])
  const swapTokenTx = makeV0Tx(OWNER, [makeSwapIx(VENUE_PROG, OWNER, tokenCredit, usdcFromTokenMin)])
  const swapSolTx = makeV0Tx(OWNER, [makeSwapIx(VENUE_PROG, OWNER, solCredit, usdcFromSolMin)])

  const router: ZapRouter = {
    async liquidityPositions() {
      return {
        positions: [
          {
            venue: 'raydium-clmm',
            pool: POOL,
            position: POSITION,
            mintA: TOKEN_MINT,
            mintB: SOL_MINT,
            liquidity: '200000000',
            removalMode: 'liquidity',
          },
        ],
        errors: [],
      }
    },
    async liquidityQuote(intent: any) {
      capturedIntent = intent
      return {
        quoteId: 'q-remove-2',
        amounts: [
          { mint: TOKEN_MINT, direction: 'credit', expectedRaw: tokenCredit.toString(), decimals: 5 },
          { mint: SOL_MINT, direction: 'credit', expectedRaw: solCredit.toString(), decimals: 9 },
        ],
      }
    },
    async liquidityBuild() {
      return {
        transactions: [{ transaction: removeTx, lastValidBlockHeight: 310_000_100 }],
        quote: { quoteId: 'q-remove-2' },
        pool: POOL,
        position: POSITION,
      }
    },
    async quote(params) {
      assert.equal(params.get('outputMint'), USDC_MINT)
      if (params.get('inputMint') === TOKEN_MINT) {
        return {
          inAmount: tokenCredit.toString(),
          outAmount: usdcFromToken.toString(),
          otherAmountThreshold: usdcFromTokenMin.toString(),
        }
      }
      return {
        inAmount: solCredit.toString(),
        outAmount: usdcFromSol.toString(),
        otherAmountThreshold: usdcFromSolMin.toString(),
      }
    },
    async buildSwap(req) {
      const tx = req.quoteResponse.inAmount === tokenCredit.toString() ? swapTokenTx : swapSolTx
      return { swapTransaction: tx, lastValidBlockHeight: 310_000_100, quoteResponse: req.quoteResponse }
    },
  }

  const res = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      venue: 'raydium-clmm',
      pool: POOL,
      outputMint: 'USDC',
      removeBps: 5000,
      slippageBps: 100,
      transactionVersion: '1',
    },
    {
      rpcUrl: 'https://mock.rpc.local/',
      fetch: makeMockRpcFetch({ simOk: true, cu: 265_000 }),
      composerProgramId: COMPOSER,
      router,
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'composed')
  assert.equal(res.body.outputMint, USDC_MINT)
  assert.equal(res.body.outputSymbol, 'USDC')
  assert.equal(capturedIntent.liquidity, '100000000', 'removeBps=5000 scales liquidity by 50%')
  assert.equal(capturedIntent.parameters.wrapSol, false, 'keeps WSOL wrapped for atomic swap to USDC')

  const composer = res.body.composer as any
  assert.equal(composer.stepsCount, 3, '1 withdraw step + 2 swap legs')
  assert.equal(composer.patchedLegs, 2)

  // Verify V1 wire decodes cleanly and inner compose instruction has 3 steps
  const v1Wire = Buffer.from(String(res.body.transaction), 'base64')
  assert.equal(v1Wire[0], 0x81, 'V1 transaction magic byte')
  const v1 = decodeV1(v1Wire, { requireResources: true })
  const composeV1Ix = v1.ixs.find(ix => new PublicKey(v1.keys[ix.prog]).toBase58() === COMPOSER)
  assert.ok(composeV1Ix)
  const desc = decodeCompose(composeV1Ix!.data)
  assert.equal(desc.steps.length, 3)
  assert.ok(desc.steps[1].fee && desc.steps[2].fee, 'both swap legs charge 1 bp fee to USDC fee ATA')
  const usdcAta = getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), new PublicKey(OWNER)).toBase58()
  assert.ok((composer.watchedAccounts as string[]).includes(usdcAta))

  const quote = res.body.quote as any
  // Total gross USDC = 100_000_000 (100 USDC); 1 bp fee = 4_000 + 6_000 = 10_000; net = 99_990_000 = 99.99 USDC
  assert.equal(quote.composerFeeRaw, '10000')
  assert.equal(quote.expectedOutputRaw, '99990000')
  assert.equal(quote.expectedOutputUi, '99.99')
})

test('happy path: direct pre-built instruction mode composes without router', async () => {
  const amountIn = 12_000_000n
  const minOut = 3_000_000n
  const res = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      outputMint: USDC_MINT,
      removeInstructions: [makeRawIx(makeRemoveIx(VENUE_PROG, OWNER))],
      swapLegs: [
        {
          inputMint: TOKEN_MINT,
          amountIn: amountIn.toString(),
          minOut: minOut.toString(),
          instructions: [makeRawIx(makeSwapIx(VENUE_PROG, OWNER, amountIn, minOut))],
        },
      ],
    },
    {
      rpcUrl: 'https://mock.rpc.local/',
      fetch: makeMockRpcFetch({ simOk: true, cu: 145_000 }),
      composerProgramId: COMPOSER,
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'composed')
  assert.equal(res.body.outputMint, USDC_MINT)
  assert.equal((res.body.composer as any).stepsCount, 2)
  assert.equal((res.body.simulation as any).ok, true)
})

test('sequential fallback: nested composed swap returns 200 sequential-fallback instead of nesting lp-zap', async () => {
  const removeTx = makeV0Tx(OWNER, [makeRemoveIx(VENUE_PROG, OWNER)])
  const swapTx = makeV0Tx(OWNER, [makeSwapIx(VENUE_PROG, OWNER, 5_000_000n, 900_000n)])

  const router: ZapRouter = {
    async liquidityPositions() {
      return {
        positions: [
          {
            venue: 'meteora-dlmm',
            pool: POOL,
            position: POSITION,
            mintA: TOKEN_MINT,
            mintB: SOL_MINT,
            removalMode: 'percentage',
          },
        ],
        errors: [],
      }
    },
    async liquidityQuote() {
      return {
        quoteId: 'q-rm',
        amounts: [{ mint: TOKEN_MINT, direction: 'credit', expectedRaw: '5000000', decimals: 5 }],
      }
    },
    async liquidityBuild() {
      return {
        transactions: [{ transaction: removeTx, lastValidBlockHeight: 310_000_100 }],
        quote: { quoteId: 'q-rm' },
      }
    },
    async quote() {
      return { inAmount: '5000000', outAmount: '1000000', otherAmountThreshold: '900000' }
    },
    async buildSwap(req) {
      return {
        composed: true,
        swapTransaction: swapTx,
        lastValidBlockHeight: 310_000_100,
        quoteResponse: req.quoteResponse,
      }
    },
  }

  const res = await lpZapOutEndpoint.handler(
    { owner: OWNER, venue: 'meteora-dlmm', pool: POOL, outputMint: 'SOL' },
    { rpcUrl: 'https://mock.rpc.local/', fetch: makeMockRpcFetch(), composerProgramId: COMPOSER, router },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'sequential-fallback')
  assert.match(String(res.body.fallbackReason), /nesting lp-zap/i)
  assert.equal((res.body.transactions as any[]).length, 2)
  assert.equal((res.body.quote as any).composerFeeRaw, '0')
})

test('adversarial validation: rejects self-compose of ETZVHjJs... with HTTP 400 across all fields', async () => {
  const ctx: X402HandlerContext = {
    rpcUrl: 'https://mock.rpc.local/',
    fetch: makeMockRpcFetch(),
    composerProgramId: COMPOSER,
  }

  const probes: Record<string, unknown>[] = [
    // Explicit programId probe
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, programId: COMPOSER },
    // Composer passed as owner / pool / position / mint / outputMint
    { owner: COMPOSER, venue: 'raydium-cpmm', pool: POOL },
    { owner: OWNER, venue: 'raydium-cpmm', pool: COMPOSER },
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, position: COMPOSER },
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, mint: COMPOSER },
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, outputMint: COMPOSER },
    // Generic instructions[] / steps[] self-compose probe
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, instructions: [{ programId: COMPOSER }] },
    { owner: OWNER, venue: 'raydium-cpmm', pool: POOL, steps: [{ action: { programId: COMPOSER } }] },
    // Direct mode removeInstructions self-compose as programId
    {
      owner: OWNER,
      removeInstructions: [{ programId: COMPOSER, keys: [], data: 'AQID' }],
    },
    // Direct mode removeInstructions self-compose smuggled in account keys
    {
      owner: OWNER,
      removeInstructions: [
        {
          programId: VENUE_PROG,
          keys: [{ pubkey: COMPOSER, isSigner: false, isWritable: false }],
          data: 'AQID',
        },
      ],
    },
    // Direct mode swapLegs self-compose
    {
      owner: OWNER,
      removeInstructions: [makeRawIx(makeRemoveIx(VENUE_PROG, OWNER))],
      swapLegs: [
        {
          inputMint: TOKEN_MINT,
          amountIn: '1000',
          minOut: '500',
          instructions: [{ programId: COMPOSER, keys: [], data: 'AQID' }],
        },
      ],
    },
  ]

  for (const probe of probes) {
    const res = await lpZapOutEndpoint.handler(probe, ctx)
    assert.equal(res.status, 400, `Expected 400 for self-compose probe: ${JSON.stringify(probe)}`)
    assert.equal(res.body.code, 'SELF_COMPOSE_DISALLOWED')
    assert.match(String(res.body.error), /Self-composition of lp-zap program is disallowed/i)
  }
})

test('adversarial validation: rejects invalid pubkeys, step/account/data overflows, extra signers, and malformed bodies', async () => {
  const ctx: X402HandlerContext = {
    rpcUrl: 'https://mock.rpc.local/',
    fetch: makeMockRpcFetch(),
    composerProgramId: COMPOSER,
  }

  // Non-object body
  assert.equal((await lpZapOutEndpoint.handler(null as any, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler([] as any, ctx)).status, 400)

  // Invalid pubkeys
  assert.equal((await lpZapOutEndpoint.handler({ owner: 'not-a-pubkey', venue: 'orca', pool: POOL }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: 'bad-pool' }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, outputMint: 'bad-mint' }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, outputMint: OTHER_MINT }, ctx)).status, 400)

  // Invalid numeric bounds
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, slippageBps: 1001 }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, slippageBps: -1 }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, removeBps: 0 }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, removeBps: 10_001 }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, computeUnitLimit: 9_999_999 }, ctx)).status, 400)
  assert.equal((await lpZapOutEndpoint.handler({ owner: OWNER, venue: 'orca', pool: POOL, transactionVersion: '2' }, ctx)).status, 400)

  // > 8 steps rejected
  const oneRemove = makeRawIx(makeRemoveIx(VENUE_PROG, OWNER))
  const tooManyRem = await lpZapOutEndpoint.handler(
    { owner: OWNER, removeInstructions: Array.from({ length: 9 }, () => oneRemove) },
    ctx,
  )
  assert.equal(tooManyRem.status, 400)
  assert.equal(tooManyRem.body.code, 'TOO_MANY_STEPS')

  // 7 remove + 2 swap legs = 9 > 8 steps rejected
  const oneSwap = makeRawIx(makeSwapIx(VENUE_PROG, OWNER, 1000n, 500n))
  const combinedOverflow = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      removeInstructions: Array.from({ length: 7 }, () => oneRemove),
      swapLegs: [
        { inputMint: TOKEN_MINT, amountIn: '1000', minOut: '500', instructions: [oneSwap] },
        { inputMint: OTHER_MINT, amountIn: '1000', minOut: '500', instructions: [oneSwap] },
      ],
    },
    ctx,
  )
  assert.equal(combinedOverflow.status, 400)
  assert.equal(combinedOverflow.body.code, 'TOO_MANY_STEPS')

  // > 48 accounts per instruction rejected
  const tooManyAccts = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      removeInstructions: [
        {
          programId: VENUE_PROG,
          keys: Array.from({ length: 49 }, () => ({ pubkey: POOL, isSigner: false, isWritable: false })),
          data: 'AQID',
        },
      ],
    },
    ctx,
  )
  assert.equal(tooManyAccts.status, 400)
  assert.equal(tooManyAccts.body.code, 'TOO_MANY_ACCOUNTS')

  // > 1024 byte instruction data rejected
  const oversizedData = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      removeInstructions: [{ programId: VENUE_PROG, keys: [], data: Buffer.alloc(1025, 1).toString('base64') }],
    },
    ctx,
  )
  assert.equal(oversizedData.status, 400)
  assert.equal(oversizedData.body.code, 'STEP_DATA_TOO_LONG')

  // Unexpected extra signer rejected
  const extraSigner = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      removeInstructions: [
        {
          programId: VENUE_PROG,
          keys: [{ pubkey: POOL, isSigner: true, isWritable: false }],
          data: 'AQID',
        },
      ],
    },
    ctx,
  )
  assert.equal(extraSigner.status, 400)
  assert.equal(extraSigner.body.code, 'UNEXPECTED_SIGNER')

  // Unprovable direct swap returns 422 cleanly
  const unprovable = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      removeInstructions: [oneRemove],
      swapLegs: [
        {
          inputMint: TOKEN_MINT,
          amountIn: '999999',
          minOut: '888888',
          instructions: [{ programId: VENUE_PROG, keys: [], data: 'AQIDBA==' }],
        },
      ],
    },
    ctx,
  )
  assert.equal(unprovable.status, 422)
  assert.equal(unprovable.body.code, 'UNPROVABLE_ZAP_OUT')
})

test('error hygiene: never leaks upstream URLs, raw IPs, secrets, or stack traces', async () => {
  const leakyRouter: ZapRouter = {
    async liquidityPositions() {
      const err: any = new Error('Upstream failed at https://secret-rpc.internal:8899/?api-key=tok_supersecret123 from 10.42.99.7:8899')
      err.status = 400
      throw err
    },
    async liquidityQuote() { throw new Error('boom') },
    async liquidityBuild() { throw new Error('boom') },
    async quote() { throw new Error('boom') },
    async buildSwap() { throw new Error('boom') },
  }

  const res = await lpZapOutEndpoint.handler(
    { owner: OWNER, venue: 'orca', pool: POOL },
    { rpcUrl: 'https://mock.rpc.local/', fetch: makeMockRpcFetch(), router: leakyRouter },
  )

  assert.equal(res.status, 400)
  const serialized = JSON.stringify(res.body)
  assert.ok(!serialized.includes('secret-rpc.internal'), 'must redact upstream URL')
  assert.ok(!serialized.includes('tok_supersecret123'), 'must redact query key')
  assert.ok(!serialized.includes('10.42.99.7'), 'must redact raw IP')
  assert.ok(!serialized.includes('stack'), 'must not include stack trace')
})

test('paywall ctx.services compatibility and Bazaar header byte budget', async () => {
  const amountIn = 5_000_000n
  const minOut = 1_000_000n
  const res = await lpZapOutEndpoint.handler(
    {
      owner: OWNER,
      outputMint: 'SOL',
      removeInstructions: [makeRawIx(makeRemoveIx(VENUE_PROG, OWNER))],
      swapLegs: [
        {
          inputMint: TOKEN_MINT,
          amountIn: amountIn.toString(),
          minOut: minOut.toString(),
          instructions: [makeRawIx(makeSwapIx(VENUE_PROG, OWNER, amountIn, minOut))],
        },
      ],
    },
    {
      requestId: 'req-paywall-1',
      endpointId: 'lp-zap-out',
      path: '/api/x402/lp-zap/out',
      url: new URL('https://ftl.holosol.xyz/api/x402/lp-zap/out'),
      headers: { 'content-type': 'application/json' },
      payment: { authKind: 'fleet-bypass', tag: 'stacc', settledAt: new Date().toISOString() },
      services: {
        rpcUrl: 'https://mock.rpc.local/',
        fetch: makeMockRpcFetch({ simOk: true, cu: 150_000 }),
        composerProgramId: COMPOSER,
      },
    },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.mode, 'composed')
  assert.equal((res.body.simulation as any).ok, true)

  // Verify base64-encoded Bazaar metadata + schemas comfortably fit inside 12,288 B PAYMENT-REQUIRED cap
  const bazaarSample = Buffer.from(
    JSON.stringify({
      summary: lpZapOutEndpoint.summary,
      description: lpZapOutEndpoint.description,
      inputExample: lpZapOutEndpoint.inputExample,
      outputExample: lpZapOutEndpoint.outputExample,
      inputSchema: lpZapOutEndpoint.inputSchema,
      outputSchema: lpZapOutEndpoint.outputSchema,
    }),
  ).toString('base64')
  assert.ok(
    Buffer.byteLength(bazaarSample) < 10_000,
    `Bazaar payload base64 (${Buffer.byteLength(bazaarSample)} B) must stay well under 12,288 B cap`,
  )
})

