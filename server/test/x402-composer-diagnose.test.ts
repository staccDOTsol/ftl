import assert from 'node:assert/strict'
import { test } from 'node:test'
import bs58 from 'bs58'
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import composerDiagnoseDefault, {
  COMPOSER_DIAGNOSE_PATH,
  COMPOSER_DIAGNOSE_PRICE_USDC_MICRO,
  composerDiagnoseEndpoint,
  endpoint,
} from '../src/x402/endpoints/composer-diagnose.ts'
import { LP_ZAP_DECLARED_PROGRAM_ID, encodeCompose } from '../src/solana/compose.ts'

const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(11)).publicKey
const PAYER_STR = PAYER.toBase58()
const MINT_A = Keypair.fromSeed(new Uint8Array(32).fill(21)).publicKey
const MINT_A_STR = MINT_A.toBase58()
const OTHER_PROG = Keypair.fromSeed(new Uint8Array(32).fill(31)).publicKey.toBase58()
const PUMPFUN_PROG = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()
const VALID_SIG = bs58.encode(new Uint8Array(64).fill(9))

test('x402 descriptor complies with pay v0.30.0 schema, pricing, and summary rules', async () => {
  assert.equal(composerDiagnoseDefault, composerDiagnoseEndpoint)
  assert.equal(endpoint, composerDiagnoseEndpoint)
  assert.equal(endpoint.id, 'composer-diagnose')
  assert.equal(endpoint.path, COMPOSER_DIAGNOSE_PATH)
  assert.equal(endpoint.path, '/api/x402/composer/diagnose')
  assert.equal(endpoint.method, 'POST')
  assert.equal(endpoint.priceUsdcMicro, COMPOSER_DIAGNOSE_PRICE_USDC_MICRO)
  assert.equal(endpoint.priceUsdcMicro, 300)
  assert.ok(endpoint.priceUsdcMicro >= 100)
  assert.ok(endpoint.summary.length >= 24 && endpoint.summary.length <= 63, `summary length=${endpoint.summary.length}`)
  assert.match(endpoint.summary, /^[A-Z][a-z]+\s/, 'summary must start with a leading action verb')
  assert.ok(endpoint.description.length > 40)
  assert.ok(Array.isArray(endpoint.tags) && endpoint.tags.length >= 3)
  assert.equal(endpoint.inputSchema.type, 'object')
  assert.equal(endpoint.outputSchema.type, 'object')

  // inputExample executes cleanly and matches diagnosed slippage failure
  const res = await endpoint.handler(endpoint.inputExample, { rpcUrl: '' })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.verdict, 'diagnosed')
  assert.equal(res.body.category, 'slippage_exceeded')
  assert.equal((res.body.decodedError as any).name, 'SlippageToleranceExceeded')
  assert.equal((res.body.decodedError as any).code, 6001)
  assert.ok(Array.isArray(res.body.repairPlan) && (res.body.repairPlan as any[]).length >= 1)
})

test('decodes shipped Pump.fun IDL error code (6002 TooMuchSolRequired) into slippage repair plan', async () => {
  const res = await endpoint.handler({
    programId: PUMPFUN_PROG,
    error: { InstructionError: [1, { Custom: 6002 }] },
    slippageBps: 50,
  }, { rpcUrl: '' })

  assert.equal(res.status, 200)
  assert.equal(res.body.verdict, 'diagnosed')
  assert.equal(res.body.category, 'slippage_exceeded')
  assert.equal(res.body.retryable, true)
  const dec = res.body.decodedError as any
  assert.equal(dec.source, 'idl')
  assert.equal(dec.code, 6002)
  assert.equal(dec.hexCode, '0x1772')
  assert.equal(dec.name, 'TooMuchSolRequired')
  assert.equal(dec.programName, 'pumpfun')
  const plan = res.body.repairPlan as any[]
  assert.equal(plan[0].action, 'widen_slippage_and_requote')
  assert.equal(plan[0].patch.suggestedSlippageBps, 150)
})

test('diagnoses Compute Budget exhaustion from logs and computes concrete CU increase', async () => {
  const res = await endpoint.handler({
    error: { InstructionError: [0, 'ComputationalBudgetExceeded'] },
    logs: [
      `Program ${PUMPFUN_PROG} invoke [1]`,
      `Program ${PUMPFUN_PROG} consumed 200000 of 200000 compute units`,
      `Program ${PUMPFUN_PROG} failed: exceeded CUs meter at BPF instruction`,
    ],
  }, { rpcUrl: '' })

  assert.equal(res.status, 200)
  assert.equal(res.body.category, 'compute_budget_exceeded')
  assert.equal((res.body.computeUnits as any).consumed, 200_000)
  assert.equal((res.body.computeUnits as any).limit, 200_000)
  assert.equal((res.body.computeUnits as any).exhausted, true)
  const plan = res.body.repairPlan as any[]
  assert.equal(plan[0].action, 'increase_compute_units')
  assert.ok(plan[0].patch.computeUnitLimit >= 400_000)
})

test('diagnoses expired blockhash with refresh_blockhash repair plan', async () => {
  const res = await endpoint.handler({
    error: 'TransactionExpiredBlockheightExceededError: Blockhash not found',
  }, { rpcUrl: '' })

  assert.equal(res.status, 200)
  assert.equal(res.body.verdict, 'diagnosed')
  assert.equal(res.body.category, 'blockhash_expired')
  assert.equal(res.body.retryable, true)
  const plan = res.body.repairPlan as any[]
  assert.equal(plan[0].action, 'refresh_blockhash')
})

test('diagnoses signature via Holosol RPC: Anchor 3012 + Token-2022 missing ATA + low payer SOL', async () => {
  const expectedAta = getAssociatedTokenAddressSync(
    MINT_A,
    PAYER,
    true,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58()

  const fakeRpc: typeof fetch = (async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    if (req.method === 'getTransaction') {
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          slot: 410_000_000,
          blockTime: 1_770_000_000,
          transaction: {
            message: {
              accountKeys: [PAYER_STR, PUMPFUN_PROG],
              instructions: [{ programIdIndex: 1, accounts: [0], data: '1111' }],
            },
          },
          meta: {
            err: { InstructionError: [0, { Custom: 3012 }] },
            fee: 5000,
            computeUnitsConsumed: 31_400,
            logMessages: [
              `Program ${PUMPFUN_PROG} invoke [1]`,
              'Program log: AnchorError caused by account: user_token_account. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized.',
              `Program ${PUMPFUN_PROG} consumed 31400 of 200000 compute units`,
              `Program ${PUMPFUN_PROG} failed: custom program error: 0xbc4`,
            ],
            preTokenBalances: [{ mint: MINT_A_STR }],
            postTokenBalances: [],
          },
        },
      })
    }
    if (req.method === 'getMultipleAccounts') {
      const pubkeys: string[] = req.params[0]
      if (pubkeys[0] === PAYER_STR) {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            value: [
              { lamports: 1_000_000, owner: '11111111111111111111111111111111', data: ['', 'base64'] },
              { lamports: 1_461_600, owner: TOKEN_2022_PROGRAM_ID.toBase58(), data: ['', 'base64'] },
            ],
          },
        })
      }
      // Second call checks derived ATA -> null (missing!)
      assert.deepEqual(pubkeys, [expectedAta])
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: [null] } })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: null })
  }) as typeof fetch

  const res = await endpoint.handler({ signature: VALID_SIG }, { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc })
  assert.equal(res.status, 200)
  assert.equal(res.body.sourceMode, 'signature')
  assert.equal(res.body.rpcEnrichment, 'completed')
  assert.equal(res.body.verdict, 'diagnosed')
  assert.equal((res.body.decodedError as any).code, 3012)
  assert.equal((res.body.decodedError as any).accountName, 'user_token_account')
  const categories = res.body.categories as string[]
  assert.ok(categories.includes('missing_ata'))
  assert.ok(categories.includes('insufficient_sol'))
  const missingAtas = (res.body.accounts as any).missingAtas
  assert.equal(missingAtas.length, 1)
  assert.equal(missingAtas[0].ata, expectedAta)
  assert.equal(missingAtas[0].tokenProgram, TOKEN_2022_PROGRAM_ID.toBase58())
  const actions = (res.body.repairPlan as any[]).map(r => r.action)
  assert.ok(actions.includes('create_missing_ata'))
  assert.ok(actions.includes('fund_payer_sol'))
})

test('deserializes base64 V0 tx, simulates via RPC, and decodes SPL Token Custom(1) InsufficientFunds', async () => {
  const msg = new TransactionMessage({
    payerKey: PAYER,
    recentBlockhash: BLOCKHASH,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }),
      SystemProgram.transfer({ fromPubkey: PAYER, toPubkey: PAYER, lamports: 1000 }),
    ],
  }).compileToV0Message()
  const vtx = new VersionedTransaction(msg)
  const txBase64 = Buffer.from(vtx.serialize()).toString('base64')

  const fakeRpc: typeof fetch = (async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    if (req.method === 'simulateTransaction') {
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          value: {
            err: { InstructionError: [1, { Custom: 1 }] },
            unitsConsumed: 18_500,
            logs: [
              'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]',
              'Program log: Instruction: Transfer',
              'Program log: Error: insufficient funds',
              'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA consumed 4645 of 250000 compute units',
              'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1',
            ],
          },
        },
      })
    }
    if (req.method === 'getMultipleAccounts') {
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: { value: [{ lamports: 50_000_000, owner: '11111111111111111111111111111111', data: ['', 'base64'] }] },
      })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: null })
  }) as typeof fetch

  const res = await endpoint.handler({ transaction: txBase64 }, { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc })
  assert.equal(res.status, 200)
  assert.equal(res.body.sourceMode, 'simulation')
  assert.equal(res.body.category, 'insufficient_token_balance')
  assert.equal((res.body.decodedError as any).source, 'spl-token')
  assert.equal((res.body.decodedError as any).name, 'InsufficientFunds')
  assert.equal((res.body.transactionInfo as any).version, '0')
  assert.equal((res.body.computeUnits as any).limit, 250_000)
  assert.equal((res.body.repairPlan as any[])[0].action, 'reduce_amount_or_fund_token')
})

test('diagnoses System insufficient lamports shortfall and lp-zap DeltaCheckFailed from logs', async () => {
  const solRes = await endpoint.handler({
    logs: [
      'Program 11111111111111111111111111111111 invoke [1]',
      'Transfer: insufficient lamports 120000, need 2039280',
      'Program 11111111111111111111111111111111 failed: custom program error: 0x1',
    ],
  }, { rpcUrl: '' })
  assert.equal(solRes.status, 200)
  assert.equal(solRes.body.category, 'insufficient_sol')
  assert.equal((solRes.body.findings as any[])[0].evidence.deficitLamports, '1919280')

  const zapRes = await endpoint.handler({
    logs: [
      `Program ${LP_ZAP_DECLARED_PROGRAM_ID} invoke [1]`,
      `Program ${LP_ZAP_DECLARED_PROGRAM_ID} failed: custom program error: 0x2`,
    ],
  }, { rpcUrl: '' })
  assert.equal(zapRes.status, 200)
  assert.equal(zapRes.body.category, 'slippage_exceeded')
  assert.equal((zapRes.body.decodedError as any).source, 'lp-zap')
  assert.equal((zapRes.body.decodedError as any).name, 'DeltaCheckFailed')
})

test('returns verdict ok for succeeded signature and 404 when signature is missing on chain', async () => {
  const okRpc: typeof fetch = (async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    if (req.method === 'getTransaction') {
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          slot: 410_000_001,
          transaction: { message: { accountKeys: [PAYER_STR], instructions: [] } },
          meta: { err: null, fee: 5000, computeUnitsConsumed: 1200, logMessages: [] },
        },
      })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: [] } })
  }) as typeof fetch

  const okRes = await endpoint.handler({ signature: VALID_SIG, checkAccounts: false }, { rpcUrl: 'https://rpc.holosol.xyz/', fetch: okRpc })
  assert.equal(okRes.status, 200)
  assert.equal(okRes.body.verdict, 'ok')
  assert.equal(okRes.body.category, 'succeeded')
  assert.deepEqual(okRes.body.repairPlan, [])

  const missingRpc: typeof fetch = (async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    return Response.json({ jsonrpc: '2.0', id: req.id, result: null })
  }) as typeof fetch
  const notFound = await endpoint.handler({ signature: VALID_SIG }, { rpcUrl: 'https://rpc.holosol.xyz/', fetch: missingRpc })
  assert.equal(notFound.status, 404)
  assert.equal(notFound.body.code, 'TX_NOT_FOUND')
})

test('adversarial validation rejects bad pubkeys, self-compose (body, steps, and embedded tx), and oversized arrays', async () => {
  // Non-object & empty body
  assert.equal((await endpoint.handler(null as any, {})).status, 400)
  assert.equal((await endpoint.handler([] as any, {})).status, 400)
  assert.equal((await endpoint.handler({}, {})).status, 400)

  // Invalid pubkeys & signatures & tx bytes
  assert.equal((await endpoint.handler({ payer: 'not-a-pubkey', error: 'fail' }, {})).status, 400)
  assert.equal((await endpoint.handler({ programId: 'bad-key', error: 'fail' }, {})).status, 400)
  assert.equal((await endpoint.handler({ mints: ['bad-mint'], error: 'fail' }, {})).status, 400)
  assert.equal((await endpoint.handler({ signature: 'short' }, {})).status, 400)
  assert.equal((await endpoint.handler({ transaction: 'not-valid-tx!!!' }, {})).status, 400)
  assert.equal((await endpoint.handler({ slippageBps: -5, error: 'fail' }, {})).status, 400)
  assert.equal((await endpoint.handler({ computeUnitLimit: 9_999_999, error: 'fail' }, {})).status, 400)

  // Self-compose of lp-zap via top-level programId
  const sc1 = await endpoint.handler({ programId: LP_ZAP_DECLARED_PROGRAM_ID, error: 'fail' }, {})
  assert.equal(sc1.status, 400)
  assert.equal(sc1.body.code, 'SELF_COMPOSE_DISALLOWED')

  // Self-compose of lp-zap via instructions[]
  const sc2 = await endpoint.handler({
    payer: PAYER_STR,
    instructions: [{ programId: LP_ZAP_DECLARED_PROGRAM_ID, instruction: 'compose' }],
  }, {})
  assert.equal(sc2.status, 400)
  assert.equal(sc2.body.code, 'SELF_COMPOSE_DISALLOWED')

  // Self-compose embedded inside serialized V0 transaction compose payload
  const lpZapPk = new PublicKey(LP_ZAP_DECLARED_PROGRAM_ID)
  const selfComposeData = encodeCompose({
    watch: [],
    steps: [{ programIndex: 1, accounts: [0], data: Buffer.from([0]), patches: [], fee: null }],
    checks: [],
  })
  const selfComposeIx = new TransactionInstruction({
    programId: lpZapPk,
    keys: [
      { pubkey: PAYER, isSigner: true, isWritable: true },
      { pubkey: lpZapPk, isSigner: false, isWritable: false },
    ],
    data: selfComposeData,
  })
  const selfComposeMsg = new TransactionMessage({
    payerKey: PAYER,
    recentBlockhash: BLOCKHASH,
    instructions: [selfComposeIx],
  }).compileToV0Message()
  const selfComposeB64 = Buffer.from(new VersionedTransaction(selfComposeMsg).serialize()).toString('base64')
  const sc3 = await endpoint.handler({ transaction: selfComposeB64 }, { rpcUrl: '' })
  assert.equal(sc3.status, 400)
  assert.equal(sc3.body.code, 'SELF_COMPOSE_DISALLOWED')

  // Bounded array limits (> 8 steps, > 8 mints, > 256 logs)
  const tooManySteps = await endpoint.handler({
    payer: PAYER_STR,
    instructions: Array.from({ length: 9 }, () => ({ programId: OTHER_PROG, instruction: 'noop' })),
  }, {})
  assert.equal(tooManySteps.status, 400)
  assert.equal(tooManySteps.body.code, 'TOO_MANY_STEPS')

  const tooManyMints = await endpoint.handler({
    error: 'fail',
    mints: Array.from({ length: 9 }, () => MINT_A_STR),
  }, {})
  assert.equal(tooManyMints.status, 400)
  assert.equal(tooManyMints.body.code, 'TOO_MANY_MINTS')

  const tooManyLogs = await endpoint.handler({
    logs: Array.from({ length: 257 }, () => 'Program log: line'),
  }, {})
  assert.equal(tooManyLogs.status, 400)
  assert.equal(tooManyLogs.body.code, 'TOO_MANY_LOGS')
})

test('upstream RPC errors return structured JSON without leaking secrets or stack traces', async () => {
  const leakingRpc: typeof fetch = (async () => {
    throw new Error('connect ECONNREFUSED https://rpc.example/?api-key=supersecret9999 Bearer tok_live_secret_abc')
  }) as typeof fetch

  const res = await endpoint.handler(
    { signature: VALID_SIG },
    { rpcUrl: 'https://rpc.example/?api-key=supersecret9999', fetch: leakingRpc },
  )
  assert.equal(res.status, 502)
  assert.equal(res.body.code, 'RPC_UPSTREAM_ERROR')
  const serialized = JSON.stringify(res.body)
  assert.equal(serialized.includes('supersecret9999'), false)
  assert.equal(serialized.includes('tok_live_secret_abc'), false)
  assert.equal(serialized.includes('at '), false)
})
