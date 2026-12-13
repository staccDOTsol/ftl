import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token'
import {
  FEE_RECIPIENT,
  LP_ZAP_DECLARED_PROGRAM_ID,
  decodeCompose,
  feeAta,
} from '../src/solana/compose.ts'
import composerBatchEndpoint, {
  COMPOSER_BATCH_PATH,
  COMPOSER_BATCH_PRICE_USDC_MICRO,
  SELF_COMPOSE_ERROR,
  endpoint,
  type X402HandlerContext,
} from '../src/x402/endpoints/composer-batch.ts'

const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(11)).publicKey.toBase58()
const OTHER_USER = Keypair.fromSeed(new Uint8Array(32).fill(12)).publicKey.toBase58()
const TARGET_PROGRAM = Keypair.fromSeed(new Uint8Array(32).fill(21)).publicKey.toBase58()
const CUSTOM_COMPOSER = Keypair.fromSeed(new Uint8Array(32).fill(22)).publicKey.toBase58()
const WATCH_A = Keypair.fromSeed(new Uint8Array(32).fill(31)).publicKey.toBase58()
const WATCH_B = Keypair.fromSeed(new Uint8Array(32).fill(32)).publicKey.toBase58()
const MINT_A = Keypair.fromSeed(new Uint8Array(32).fill(41)).publicKey.toBase58()
const MINT_B = Keypair.fromSeed(new Uint8Array(32).fill(42)).publicKey.toBase58()
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()
const LP_ZAP = LP_ZAP_DECLARED_PROGRAM_ID

function createMockRpc(opts: {
  simOk?: boolean
  simErr?: unknown
  unitsConsumed?: number
  failWith?: () => Promise<Response>
} = {}) {
  const calls: { method: string; params: unknown[] }[] = []
  const fetcher: typeof fetch = (async (_input: any, init?: RequestInit) => {
    if (opts.failWith) return opts.failWith()
    const req = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ method: req.method, params: req.params ?? [] })
    if (req.method === 'getLatestBlockhash') {
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 310_000_001 } },
      })
    }
    if (req.method === 'simulateTransaction') {
      const ok = opts.simOk ?? true
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          value: {
            err: ok ? null : (opts.simErr ?? { InstructionError: [1, { Custom: 6001 }] }),
            logs: [
              `Program ${LP_ZAP} invoke [1]`,
              ok ? `Program ${LP_ZAP} success` : `Program ${LP_ZAP} failed: custom program error: 0x1771`,
            ],
            unitsConsumed: opts.unitsConsumed ?? 21_500,
          },
        },
      })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: null } })
  }) as typeof fetch

  const ctx: X402HandlerContext = {
    rpcUrl: 'https://rpc.holosol.xyz/',
    fetch: fetcher,
    composerProgramId: LP_ZAP,
  }
  return { calls, ctx, fetcher }
}

function extractComposeInstruction(txBase64: string, composerProgramId = LP_ZAP) {
  const tx = VersionedTransaction.deserialize(Buffer.from(txBase64, 'base64'))
  const staticKeys = tx.message.staticAccountKeys.map(k => k.toBase58())
  const ix = tx.message.compiledInstructions.find(
    c => staticKeys[c.programIdIndex] === composerProgramId,
  )
  assert.ok(ix, `expected compiled instruction targeting ${composerProgramId}`)
  const outerKeys = ix.accountKeyIndexes.map(idx => staticKeys[idx])
  const decoded = decodeCompose(ix.data)
  return { tx, staticKeys, outerKeys, decoded, ix }
}

test('endpoint descriptor satisfies x402 v2 & pay v0.30.0 schema compliance', () => {
  assert.strictEqual(endpoint, composerBatchEndpoint)
  assert.equal(composerBatchEndpoint.id, 'composer-batch')
  assert.equal(composerBatchEndpoint.path, COMPOSER_BATCH_PATH)
  assert.equal(composerBatchEndpoint.path, '/api/x402/composer/batch')
  assert.equal(composerBatchEndpoint.method, 'POST')
  assert.equal(composerBatchEndpoint.priceUsdcMicro, COMPOSER_BATCH_PRICE_USDC_MICRO)
  assert.equal(composerBatchEndpoint.priceUsdcMicro, 400)
  assert.ok(composerBatchEndpoint.priceUsdcMicro >= 100, 'priceUsdcMicro must be >= 100')

  const { summary, description, tags, inputExample, outputExample, inputSchema, outputSchema } = composerBatchEndpoint
  assert.ok(summary.length >= 24 && summary.length <= 63, `summary length ${summary.length} must be in 24..63`)
  assert.match(summary, /^[A-Z][a-z]+ /, 'summary must begin with a leading action verb')
  assert.ok(!/[—–]|--/.test(summary), 'summary must not contain em/en dashes or double hyphens')
  assert.ok(description.length > 40)
  assert.ok(Array.isArray(tags) && tags.length >= 3)
  assert.ok(inputExample && typeof inputExample === 'object')
  assert.ok(outputExample && typeof outputExample === 'object')
  assert.equal(inputSchema.type, 'object')
  assert.equal(outputSchema.type, 'object')
  assert.deepEqual(inputSchema.required, ['payer', 'instructions'])
})

test('inputExample executes cleanly end-to-end with delta-patching, checks, and live simulation', async () => {
  const { calls, ctx } = createMockRpc()
  const beforeTs = Date.now()
  const res = await composerBatchEndpoint.handler(composerBatchEndpoint.inputExample, ctx)

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.composed, true)
  assert.equal(b.composerProgramId, LP_ZAP)
  assert.equal(b.composerFeeBps, 1)
  assert.equal(b.composerFeeRecipient, FEE_RECIPIENT.toBase58())
  assert.equal(b.blockhash, BLOCKHASH)
  assert.equal(b.lastValidBlockHeight, 310_000_001)
  assert.ok(b.builtAt >= beforeTs && b.builtAtMs === b.builtAt)
  assert.equal(b.expiresAtMs, b.builtAtMs + 60_000)
  assert.equal(b.composeSummary.stepCount, 2)
  assert.equal(b.composeSummary.patchCount, 1)
  assert.equal(b.composeSummary.checkCount, 1)
  assert.equal(b.composeSummary.beforeCount, 1)
  assert.equal(b.simulation.ok, true)
  assert.equal(b.simulation.unitsConsumed, 21_500)
  assert.deepEqual(calls.map(c => c.method), ['getLatestBlockhash', 'simulateTransaction'])

  const { decoded, outerKeys } = extractComposeInstruction(b.transaction)
  assert.equal(decoded.steps.length, 2)
  assert.equal(decoded.steps[0].patches.length, 0)
  assert.equal(decoded.steps[1].patches.length, 1)
  assert.equal(decoded.steps[1].patches[0].dataOffset, 4)
  assert.equal(decoded.steps[1].patches[0].fromStep, 0)
  assert.equal(decoded.steps[1].patches[0].mode, 0)
  assert.equal(decoded.checks.length, 1)
  assert.equal(decoded.checks[0].kind, 0)
  assert.equal(decoded.checks[0].bound, 1_000_000n)
  assert.equal(outerKeys[0], composerBatchEndpoint.inputExample.payer)
})

test('wraps 8 CPI steps with delta-patching modes 0..3, 1 bp SPL/Token-2022 fees, checks, and optional skip-sim', async () => {
  const { calls, ctx } = createMockRpc()
  const payload16 = Buffer.alloc(16, 0xaa).toString('base64')
  const payloadHex = '0102030405060708090a0b0c0d0e0f10'

  const res = await composerBatchEndpoint.handler(
    {
      payer: PAYER,
      instructions: [
        {
          programId: TARGET_PROGRAM,
          keys: [
            { pubkey: PAYER, isSigner: true, isWritable: true },
            { pubkey: WATCH_A, isSigner: false, isWritable: true },
          ],
          dataBase64: payload16,
          fee: { watch: WATCH_A, mint: MINT_A, tokenProgram: TOKEN_PROGRAM_ID.toBase58() },
        },
        {
          programId: TARGET_PROGRAM,
          keys: [
            { pubkey: PAYER, isSigner: true, isWritable: true },
            { pubkey: WATCH_B, isSigner: false, isWritable: true },
          ],
          dataHex: payloadHex,
          patches: [
            { dataOffset: 8, watch: WATCH_A, fromStep: 0, mode: 1, num: 99, den: 100 },
          ],
          fee: { watch: WATCH_B, mint: MINT_B, tokenProgram: TOKEN_2022_PROGRAM_ID.toBase58() },
        },
        {
          programId: TARGET_PROGRAM,
          keys: [{ pubkey: WATCH_A, isSigner: false, isWritable: true }],
          dataBase64: payload16,
          patches: [
            { dataOffset: 0, watch: WATCH_B, fromStep: 1, mode: 2, num: 1, den: 2, sub: '500' },
          ],
        },
        {
          programId: TARGET_PROGRAM,
          keys: [{ pubkey: WATCH_B, isSigner: false, isWritable: true }],
          dataBase64: payload16,
          patches: [
            { dataOffset: 4, watch: WATCH_A, fromStep: 0, mode: 3, num: 50_000 },
          ],
        },
        { programId: 'native', instruction: 'memo', args: { message: 'hop-5' } },
        { programId: 'native', instruction: 'memo', args: { message: 'hop-6' } },
        { programId: 'native', instruction: 'memo', args: { message: 'hop-7' } },
        { programId: 'native', instruction: 'memo', args: { message: 'hop-8' } },
      ],
      checks: [
        { watch: WATCH_A, kind: 'min', bound: '1000' },
        { watch: WATCH_B, kind: 'max', bound: '-10' },
      ],
      options: {
        simulate: false,
        computeUnitLimit: 1_200_000,
        priorityFeeMicroLamports: 25_000,
      },
    },
    ctx,
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.simulation, undefined)
  assert.deepEqual(calls.map(c => c.method), ['getLatestBlockhash'])
  assert.equal(b.composeSummary.stepCount, 8)
  assert.equal(b.composeSummary.patchCount, 3)
  assert.equal(b.composeSummary.feeHopCount, 2)
  assert.equal(b.composeSummary.checkCount, 2)

  const { decoded, outerKeys } = extractComposeInstruction(b.transaction)
  assert.equal(decoded.steps.length, 8)

  // Verify scaled patch mode 1
  assert.deepEqual(decoded.steps[1].patches[0], {
    dataOffset: 8,
    watchSlot: 0,
    fromStep: 0,
    mode: 1,
    num: 99,
    den: 100,
    sub: 0n,
  })
  // Verify mode 2 with sub
  assert.equal(decoded.steps[2].patches[0].mode, 2)
  assert.equal(decoded.steps[2].patches[0].sub, 500n)
  // Verify mode 3 cap
  assert.equal(decoded.steps[3].patches[0].mode, 3)
  assert.equal(decoded.steps[3].patches[0].num, 50_000)

  // Verify fee ATAs derived for both SPL Token and Token-2022
  const expectedFeeAtaA = feeAta(new PublicKey(MINT_A), TOKEN_PROGRAM_ID).toBase58()
  const expectedFeeAtaB = feeAta(new PublicKey(MINT_B), TOKEN_2022_PROGRAM_ID).toBase58()
  assert.equal(outerKeys[decoded.steps[0].fee!.feeAtaIndex], expectedFeeAtaA)
  assert.equal(outerKeys[decoded.steps[1].fee!.feeAtaIndex], expectedFeeAtaB)

  // Verify final min and max checks
  assert.equal(decoded.checks[0].kind, 0)
  assert.equal(decoded.checks[0].bound, 1000n)
  assert.equal(decoded.checks[1].kind, 1)
  assert.equal(decoded.checks[1].bound, -10n)
})

test('strictly rejects self-composition of ETZVHjJs... across every possible field with HTTP 400', async () => {
  const { calls, ctx } = createMockRpc()
  const data16 = Buffer.alloc(16, 1).toString('base64')

  const vectors: { name: string; body: Record<string, unknown>; customCtx?: X402HandlerContext }[] = [
    {
      name: 'instructions[0].programId',
      body: {
        payer: PAYER,
        instructions: [{ programId: LP_ZAP, instruction: 'compose', accounts: {} }],
      },
    },
    {
      name: 'instructions[0].keys[].pubkey',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          keys: [{ pubkey: LP_ZAP, isSigner: false, isWritable: false }],
          dataBase64: data16,
        }],
      },
    },
    {
      name: 'instructions[0].accounts.*',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          instruction: 'swap',
          accounts: { pool: LP_ZAP },
        }],
      },
    },
    {
      name: 'instructions[0].extraAccounts[].pubkey',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          dataBase64: data16,
          keys: [{ pubkey: PAYER, isSigner: true, isWritable: true }],
          extraAccounts: [{ pubkey: LP_ZAP, isSigner: false, isWritable: false }],
        }],
      },
    },
    {
      name: 'instructions[1].patches[].watch',
      body: {
        payer: PAYER,
        instructions: [
          { programId: 'native', instruction: 'memo', args: { message: 's0' } },
          {
            programId: TARGET_PROGRAM,
            dataBase64: data16,
            keys: [{ pubkey: PAYER, isSigner: true, isWritable: true }],
            patches: [{ dataOffset: 0, watch: LP_ZAP, fromStep: 0 }],
          },
        ],
      },
    },
    {
      name: 'instructions[0].fee.watch',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          dataBase64: data16,
          keys: [{ pubkey: PAYER, isSigner: true, isWritable: true }],
          fee: { watch: LP_ZAP, mint: MINT_A },
        }],
      },
    },
    {
      name: 'instructions[0].fee.mint',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          dataBase64: data16,
          keys: [{ pubkey: PAYER, isSigner: true, isWritable: true }],
          fee: { watch: WATCH_A, mint: LP_ZAP },
        }],
      },
    },
    {
      name: 'checks[0].watch',
      body: {
        payer: PAYER,
        instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'ok' } }],
        checks: [{ watch: LP_ZAP, kind: 'min', bound: '1' }],
      },
    },
    {
      name: 'before[0].programId',
      body: {
        payer: PAYER,
        before: [{ programId: LP_ZAP, instruction: 'compose', accounts: {} }],
        instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'ok' } }],
      },
    },
    {
      name: 'after[0].programId',
      body: {
        payer: PAYER,
        instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'ok' } }],
        after: [{ programId: LP_ZAP, instruction: 'compose', accounts: {} }],
      },
    },
    {
      name: 'payer === lp-zap',
      body: {
        payer: LP_ZAP,
        instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'ok' } }],
      },
    },
    {
      name: 'native transfer args.to === lp-zap',
      body: {
        payer: PAYER,
        instructions: [{ programId: 'native', instruction: 'transfer', args: { to: LP_ZAP, lamports: '1000' } }],
      },
    },
    {
      name: 'configured custom composerProgramId',
      body: {
        payer: PAYER,
        instructions: [{ programId: CUSTOM_COMPOSER, dataBase64: data16, keys: [] }],
      },
      customCtx: { ...ctx, composerProgramId: CUSTOM_COMPOSER },
    },
  ]

  for (const v of vectors) {
    const res = await composerBatchEndpoint.handler(v.body, v.customCtx ?? ctx)
    assert.equal(res.status, 400, `expected 400 for self-compose vector ${v.name}`)
    assert.equal(res.body.error, SELF_COMPOSE_ERROR, `wrong message for ${v.name}`)
    assert.equal(res.body.code, 'SELF_COMPOSE_DISALLOWED', `wrong code for ${v.name}`)
  }
  assert.equal(calls.length, 0, 'self-compose rejections must fail before any RPC call')
})

test('adversarial validation rejects bad pubkeys, oversized arrays, invalid patches/checks/fees/options with HTTP 400', async () => {
  const { calls, ctx } = createMockRpc()
  const data16 = Buffer.alloc(16, 2).toString('base64')
  const memoStep = { programId: 'native', instruction: 'memo', args: { message: 'ok' } }

  const cases: { name: string; body: any }[] = [
    { name: 'null body', body: null },
    { name: 'array body', body: [] },
    { name: 'invalid payer', body: { payer: 'not-a-valid-pubkey!!!', instructions: [memoStep] } },
    { name: 'empty instructions', body: { payer: PAYER, instructions: [] } },
    { name: '9 instructions (> 8)', body: { payer: PAYER, instructions: Array.from({ length: 9 }, () => memoStep) } },
    { name: '9 before instructions (> 8)', body: { payer: PAYER, before: Array.from({ length: 9 }, () => memoStep), instructions: [memoStep] } },
    { name: '9 after instructions (> 8)', body: { payer: PAYER, after: Array.from({ length: 9 }, () => memoStep), instructions: [memoStep] } },
    { name: 'compose: false', body: { payer: PAYER, compose: false, instructions: [memoStep] } },
    { name: 'invalid programId', body: { payer: PAYER, instructions: [{ programId: 'bad_prog', dataBase64: data16 }] } },
    { name: 'invalid native args.to', body: { payer: PAYER, instructions: [{ programId: 'native', instruction: 'transfer', args: { to: 'bad-to', lamports: '100' } }] } },
    { name: 'negative native lamports', body: { payer: PAYER, instructions: [{ programId: 'native', instruction: 'transfer', args: { to: PAYER, lamports: '-5' } }] } },
    { name: 'unknown native instruction', body: { payer: PAYER, instructions: [{ programId: 'native', instruction: 'destroyAll', args: {} }] } },
    { name: 'extra non-payer signer', body: { payer: PAYER, instructions: [{ programId: TARGET_PROGRAM, keys: [{ pubkey: OTHER_USER, isSigner: true, isWritable: false }], dataBase64: data16 }] } },
    { name: 'invalid base64 data', body: { payer: PAYER, instructions: [{ programId: TARGET_PROGRAM, keys: [], dataBase64: '!!!not-base64!!!' }] } },
    { name: 'odd-length hex data', body: { payer: PAYER, instructions: [{ programId: TARGET_PROGRAM, keys: [], dataHex: 'abc' }] } },
    { name: 'conflicting data encodings', body: { payer: PAYER, instructions: [{ programId: TARGET_PROGRAM, keys: [], dataBase64: data16, dataHex: '00' }] } },
    { name: 'step data > 1024 bytes', body: { payer: PAYER, instructions: [{ programId: TARGET_PROGRAM, keys: [], dataBase64: Buffer.alloc(1025, 1).toString('base64') }] } },
    {
      name: 'step accounts > 48',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          keys: Array.from({ length: 49 }, () => ({ pubkey: WATCH_A, isSigner: false, isWritable: false })),
          dataBase64: data16,
        }],
      },
    },
    {
      name: 'patch on step 0',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          keys: [],
          dataBase64: data16,
          patches: [{ dataOffset: 0, watch: WATCH_A, fromStep: 0 }],
        }],
      },
    },
    {
      name: 'patch forward reference (fromStep == stepIndex)',
      body: {
        payer: PAYER,
        instructions: [
          memoStep,
          {
            programId: TARGET_PROGRAM,
            keys: [],
            dataBase64: data16,
            patches: [{ dataOffset: 0, watch: WATCH_A, fromStep: 1 }],
          },
        ],
      },
    },
    {
      name: 'patch dataOffset out of bounds',
      body: {
        payer: PAYER,
        instructions: [
          memoStep,
          {
            programId: TARGET_PROGRAM,
            keys: [],
            dataBase64: Buffer.alloc(10, 1).toString('base64'),
            patches: [{ dataOffset: 4, watch: WATCH_A, fromStep: 0 }],
          },
        ],
      },
    },
    {
      name: 'scaled patch with den === 0',
      body: {
        payer: PAYER,
        instructions: [
          memoStep,
          {
            programId: TARGET_PROGRAM,
            keys: [],
            dataBase64: data16,
            patches: [{ dataOffset: 0, watch: WATCH_A, fromStep: 0, mode: 1, num: 1, den: 0 }],
          },
        ],
      },
    },
    {
      name: 'unknown patch mode',
      body: {
        payer: PAYER,
        instructions: [
          memoStep,
          {
            programId: TARGET_PROGRAM,
            keys: [],
            dataBase64: data16,
            patches: [{ dataOffset: 0, watch: WATCH_A, fromStep: 0, mode: 9 }],
          },
        ],
      },
    },
    {
      name: 'more than 8 patches on one step',
      body: {
        payer: PAYER,
        instructions: [
          memoStep,
          {
            programId: TARGET_PROGRAM,
            keys: [],
            dataBase64: data16,
            patches: Array.from({ length: 9 }, () => ({ dataOffset: 0, watch: WATCH_A, fromStep: 0 })),
          },
        ],
      },
    },
    {
      name: 'more than 8 distinct watched accounts',
      body: {
        payer: PAYER,
        instructions: [memoStep],
        checks: Array.from({ length: 9 }, (_, i) => ({
          watch: Keypair.fromSeed(new Uint8Array(32).fill(60 + i)).publicKey.toBase58(),
          kind: 'min',
          bound: '1',
        })),
      },
    },
    {
      name: 'more than 16 checks',
      body: {
        payer: PAYER,
        instructions: [memoStep],
        checks: Array.from({ length: 17 }, () => ({ watch: WATCH_A, kind: 'min', bound: '1' })),
      },
    },
    {
      name: 'invalid check kind',
      body: {
        payer: PAYER,
        instructions: [memoStep],
        checks: [{ watch: WATCH_A, kind: 'exact', bound: '1' }],
      },
    },
    {
      name: 'check bound exceeds i64',
      body: {
        payer: PAYER,
        instructions: [memoStep],
        checks: [{ watch: WATCH_A, kind: 'min', bound: '99999999999999999999999' }],
      },
    },
    {
      name: 'invalid fee tokenProgram',
      body: {
        payer: PAYER,
        instructions: [{
          programId: TARGET_PROGRAM,
          keys: [],
          dataBase64: data16,
          fee: { watch: WATCH_A, mint: MINT_A, tokenProgram: TARGET_PROGRAM },
        }],
      },
    },
    {
      name: 'invalid computeUnitLimit',
      body: {
        payer: PAYER,
        instructions: [memoStep],
        options: { computeUnitLimit: 9_999_999 },
      },
    },
    {
      name: 'non-boolean options.simulate',
      body: {
        payer: PAYER,
        instructions: [memoStep],
        options: { simulate: 'yes' },
      },
    },
  ]

  for (const c of cases) {
    const res = await composerBatchEndpoint.handler(c.body, ctx)
    assert.equal(res.status, 400, `expected 400 for adversarial case: ${c.name}, got ${res.status} (${JSON.stringify(res.body)})`)
    assert.equal(typeof res.body.error, 'string')
    assert.equal(typeof res.body.code, 'string')
    assert.equal('stack' in res.body, false, 'must never leak stack traces')
  }
  assert.equal(calls.length, 0, 'validation failures must never reach RPC')
})

test('RPC errors return structured 502 without leaking URLs, tokens, or stack traces', async () => {
  const { ctx } = createMockRpc({
    failWith: async () => {
      throw new Error('connect ECONNREFUSED https://secret-rpc.example.com/?api-key=TOPSECRET99999 Bearer MYFLEETTOKEN12345')
    },
  })

  const res = await composerBatchEndpoint.handler(
    {
      payer: PAYER,
      instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'rpc-err-test' } }],
    },
    ctx,
  )

  assert.equal(res.status, 502)
  assert.equal(res.body.code, 'RPC_ERROR')
  const msg = String(res.body.error)
  assert.ok(!msg.includes('TOPSECRET99999'), 'must strip RPC URL secrets')
  assert.ok(!msg.includes('MYFLEETTOKEN12345'), 'must strip Bearer tokens')
  assert.ok(!msg.includes('secret-rpc.example.com'), 'must strip raw RPC URLs')
  assert.equal('stack' in res.body, false)
})

test('reports failed simulation cleanly in 200 payload with logs and error details', async () => {
  const { ctx } = createMockRpc({
    simOk: false,
    simErr: { InstructionError: [1, { Custom: 7 }] },
    unitsConsumed: 9_100,
  })

  const res = await composerBatchEndpoint.handler(
    {
      payer: PAYER,
      instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'sim-fail' } }],
      options: { simulate: true },
    },
    ctx,
  )

  assert.equal(res.status, 200)
  const sim = (res.body as any).simulation
  assert.equal(sim.ok, false)
  assert.deepEqual(sim.err, { InstructionError: [1, { Custom: 7 }] })
  assert.equal(sim.unitsConsumed, 9_100)
  assert.ok(Array.isArray(sim.logs) && sim.logs.length > 0)
})

test('accepts paywall ctx.services injection and steps alias seamlessly', async () => {
  const { calls, fetcher } = createMockRpc()
  const paywallCtx: X402HandlerContext = {
    requestId: 'req-007',
    endpointId: 'composer-batch',
    path: COMPOSER_BATCH_PATH,
    url: new URL('https://ftl.holosol.xyz/api/x402/composer/batch'),
    headers: {},
    payment: { authKind: 'x402', settledAt: new Date().toISOString() },
    services: {
      rpcUrl: 'https://rpc.holosol.xyz/',
      fetch: fetcher,
      composerProgramId: LP_ZAP,
    },
  }

  const res = await composerBatchEndpoint.handler(
    {
      payer: PAYER,
      steps: [{ programId: 'native', instruction: 'memo', args: { message: 'via-services' } }],
    },
    paywallCtx,
  )

  assert.equal(res.status, 200)
  assert.equal((res.body as any).composed, true)
  assert.equal((res.body as any).simulation.ok, true)
  assert.deepEqual(calls.map(c => c.method), ['getLatestBlockhash', 'simulateTransaction'])
})
