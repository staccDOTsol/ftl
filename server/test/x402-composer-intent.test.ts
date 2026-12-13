import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { composeInstructions, LP_ZAP_DECLARED_PROGRAM_ID } from '../src/solana/compose.ts'
import {
  composerIntentEndpoint,
  endpoint,
  handleComposerIntent,
  inspectV0Transaction,
} from '../src/x402/endpoints/composer-intent.ts'

const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(11)).publicKey.toBase58()
const RECIPIENT = Keypair.fromSeed(new Uint8Array(32).fill(17)).publicKey.toBase58()
const SAMPLE_MINT = Keypair.fromSeed(new Uint8Array(32).fill(29)).publicKey.toBase58()
const ORCA_WHIRLPOOL = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const METEORA_DLMM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()
const PROGRAM = LP_ZAP_DECLARED_PROGRAM_ID

const fakeRpc: typeof fetch = (async (_input: any, init?: RequestInit) => {
  const req = JSON.parse(String(init?.body ?? '{}'))
  if (req.method === 'getLatestBlockhash') {
    return Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 331_000_000 } },
    })
  }
  if (req.method === 'simulateTransaction') {
    return Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        value: {
          err: null,
          logs: [`Program ${PROGRAM} invoke [1]`, `Program ${PROGRAM} success`],
          unitsConsumed: 19_450,
        },
      },
    })
  }
  return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: null } })
}) as typeof fetch

test('endpoint descriptor satisfies x402 v2 & pay v0.30.0 schema requirements', () => {
  assert.equal(endpoint, composerIntentEndpoint)
  assert.equal(endpoint.id, 'composer-intent')
  assert.equal(endpoint.path, '/api/x402/composer/intent')
  assert.equal(endpoint.method, 'POST')
  assert.equal(endpoint.priceUsdcMicro, 500)
  assert.ok(endpoint.priceUsdcMicro >= 100, 'priceUsdcMicro must be >= 100')

  assert.ok(
    endpoint.summary.length >= 24 && endpoint.summary.length <= 63,
    `summary length ${endpoint.summary.length} must be in 24..63`,
  )
  assert.match(endpoint.summary, /^[A-Z][a-z]+\s/, 'summary must start with a leading action verb')
  assert.ok(endpoint.description.length > 40)
  assert.ok(Array.isArray(endpoint.tags) && endpoint.tags.length >= 3)

  assert.equal(typeof endpoint.inputExample.payer, 'string')
  assert.equal(typeof endpoint.inputExample.intent, 'string')
  assert.equal(endpoint.outputExample.composerProgramId, PROGRAM)
  assert.equal((endpoint.inputSchema as any).type, 'object')
  assert.deepEqual((endpoint.inputSchema as any).required, ['payer', 'intent'])
  assert.equal((endpoint.outputSchema as any).type, 'object')
  assert.ok(Array.isArray((endpoint.outputSchema as any).required))
  assert.equal(typeof endpoint.handler, 'function')
})

test('happy path: wrap intent builds atomic V0 lp-zap tx with mainnet sim, fresh builtAtMs, and verified programs', async () => {
  const before = Date.now()
  const res = await handleComposerIntent(
    { payer: PAYER, intent: 'wrap 0.01 SOL into wSOL' },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.ok, true)
  assert.equal(b.payer, PAYER)
  assert.equal(b.intent, 'wrap 0.01 SOL into wSOL')
  assert.equal(b.composerProgramId, PROGRAM)
  assert.equal(b.composerFeeBps, 1)
  assert.equal(b.atomic, true)
  assert.equal(b.verdict, 'simulated')
  assert.equal(b.simulation.ok, true)
  assert.equal(b.simulation.unitsConsumed, 19_450)
  assert.equal(b.lastValidBlockHeight, 331_000_000)
  assert.equal(b.blockhash, BLOCKHASH)
  assert.ok(b.builtAtMs >= before && b.expiresAtMs > b.builtAtMs)
  assert.equal(b.programsConsidered, 37)
  assert.ok(b.planCount >= 1)

  // Verify the returned transaction is a valid V0 tx invoking lp-zap
  const tx = VersionedTransaction.deserialize(Buffer.from(b.transaction, 'base64'))
  assert.equal(tx.version, 0)
  const keys = tx.message.staticAccountKeys.map(k => k.toBase58())
  assert.ok(keys.includes(PROGRAM), 'V0 tx must invoke lp-zap program')

  // Verify depth-0 + depth-1 verified program list
  assert.equal(b.allProgramsVerified, true)
  const progs: any[] = b.verifiedPrograms
  assert.ok(progs.some(p => p.programId === PROGRAM && p.category === 'composer' && p.verified && p.depth === 0))
  assert.ok(progs.some(p => p.programId === '11111111111111111111111111111111' && p.category === 'core' && p.depth === 1))
  assert.ok(progs.some(p => p.programId === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' && p.category === 'core' && p.depth === 1))
})

test('happy path: native transfer intent is promoted into atomic lp-zap V0 tx', async () => {
  const res = await handleComposerIntent(
    { payer: PAYER, intent: `send 0.02 SOL to ${RECIPIENT}`, requireAtomic: true },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.ok, true)
  assert.equal(b.atomic, true)
  assert.equal(b.verdict, 'simulated')
  assert.equal(b.allProgramsVerified, true)
  const inspection = inspectV0Transaction(b.transaction, PROGRAM)
  assert.equal(inspection.isV0, true)
  assert.equal(inspection.usesComposer, true)
  assert.equal(inspection.selfComposeDetected, false)
  assert.ok(inspection.verifiedPrograms.some(p => p.programId === PROGRAM && p.depth === 0))
  assert.ok(inspection.verifiedPrograms.some(p => p.programId === '11111111111111111111111111111111' && p.depth === 1))
})

test('happy path: router swap composed through lp-zap surfaces verified DEX program and respects allowedPrograms', async () => {
  const payerPk = new PublicKey(PAYER)
  const fakeDexIx = new TransactionInstruction({
    programId: new PublicKey(ORCA_WHIRLPOOL),
    keys: [{ pubkey: payerPk, isSigner: true, isWritable: true }],
    data: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
  })
  const composedIx = composeInstructions({
    programId: new PublicKey(PROGRAM),
    payer: payerPk,
    steps: [{ instruction: fakeDexIx }],
  })
  const msg = new TransactionMessage({
    payerKey: payerPk,
    recentBlockhash: BLOCKHASH,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), composedIx],
  }).compileToV0Message()
  const swapTxB64 = Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64')

  const router = {
    quote: async () => ({ routePlan: [{ swapInfo: { label: 'orca' } }] }),
    buildSwap: async () => ({
      swapTransaction: swapTxB64,
      lastValidBlockHeight: 331_000_000,
      composed: true,
    }),
  }

  // Allowed when Orca is in allowedPrograms
  const allowedRes = await handleComposerIntent(
    {
      payer: PAYER,
      intent: `buy 0.05 SOL of ${SAMPLE_MINT}`,
      allowedPrograms: [ORCA_WHIRLPOOL],
    },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM, router },
  )
  assert.equal(allowedRes.status, 200)
  const b = allowedRes.body as any
  assert.equal(b.atomic, true)
  assert.equal(b.allProgramsVerified, true)
  assert.ok(
    b.verifiedPrograms.some(
      (p: any) => p.programId === ORCA_WHIRLPOOL && p.category === 'dex' && p.venue === 'orca' && p.verified && p.depth === 1,
    ),
  )

  // When allowedPrograms excludes Orca, the Orca swap plan is filtered out (no unauthorized DEX returned)
  const restrictedRes = await handleComposerIntent(
    {
      payer: PAYER,
      intent: `buy 0.05 SOL of ${SAMPLE_MINT}`,
      allowedPrograms: [METEORA_DLMM],
    },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM, router },
  )
  assert.equal(restrictedRes.status, 422)
  assert.equal(restrictedRes.body.ok, false)
  assert.equal(restrictedRes.body.code, 'NO_ELIGIBLE_PLAN')
})

test('adversarial validation: rejects invalid pubkeys, malformed bodies, and control chars with HTTP 400', async () => {
  const ctx = { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM }
  const badCases: unknown[] = [
    null,
    ['not', 'an', 'object'],
    { payer: 'not-a-pubkey', intent: 'wrap 0.01 SOL' },
    { payer: '', intent: 'wrap 0.01 SOL' },
    { payer: PAYER, intent: '' },
    { payer: PAYER, intent: '   ' },
    { payer: PAYER, intent: 'a'.repeat(513) },
    { payer: PAYER, intent: 'wrap 0.01 SOL\u0000' },
    { payer: PAYER, intent: 'wrap 0.01 SOL', targetMint: 'bad-mint-pubkey' },
    { payer: PAYER, intent: 'wrap 0.01 SOL', recipient: '0xdeadbeef' },
    { payer: PAYER, intent: 'wrap 0.01 SOL', allowedPrograms: ['invalid-pubkey'] },
    { payer: PAYER, intent: 'wrap 0.01 SOL', simulate: 'yes' },
    { payer: PAYER, intent: 'wrap 0.01 SOL', requireAtomic: 1 },
    { payer: PAYER, intent: 'wrap 0.01 SOL', slippageBps: 0 },
    { payer: PAYER, intent: 'wrap 0.01 SOL', slippageBps: 5001 },
  ]

  for (const payload of badCases) {
    const res = await handleComposerIntent(payload as any, ctx)
    assert.equal(res.status, 400, `expected 400 for payload ${JSON.stringify(payload)}`)
    assert.equal(res.body.ok, false)
    assert.equal(typeof res.body.error, 'string')
  }
})

test('adversarial validation: rejects self-composition of ETZVHjJs... across every field with HTTP 400', async () => {
  const ctx = { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM }
  const selfComposePayloads: Record<string, unknown>[] = [
    { payer: PROGRAM, intent: 'wrap 0.01 SOL' },
    { payer: PAYER, intent: `compose ${PROGRAM}` },
    { payer: PAYER, intent: `create ATA for ${PROGRAM}` },
    { payer: PAYER, intent: 'buy 0.01 SOL', targetMint: PROGRAM },
    { payer: PAYER, intent: 'send 0.01 SOL', recipient: PROGRAM },
    { payer: PAYER, intent: 'wrap 0.01 SOL', targetProgram: PROGRAM },
    { payer: PAYER, intent: 'wrap 0.01 SOL', programId: PROGRAM },
    { payer: PAYER, intent: 'wrap 0.01 SOL', allowedPrograms: [PROGRAM] },
    { payer: PAYER, intent: 'wrap 0.01 SOL', instructions: [{ programId: PROGRAM, instruction: 'compose' }] },
    { payer: PAYER, intent: 'wrap 0.01 SOL', steps: [{ programId: PROGRAM, instruction: 'compose' }] },
  ]

  for (const payload of selfComposePayloads) {
    const res = await handleComposerIntent(payload, ctx)
    assert.equal(res.status, 400, `expected 400 for self-compose payload ${JSON.stringify(payload)}`)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.code, 'SELF_COMPOSE_DISALLOWED')
    assert.match(String(res.body.error), /Self-composition of lp-zap program is disallowed/i)
  }
})

test('adversarial validation: enforces <= 8 bounds on maxPlans, maxSteps, allowedPrograms, steps, instructions', async () => {
  const ctx = { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM }
  const nineKeys = Array.from({ length: 9 }, (_, i) => Keypair.fromSeed(new Uint8Array(32).fill(40 + i)).publicKey.toBase58())
  const nineSteps = Array.from({ length: 9 }, () => ({ programId: 'native', instruction: 'memo' }))

  const oversizedCases: Record<string, unknown>[] = [
    { payer: PAYER, intent: 'wrap 0.01 SOL', maxPlans: 9 },
    { payer: PAYER, intent: 'wrap 0.01 SOL', maxPlans: 0 },
    { payer: PAYER, intent: 'wrap 0.01 SOL', maxSteps: 9 },
    { payer: PAYER, intent: 'wrap 0.01 SOL', maxSteps: 0 },
    { payer: PAYER, intent: 'wrap 0.01 SOL', allowedPrograms: nineKeys },
    { payer: PAYER, intent: 'wrap 0.01 SOL', steps: nineSteps },
    { payer: PAYER, intent: 'wrap 0.01 SOL', instructions: nineSteps },
  ]

  for (const payload of oversizedCases) {
    const res = await handleComposerIntent(payload, ctx)
    assert.equal(res.status, 400, `expected 400 for oversized payload ${JSON.stringify(payload)}`)
    assert.equal(res.body.ok, false)
  }
})

test('upstream RPC failure returns structured JSON 502 without leaking secrets, IPs, or stack traces', async () => {
  const leakyFetch: typeof fetch = (async () => {
    throw new Error(
      'RPC failed Bearer super-secret-fleet-token at https://user:secretpass@10.20.30.40:8899/?api-key=abc123456\n    at Object.secretStack (/app/server/src/secret.ts:99:12)',
    )
  }) as typeof fetch

  const res = await handleComposerIntent(
    { payer: PAYER, intent: 'wrap 0.01 SOL into wSOL' },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: leakyFetch, composerProgramId: PROGRAM },
  )

  assert.equal(res.status, 502)
  assert.equal(res.body.ok, false)
  const msg = String(res.body.error)
  assert.ok(!msg.includes('super-secret-fleet-token'), 'must not leak Bearer token')
  assert.ok(!msg.includes('secretpass'), 'must not leak URL credentials')
  assert.ok(!msg.includes('10.20.30.40'), 'must not leak raw IP')
  assert.ok(!msg.includes('abc123456'), 'must not leak query api-key')
  assert.ok(!msg.includes('secretStack'), 'must not leak stack trace')
})

test('paywall X402HandlerContext services bag works and Bazaar header fits well under 12,288 B', async () => {
  const res = await endpoint.handler(
    { payer: PAYER, intent: 'wrap 0.01 SOL into wSOL' },
    {
      requestId: 'req-test-1',
      endpointId: endpoint.id,
      path: endpoint.path,
      url: new URL(`https://ftl.holosol.xyz${endpoint.path}`),
      headers: { 'content-type': 'application/json' },
      payment: { authKind: 'fleet-bypass', tag: 'stacc', settledAt: new Date().toISOString() },
      services: { rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeRpc, composerProgramId: PROGRAM },
    },
  )
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.atomic, true)

  const simulatedPaymentRequired = {
    x402Version: 2,
    error: 'Payment required',
    resource: { url: `https://ftl.holosol.xyz${endpoint.path}`, description: endpoint.summary, mimeType: 'application/json' },
    accepts: [{ scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', amount: String(endpoint.priceUsdcMicro) }],
    extensions: {
      bazaar: {
        info: {
          input: { type: 'http', method: endpoint.method, bodyType: 'json', body: endpoint.inputExample },
          output: { type: 'json', example: endpoint.outputExample },
        },
        schema: { input: endpoint.inputSchema, output: endpoint.outputSchema },
      },
    },
  }
  const b64Bytes = Buffer.from(JSON.stringify(simulatedPaymentRequired)).toString('base64').length
  assert.ok(b64Bytes <= 12_288, `PAYMENT-REQUIRED header (${b64Bytes} B) must be <= 12,288 B`)
})
