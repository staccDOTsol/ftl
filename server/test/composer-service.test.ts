import assert from 'node:assert/strict'
import http from 'node:http'
import { after, test } from 'node:test'
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { createComposerServiceHandler } from '../src/solana/composer-service.ts'

const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey.toBase58()
const PROGRAM = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()

const fakeRpc: typeof fetch = (async (_input: any, init?: RequestInit) => {
  const req = JSON.parse(String(init?.body ?? '{}'))
  if (req.method === 'getLatestBlockhash') {
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 123456 } } })
  }
  if (req.method === 'simulateTransaction') {
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: { err: null, logs: [`Program ${PROGRAM} invoke [1]`, `Program ${PROGRAM} success`], unitsConsumed: 14_200 } } })
  }
  if (req.method === 'getAccountInfo') {
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: null } })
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

test('GET /api/composer/health reports live lp-zap v4 and 1 bp fee', async () => {
  const r = await fetch(`${base}/health`)
  assert.equal(r.status, 200)
  const j = await r.json() as any
  assert.equal(j.ok, true)
  assert.equal(j.programId, PROGRAM)
  assert.equal(j.feeBps, 1)
  assert.equal(j.indexedPrograms, 37)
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

test('POST /api/composer/tx/batch compose mode wraps steps into mainnet lp-zap v4 and simulates', async () => {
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
  assert.equal(j.simulation.ok, true)
  const tx = VersionedTransaction.deserialize(Buffer.from(j.transaction, 'base64'))
  const keys = tx.message.staticAccountKeys.map(k => k.toBase58())
  assert.ok(keys.includes(PROGRAM), 'transaction must invoke lp-zap v4 program id')
})

test('POST /api/composer/intent returns simulated atomic lp-zap wrap plan', async () => {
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
})
