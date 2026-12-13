import assert from 'node:assert/strict'
import http from 'node:http'
import { after, test } from 'node:test'
import bs58 from 'bs58'
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { createComposerServiceHandler } from '../src/solana/composer-service.ts'
import { programIds } from '../src/solana/programs.ts'

const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey.toBase58()
const TARGET_PROG = Keypair.fromSeed(new Uint8Array(32).fill(19)).publicKey.toBase58()
const CONST_PDA = Keypair.fromSeed(new Uint8Array(32).fill(23)).publicKey.toBase58()
const SAMPLE_MINT = Keypair.fromSeed(new Uint8Array(32).fill(29)).publicKey.toBase58()
const PROGRAM = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()
const SAMPLE_IX_DATA = bs58.encode(Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x01, 0x02]))

const fakeRpc: typeof fetch = (async (_input: any, init?: RequestInit) => {
  const req = JSON.parse(String(init?.body ?? '{}'))
  if (req.method === 'getLatestBlockhash') {
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 123456 } } })
  }
  if (req.method === 'simulateTransaction') {
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: { err: null, logs: [`Program ${PROGRAM} invoke [1]`, `Program ${PROGRAM} success`], unitsConsumed: 14_200 } } })
  }
  if (req.method === 'getAccountInfo') {
    if (req.params?.[0] === TARGET_PROG) {
      return Response.json({
        jsonrpc: '2.0',
        id: req.id,
        result: { value: { executable: true, owner: 'BPFLoaderUpgradeab1e11111111111111111111111', lamports: 1_141_440, data: ['', 'base64'] } },
      })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: null } })
  }
  if (req.method === 'getSignaturesForAddress') {
    return Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: [
        { signature: 'sigA111111111111111111111111111111111111111111111111111111111111111111111111111111111111', slot: 400_000_001, err: null },
        { signature: 'sigB111111111111111111111111111111111111111111111111111111111111111111111111111111111111', slot: 400_000_002, err: null },
      ],
    })
  }
  if (req.method === 'getTransaction') {
    return Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        slot: 400_000_002,
        transaction: {
          message: {
            header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 },
            accountKeys: [PAYER, CONST_PDA, TARGET_PROG, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'],
            instructions: [{ programIdIndex: 2, accounts: [0, 1, 3], data: SAMPLE_IX_DATA }],
          },
        },
        meta: {
          innerInstructions: [{ index: 0, instructions: [{ programIdIndex: 3, accounts: [0, 1], data: bs58.encode(Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0])) }] }],
          preTokenBalances: [{ mint: SAMPLE_MINT }],
          postTokenBalances: [{ mint: SAMPLE_MINT }],
        },
      },
    })
  }
  return Response.json({ jsonrpc: '2.0', id: req.id, result: [] })
}) as typeof fetch

const handler = createComposerServiceHandler({
  rpcUrl: 'https://rpc.holosol.xyz/',
  fetch: fakeRpc,
  composerProgramId: PROGRAM,
})

const server = http.createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  if (!await handler(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), body)) res.writeHead(404).end()
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port
const base = `http://127.0.0.1:${port}/api/composer`
after(() => new Promise<void>(resolve => server.close(() => resolve())))

test('GET /api/composer/health reports lp-zap v4, 1 bp fee, and all 37 recognized DEX programs', async () => {
  const r = await fetch(`${base}/health`)
  assert.equal(r.status, 200)
  const j = await r.json() as any
  assert.equal(j.ok, true)
  assert.equal(j.version, '4.1.0')
  assert.equal(j.programId, PROGRAM)
  assert.equal(j.feeBps, 1)
  assert.equal(j.indexedPrograms, 37)
  assert.match(j.recognizedPrograms[PROGRAM], /FTL lp-zap v4/i)
  for (const pid of programIds) {
    assert.ok(j.recognizedPrograms[pid], `missing recognized program ${pid}`)
  }
})

test('GET /api/composer/idl/:program serves shipped IDLs including expanded CLMM forks', async () => {
  const r = await fetch(`${base}/idl/REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2`)
  assert.equal(r.status, 200)
  const idl = await r.json() as any
  assert.equal(idl.address, 'REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2')
  assert.ok(Array.isArray(idl.instructions) && idl.instructions.length > 0)

  const missing = await fetch(`${base}/idl/${PAYER}`)
  assert.equal(missing.status, 404)
  const err = await missing.json() as any
  assert.match(err.error, /No published IDL/i)
})

test('POST /api/composer/learn/:program performs greedy on-chain research (tx sampling, constant accounts, CPIs, mints, recipes)', async () => {
  const r = await fetch(`${base}/learn/${TARGET_PROG}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ limit: 5 }),
  })
  assert.equal(r.status, 200)
  const j = await r.json() as any
  assert.equal(j.address, TARGET_PROG)
  assert.equal(j.program.executable, true)
  assert.equal(j.evidence.signaturesSampled, 2)
  assert.equal(j.evidence.instructionsLearned, 1)
  assert.equal(j.evidence.source, 'holosol-greedy-research')
  assert.deepEqual(j.instructions[0].discriminator, [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])
  assert.equal(j.instructions[0].accounts[1].address, CONST_PDA)
  assert.ok(j.cpiCallees.some((c: any) => c.program === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'))
  assert.ok(j.mintsObserved.includes(SAMPLE_MINT))
  assert.ok(j.recipes.length >= 2)
})

test('POST /api/composer/tx/batch compose mode wraps steps into mainnet lp-zap v4 with fresh blockhash timestamps', async () => {
  const before = Date.now()
  const r = await fetch(`${base}/tx/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      payer: PAYER,
      compose: {},
      instructions: [
        { programId: 'native', instruction: 'transfer', args: { to: PAYER, lamports: '1000' }, accounts: {} },
        { programId: 'native', instruction: 'memo', args: { message: 'ftl-atomic' }, accounts: {} },
      ],
      options: { simulate: true },
    }),
  })
  assert.equal(r.status, 200)
  const j = await r.json() as any
  assert.equal(j.composed, true)
  assert.equal(j.composerProgramId, PROGRAM)
  assert.equal(j.composerFeeBps, 1)
  assert.equal(j.lastValidBlockHeight, 123456)
  assert.ok(j.builtAt >= before && j.builtAtMs === j.builtAt)
  assert.ok(j.expiresAtMs > j.builtAtMs)
  assert.equal(j.simulation.ok, true)
  const tx = VersionedTransaction.deserialize(Buffer.from(j.transaction, 'base64'))
  const keys = tx.message.staticAccountKeys.map(k => k.toBase58())
  assert.ok(keys.includes(PROGRAM), 'transaction must invoke lp-zap v4 program id')
})

test('POST /api/composer/intent and /yolo return simulated atomic lp-zap plans with fresh timestamps and attempt log', async () => {
  const r = await fetch(`${base}/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payer: PAYER, intent: 'wrap 0.01 SOL into wSOL' }),
  })
  assert.equal(r.status, 200)
  const j = await r.json() as any
  assert.equal(j.composerProgramId, PROGRAM)
  assert.ok(j.plans.length >= 1)
  assert.equal(j.plans[0].verdict, 'simulated')
  assert.equal(j.plans[0].simulation.ok, true)
  assert.ok(j.plans[0].builtAtMs > 0 && j.plans[0].expiresAtMs > j.plans[0].builtAtMs)

  const yr = await fetch(`${base}/yolo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payer: PAYER, intent: 'wrap 0.01 SOL into wSOL' }),
  })
  assert.equal(yr.status, 200)
  const y = await yr.json() as any
  assert.equal(y.verdict, 'simulated')
  assert.equal(y.composerProgramId, PROGRAM)
  assert.equal(y.composerFeeBps, 1)
  assert.ok(Array.isArray(y.log) && y.log.length >= 1)
  assert.ok(y.builtAtMs > 0 && y.expiresAtMs > y.builtAtMs)
})

test('POST /api/composer/tx/batch rejects self-composition of lp-zap program with HTTP 400', async () => {
  for (const compose of [undefined, {}]) {
    const r = await fetch(`${base}/tx/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        payer: PAYER,
        ...(compose ? { compose } : {}),
        instructions: [
          { programId: PROGRAM, instruction: 'compose', args: {}, accounts: {} },
        ],
      }),
    })
    assert.equal(r.status, 400)
    const j = await r.json() as any
    assert.equal(j.error, 'Self-composition of lp-zap program is disallowed')
  }
})

test('Composer POST routes reject JSON null body and malformed nested batch fields with HTTP 400', async () => {
  for (const route of ['/intent', '/yolo', '/tx/batch', '/tx/build']) {
    const r = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    })
    assert.equal(r.status, 400, `expected 400 for null body on ${route}`)
  }

  const badPayloads = [
    { payer: PAYER, computeUnitLimit: -1, instructions: [{ programId: 'native', instruction: 'memo', args: { message: 'ok' } }] },
    { payer: PAYER, instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', instruction: 'memo', keys: [{ pubkey: 'invalid' }] }] },
    { payer: PAYER, instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', instruction: 'memo', keys: [null] }] },
    { payer: PAYER, instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', instruction: 'memo', accounts: 'not-an-object' }] },
    { payer: PAYER, instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', instruction: 'memo', data: 12345 }] },
    { payer: PAYER, instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', instruction: 'memo', dataBase64: '!!!not-base64!!!' }] },
  ]
  for (const payload of badPayloads) {
    const r = await fetch(`${base}/tx/batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(r.status, 400, `expected 400 for malformed payload ${JSON.stringify(payload)}`)
  }
})
