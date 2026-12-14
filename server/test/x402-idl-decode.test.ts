import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { test } from 'node:test'
import bs58 from 'bs58'
import { Keypair, PublicKey } from '@solana/web3.js'
import {
  clearOnchainIdlCache,
  deriveAnchorIdlPda,
  idlDecodeEndpoint,
} from '../src/x402/endpoints/idl-decode.ts'
import { LP_ZAP_DECLARED_PROGRAM_ID, encodeCompose } from '../src/solana/compose.ts'
import { ONE_BYTE_TAG_PROGRAMS, programIds, specs } from '../src/solana/programs.ts'

const key = (seed: number) => Keypair.fromSeed(new Uint8Array(32).fill(seed)).publicKey.toBase58()
const anchorDisc = (name: string) =>
  Buffer.from(crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8))
const anchorEventDisc = (name: string) =>
  Buffer.from(crypto.createHash('sha256').update(`event:${name}`).digest().subarray(0, 8))

const RAYDIUM_CPMM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'
const RAYDIUM_AMM_V4 = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'
const BYREAL_CLMM = 'REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2'
const SAROS_DLMM = '1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE'

// Helper: build an authentic on-chain Anchor IdlAccount buffer (8-byte disc + 32-byte authority + u32 len + zlib)
function buildAnchorIdlAccount(idlObj: Record<string, unknown>, authorityPubkey: string): string {
  const disc = crypto.createHash('sha256').update('account:IdlAccount').digest().subarray(0, 8)
  const auth = new PublicKey(authorityPubkey).toBuffer()
  const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(idlObj), 'utf8'))
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32LE(compressed.length, 0)
  return Buffer.concat([disc, auth, lenBuf, compressed]).toString('base64')
}

test('endpoint descriptor satisfies x402 v2 and pay v0.30.0 schema requirements', async () => {
  assert.equal(idlDecodeEndpoint.id, 'idl-decode')
  assert.equal(idlDecodeEndpoint.path, '/api/x402/idl/decode')
  assert.equal(idlDecodeEndpoint.method, 'POST')
  assert.equal(idlDecodeEndpoint.priceUsdcMicro, 200)
  assert.ok(idlDecodeEndpoint.priceUsdcMicro >= 100)
  assert.ok(
    idlDecodeEndpoint.summary.length >= 24 && idlDecodeEndpoint.summary.length <= 63,
    `summary length ${idlDecodeEndpoint.summary.length} out of 24..63 range`,
  )
  assert.match(idlDecodeEndpoint.summary, /^[A-Z][a-z]+\s/, 'summary must begin with a leading action verb')
  assert.ok(idlDecodeEndpoint.description.length > 40)
  assert.ok(Array.isArray(idlDecodeEndpoint.tags) && idlDecodeEndpoint.tags.includes('idl'))
  assert.ok(idlDecodeEndpoint.inputSchema && typeof idlDecodeEndpoint.inputSchema === 'object')
  assert.ok(idlDecodeEndpoint.outputSchema && typeof idlDecodeEndpoint.outputSchema === 'object')

  // Executing the inputExample produces a valid 200 response matching outputExample
  const res = await idlDecodeEndpoint.handler(idlDecodeEndpoint.inputExample, {})
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.programId, RAYDIUM_CPMM)
  assert.equal(res.body.venue, 'raydium-cpmm')
  assert.equal(res.body.source, 'shipped-idl')
  const dec = res.body.decoded as any
  assert.equal(dec.matched, true)
  assert.equal(dec.instructionName, 'swap_base_input')
  assert.deepEqual(dec.args, { amount_in: '1000000', minimum_amount_out: '990000' })
  assert.equal(dec.remainingBytesHex, '')
})

test('all 37 shipped DEX programs resolve IDLs or registry specs offline', async () => {
  assert.equal(programIds.length, 37)
  for (const pid of programIds) {
    const res = await idlDecodeEndpoint.handler({ programId: pid, onchain: false }, {})
    assert.equal(res.status, 200, `expected 200 for ${pid}`)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.shippedDexCount, 37)
    assert.ok(
      res.body.source === 'shipped-idl' || res.body.source === 'shipped-registry',
      `unexpected source ${String(res.body.source)} for ${pid}`,
    )
    const ixs = res.body.instructionsSummary as any[]
    assert.ok(Array.isArray(ixs) && ixs.length > 0, `no instructions for ${pid}`)
  }

  // Forked CLMM venue maps to full shipped Raydium CLMM IDL
  const byreal = await idlDecodeEndpoint.handler({ programId: BYREAL_CLMM, onchain: false, includeIdl: true }, {})
  assert.equal(byreal.status, 200)
  assert.equal(byreal.body.venue, 'byreal-clmm')
  assert.equal(byreal.body.source, 'shipped-idl')
  assert.equal((byreal.body.idl as any).address, BYREAL_CLMM)
})

test('decodes raw hex, 0x-hex, base64, and base58 instruction payloads with Borsh args and accounts', async () => {
  const payload = Buffer.alloc(24)
  // Raydium CPMM swap_base_input discriminator + amount_in=2500000 + minimum_amount_out=2450000
  Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]).copy(payload, 0)
  payload.writeBigUInt64LE(2_500_000n, 8)
  payload.writeBigUInt64LE(2_450_000n, 16)

  const acctList = Array.from({ length: 14 }, (_, i) => key(10 + i))

  const variants: { data: string; encoding?: string; expectedEnc: string }[] = [
    { data: payload.toString('hex'), encoding: 'hex', expectedEnc: 'hex' },
    { data: '0x' + payload.toString('hex'), encoding: 'auto', expectedEnc: 'hex' },
    { data: payload.toString('base64'), encoding: 'base64', expectedEnc: 'base64' },
    { data: payload.toString('base64'), encoding: 'auto', expectedEnc: 'base64' },
    { data: bs58.encode(payload), encoding: 'base58', expectedEnc: 'base58' },
  ]

  for (const v of variants) {
    const res = await idlDecodeEndpoint.handler(
      {
        programId: RAYDIUM_CPMM,
        data: v.data,
        encoding: v.encoding,
        accounts: acctList,
      },
      {},
    )
    assert.equal(res.status, 200)
    const dec = res.body.decoded as any
    assert.equal(dec.matched, true)
    assert.equal(dec.encoding, v.expectedEnc)
    assert.equal(dec.instructionName, 'swap_base_input')
    assert.equal(dec.argsDecoded, true)
    assert.deepEqual(dec.args, { amount_in: '2500000', minimum_amount_out: '2450000' })
    assert.equal(dec.accounts.length, 13)
    assert.equal(dec.accounts[0].name, 'payer')
    assert.equal(dec.accounts[0].pubkey, acctList[0])
    assert.equal(dec.accounts[0].signer, true)
    assert.equal(dec.remainingAccounts.length, 1)
    assert.equal(dec.remainingAccounts[0].pubkey, acctList[13])
  }
})

test('decodes 1-byte tag venues (Raydium AMM v4) and Anchor extra registry venues (Saros DLMM)', async () => {
  // Raydium AMM v4 tag 0x03 = deposit
  const ammRes = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_AMM_V4,
    data: '0x030100000000000000',
  }, {})
  assert.equal(ammRes.status, 200)
  assert.equal(ammRes.body.source, 'shipped-registry')
  assert.equal((ammRes.body.decoded as any).matched, true)
  assert.equal((ammRes.body.decoded as any).instructionName, 'deposit')
  assert.equal((ammRes.body.decoded as any).discriminatorHex, '03')
  assert.ok(ONE_BYTE_TAG_PROGRAMS.has(RAYDIUM_AMM_V4))

  // Saros DLMM decrease_position discriminator
  const sarosData = Buffer.concat([Buffer.from([57, 125, 21, 59, 200, 137, 179, 108]), Buffer.alloc(8)])
  const sarosRes = await idlDecodeEndpoint.handler({
    programId: SAROS_DLMM,
    data: sarosData.toString('base64'),
    encoding: 'base64',
    onchain: false,
  }, {})
  assert.equal(sarosRes.status, 200)
  assert.equal((sarosRes.body.decoded as any).matched, true)
  assert.equal((sarosRes.body.decoded as any).instructionName, 'decrease_position')
  assert.equal((sarosRes.body.decoded as any).kind, 'liq_remove')
})

test('inflates on-chain Anchor IDL PDA via zlib, decodes complex Borsh args + CPI events, and caches result', async () => {
  clearOnchainIdlCache()
  const customProgram = key(91)
  const authority = key(92)
  const recipient = key(93)
  const expectedPda = await deriveAnchorIdlPda(customProgram)

  const customIdl = {
    address: customProgram,
    metadata: { name: 'custom_vault', version: '1.2.3', spec: '0.1.0' },
    instructions: [
      {
        name: 'execute_order',
        accounts: [
          { name: 'payer', signer: true, writable: true },
          { name: 'vault', writable: true },
        ],
        args: [
          { name: 'amount', type: 'u64' },
          { name: 'memo', type: 'string' },
          { name: 'dest', type: 'pubkey' },
          { name: 'params', type: { defined: { name: 'OrderParams' } } },
          { name: 'tag', type: { option: 'u16' } },
        ],
      },
    ],
    types: [
      {
        name: 'OrderParams',
        type: {
          kind: 'struct',
          fields: [
            { name: 'limit_price', type: 'u128' },
            { name: 'side', type: { defined: { name: 'Side' } } },
          ],
        },
      },
      {
        name: 'Side',
        type: {
          kind: 'enum',
          variants: [
            { name: 'Bid' },
            { name: 'Ask', fields: [{ name: 'slippage_bps', type: 'u16' }] },
          ],
        },
      },
      {
        name: 'OrderFilled',
        type: {
          kind: 'struct',
          fields: [
            { name: 'amount', type: 'u64' },
          ],
        },
      },
    ],
    events: [
      {
        name: 'OrderFilled',
      },
    ],
  }

  const encodedAccount = buildAnchorIdlAccount(customIdl, authority)
  let rpcCalls = 0
  const mockFetch: typeof fetch = (async (_url, init) => {
    rpcCalls++
    const req = JSON.parse(String(init?.body ?? '{}'))
    assert.equal(req.method, 'getAccountInfo')
    assert.equal(req.params[0], expectedPda)
    return Response.json({
      jsonrpc: '2.0',
      id: req.id,
      result: { value: { data: [encodedAccount, 'base64'] } },
    })
  }) as typeof fetch

  // Encode execute_order Borsh payload
  const disc = anchorDisc('execute_order')
  const amt = Buffer.alloc(8)
  amt.writeBigUInt64LE(42_000n, 0)
  const memoBytes = Buffer.from('hello-ftl', 'utf8')
  const memoLen = Buffer.alloc(4)
  memoLen.writeUInt32LE(memoBytes.length, 0)
  const destBuf = new PublicKey(recipient).toBuffer()
  const u128Buf = Buffer.alloc(16)
  u128Buf.writeBigUInt64LE(123456789n, 0)
  u128Buf.writeBigUInt64LE(1n, 8) // (1 << 64) + 123456789
  const sideBuf = Buffer.from([1, 50, 0]) // Ask { slippage_bps: 50 }
  const optTag = Buffer.from([1, 7, 0]) // Some(7)
  const rawIx = Buffer.concat([disc, amt, memoLen, memoBytes, destBuf, u128Buf, sideBuf, optTag])

  const res = await idlDecodeEndpoint.handler(
    {
      programId: customProgram,
      data: rawIx.toString('base64'),
      encoding: 'base64',
      accounts: [key(1), key(2)],
    },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: mockFetch },
  )

  assert.equal(res.status, 200)
  assert.equal(res.body.source, 'onchain-anchor-idl')
  assert.equal(res.body.idlPda, expectedPda)
  assert.equal(res.body.idlAuthority, authority)
  const dec = res.body.decoded as any
  assert.equal(dec.matched, true)
  assert.equal(dec.instructionName, 'execute_order')
  assert.equal(dec.argsDecoded, true)
  assert.equal(dec.args.amount, '42000')
  assert.equal(dec.args.memo, 'hello-ftl')
  assert.equal(dec.args.dest, recipient)
  assert.equal(dec.args.params.limit_price, ((1n << 64n) + 123456789n).toString())
  assert.deepEqual(dec.args.params.side, { Ask: { slippage_bps: 50 } })
  assert.equal(dec.args.tag, 7)
  assert.equal(rpcCalls, 1)

  // Second call uses in-memory cache (zero extra RPC calls) and decodes Anchor self-CPI event
  const cpiTag = Buffer.from('e445a52e51cb9a1d', 'hex')
  const evDisc = anchorEventDisc('OrderFilled')
  const evAmt = Buffer.alloc(8)
  evAmt.writeBigUInt64LE(999n, 0)
  const evRes = await idlDecodeEndpoint.handler(
    {
      programId: customProgram,
      data: Buffer.concat([cpiTag, evDisc, evAmt]).toString('hex'),
      encoding: 'hex',
    },
    { services: { rpcUrl: 'https://rpc.holosol.xyz/', fetch: mockFetch } },
  )
  assert.equal(evRes.status, 200)
  assert.equal(rpcCalls, 1, 'on-chain IDL should be served from cache')
  const evDec = evRes.body.decoded as any
  assert.equal(evDec.isAnchorEvent, true)
  assert.equal(evDec.instructionName, 'event:OrderFilled')
  assert.deepEqual(evDec.eventData, { amount: '999' })
})

test('supports batch decoding up to 8 instructions across multiple DEX programs and instructionName filter', async () => {
  const cpmmSwap = Buffer.alloc(24)
  Buffer.from([143, 190, 90, 218, 196, 30, 51, 222]).copy(cpmmSwap, 0)
  cpmmSwap.writeBigUInt64LE(100n, 8)
  cpmmSwap.writeBigUInt64LE(90n, 16)

  const batchRes = await idlDecodeEndpoint.handler({
    instructions: [
      { programId: RAYDIUM_CPMM, data: cpmmSwap.toString('hex'), encoding: 'hex' },
      { programId: RAYDIUM_AMM_V4, data: '0x040000000000000000', encoding: 'hex' },
    ],
  }, {})
  assert.equal(batchRes.status, 200)
  assert.equal(batchRes.body.decodedCount, 2)
  assert.equal(batchRes.body.matchedCount, 2)
  const list = batchRes.body.decodedInstructions as any[]
  assert.equal(list[0].instructionName, 'swap_base_input')
  assert.equal(list[1].instructionName, 'withdraw')

  // instructionName filter
  const filtered = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    instructionName: 'swap_base_input',
    includeIdl: false,
  }, {})
  assert.equal(filtered.status, 200)
  assert.equal((filtered.body.instructionsSummary as any[]).length, 1)
  assert.equal((filtered.body.instructionsSummary as any[])[0].name, 'swap_base_input')

  const missingIx = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    instructionName: 'does_not_exist_ix',
  }, {})
  assert.equal(missingIx.status, 404)
})

test('enforces strict adversarial validation: invalid pubkeys, self-compose rejection, batch > 8, malformed data, and zero leaks', async () => {
  // 1. Non-object body
  const nonObj = await idlDecodeEndpoint.handler(null as any, {})
  assert.equal(nonObj.status, 400)
  const arrBody = await idlDecodeEndpoint.handler([] as any, {})
  assert.equal(arrBody.status, 400)

  // 2. Invalid pubkeys (including prototype pollution keys and XSS strings)
  for (const badPid of ['', 'not-a-pubkey', '__proto__', 'constructor', '<script>alert(1)</script>', '1111']) {
    const res = await idlDecodeEndpoint.handler({ programId: badPid }, {})
    assert.equal(res.status, 400, `expected 400 for invalid programId "${badPid}"`)
  }

  // 3. Self-compose rejection of lp-zap ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ
  const bareSelf = await idlDecodeEndpoint.handler({ programId: LP_ZAP_DECLARED_PROGRAM_ID }, {})
  assert.equal(bareSelf.status, 400)
  assert.match(String(bareSelf.body.error), /Self-composition/i)

  const composeFlagSelf = await idlDecodeEndpoint.handler({
    programId: LP_ZAP_DECLARED_PROGRAM_ID,
    compose: true,
    data: '00',
  }, {})
  assert.equal(composeFlagSelf.status, 400)
  assert.match(String(composeFlagSelf.body.error), /Self-composition/i)

  const stepsSelf = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    steps: [{ programId: LP_ZAP_DECLARED_PROGRAM_ID }],
  }, {})
  assert.equal(stepsSelf.status, 400)
  assert.match(String(stepsSelf.body.error), /Self-composition/i)

  // Encoded compose payload whose inner step points back to lp-zap
  const selfComposeBytes = encodeCompose({
    watch: [],
    steps: [{ programIndex: 1, accounts: [0], data: Buffer.from([1, 2, 3, 4]), patches: [], fee: null }],
    checks: [],
  })
  const innerSelfRes = await idlDecodeEndpoint.handler({
    programId: LP_ZAP_DECLARED_PROGRAM_ID,
    data: selfComposeBytes.toString('hex'),
    encoding: 'hex',
    accounts: [key(1), LP_ZAP_DECLARED_PROGRAM_ID],
  }, {})
  assert.equal(innerSelfRes.status, 400)
  assert.match(String(innerSelfRes.body.error), /Self-composition/i)

  // 4. Bounded batch / steps / accounts / data sizes
  const tooManyIxs = await idlDecodeEndpoint.handler({
    instructions: Array.from({ length: 9 }, () => ({ programId: RAYDIUM_AMM_V4, data: '0x03' })),
  }, {})
  assert.equal(tooManyIxs.status, 400)
  assert.match(String(tooManyIxs.body.error), /Maximum 8/i)

  const emptyIxs = await idlDecodeEndpoint.handler({ instructions: [] }, {})
  assert.equal(emptyIxs.status, 400)

  const tooManySteps = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    steps: Array.from({ length: 9 }, () => ({ programId: RAYDIUM_AMM_V4 })),
  }, {})
  assert.equal(tooManySteps.status, 400)

  const badAccount = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    data: '0x8fbe5adac41e33de',
    accounts: ['bad-pubkey'],
  }, {})
  assert.equal(badAccount.status, 400)

  const tooManyAccounts = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    data: '0x8fbe5adac41e33de',
    accounts: Array.from({ length: 65 }, (_, i) => key((i % 200) + 1)),
  }, {})
  assert.equal(tooManyAccounts.status, 400)

  // 5. Malformed encodings and oversized instruction payloads
  const badHex = await idlDecodeEndpoint.handler({ programId: RAYDIUM_CPMM, data: 'zzzz', encoding: 'hex' }, {})
  assert.equal(badHex.status, 400)
  const badB64 = await idlDecodeEndpoint.handler({ programId: RAYDIUM_CPMM, data: 'not*base64!', encoding: 'base64' }, {})
  assert.equal(badB64.status, 400)
  const badEnc = await idlDecodeEndpoint.handler({ programId: RAYDIUM_CPMM, data: '0x01', encoding: 'utf32' }, {})
  assert.equal(badEnc.status, 400)
  const oversized = await idlDecodeEndpoint.handler({
    programId: RAYDIUM_CPMM,
    data: 'aa'.repeat(5000),
    encoding: 'hex',
  }, {})
  assert.equal(oversized.status, 400)

  // 6. Malformed on-chain zlib / RPC failure never leaks secrets or throws 500
  clearOnchainIdlCache()
  const unknownProg = key(199)
  const SECRET_URL = 'https://secret-rpc.example/?api-key=TOPSECRETKEY999999'
  const failingFetch: typeof fetch = (async () => {
    throw new Error(`connect ECONNREFUSED ${SECRET_URL}`)
  }) as typeof fetch
  const failRes = await idlDecodeEndpoint.handler(
    { programId: unknownProg },
    { rpcUrl: SECRET_URL, fetch: failingFetch },
  )
  assert.equal(failRes.status, 404)
  const serialized = JSON.stringify(failRes.body)
  assert.ok(!serialized.includes('TOPSECRETKEY999999'), 'must never leak secret RPC credentials')
  assert.ok(!serialized.includes('at '), 'must never leak stack traces')

  // Corrupted zlib payload on-chain is caught gracefully (no 500)
  clearOnchainIdlCache()
  const corruptHeader = Buffer.alloc(60)
  corruptHeader.writeUInt32LE(16, 40)
  corruptHeader.fill(0xff, 44, 60)
  const corruptFetch: typeof fetch = (async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { value: { data: [corruptHeader.toString('base64'), 'base64'] } },
    })) as typeof fetch
  const corruptRes = await idlDecodeEndpoint.handler(
    { programId: key(200) },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: corruptFetch },
  )
  assert.equal(corruptRes.status, 404)
  assert.match(String(corruptRes.body.error), /zlib/i)
})
