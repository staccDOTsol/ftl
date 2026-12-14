import assert from 'node:assert/strict'
import { test } from 'node:test'
import zlib from 'node:zlib'
import bs58 from 'bs58'
import { Keypair, PublicKey } from '@solana/web3.js'
import defaultExport, {
  composerLearnEndpoint,
  endpoint,
  type X402HandlerContext,
} from '../src/x402/endpoints/composer-learn.ts'
import { LP_ZAP_DECLARED_PROGRAM_ID } from '../src/solana/compose.ts'
import { validPublicKey } from '../src/solana/router.ts'

const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey.toBase58()
const TARGET_PROG = Keypair.fromSeed(new Uint8Array(32).fill(19)).publicKey.toBase58()
const TARGET_IDL_PROG = Keypair.fromSeed(new Uint8Array(32).fill(31)).publicKey.toBase58()
const PROGRAM_DATA = Keypair.fromSeed(new Uint8Array(32).fill(37)).publicKey
const UPGRADE_AUTH = Keypair.fromSeed(new Uint8Array(32).fill(41)).publicKey
const CONST_PDA = Keypair.fromSeed(new Uint8Array(32).fill(23)).publicKey.toBase58()
const SAMPLE_MINT = Keypair.fromSeed(new Uint8Array(32).fill(29)).publicKey.toBase58()
const CUSTOM_COMPOSER = Keypair.fromSeed(new Uint8Array(32).fill(53)).publicKey.toBase58()
const ORCA_WHIRLPOOL = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const BPF_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111'

const DISC = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]
const SAMPLE_IX_DATA = bs58.encode(Buffer.from([...DISC, 0x01, 0x02]))

function makeProgramAccountData(programDataPubkey: PublicKey): string {
  const buf = Buffer.alloc(36)
  buf.writeUInt32LE(2, 0)
  programDataPubkey.toBuffer().copy(buf, 4)
  return buf.toString('base64')
}

function makeProgramDataHeader(slot: bigint, authority: PublicKey): string {
  const buf = Buffer.alloc(45)
  buf.writeUInt32LE(3, 0)
  buf.writeBigUInt64LE(slot, 4)
  buf[12] = 1
  authority.toBuffer().copy(buf, 13)
  return buf.toString('base64')
}

function makeCompressedAnchorIdlAccount(idlObj: Record<string, unknown>): string {
  const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(idlObj), 'utf8'))
  const buf = Buffer.alloc(44 + compressed.length)
  buf.writeUInt32LE(compressed.length, 40)
  compressed.copy(buf, 44)
  return buf.toString('base64')
}

async function anchorIdlAddress(programId: string): Promise<string> {
  const pid = new PublicKey(programId)
  const [base] = PublicKey.findProgramAddressSync([], pid)
  const addr = await PublicKey.createWithSeed(base, 'anchor:idl', pid)
  return addr.toBase58()
}

const IDL_ACCOUNT_ADDR = await anchorIdlAddress(TARGET_IDL_PROG)
const SAMPLE_ONCHAIN_IDL = {
  address: TARGET_IDL_PROG,
  metadata: { name: 'sample_vault', version: '1.2.3' },
  instructions: [
    {
      name: 'deposit_vault',
      discriminator: DISC,
      accounts: [
        { name: 'payer', signer: true, writable: true },
        { name: 'vault', signer: false, writable: true },
      ],
      args: [{ name: 'amount', type: 'u64' }],
    },
  ],
}

function createFakeRpc(activeProgramId: string): typeof fetch {
  return (async (_input: any, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    if (req.method === 'getAccountInfo') {
      const target = req.params?.[0]
      if (target === TARGET_PROG || target === TARGET_IDL_PROG || target === ORCA_WHIRLPOOL) {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            value: {
              executable: true,
              owner: BPF_LOADER,
              lamports: 1_141_440,
              data: [makeProgramAccountData(PROGRAM_DATA), 'base64'],
            },
          },
        })
      }
      if (target === PROGRAM_DATA.toBase58()) {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            value: {
              executable: false,
              owner: BPF_LOADER,
              lamports: 2_000_000,
              space: 392_128,
              data: [makeProgramDataHeader(401_234_567n, UPGRADE_AUTH), 'base64'],
            },
          },
        })
      }
      if (target === IDL_ACCOUNT_ADDR) {
        return Response.json({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            value: {
              executable: false,
              owner: TARGET_IDL_PROG,
              lamports: 100_000,
              data: [makeCompressedAnchorIdlAccount(SAMPLE_ONCHAIN_IDL), 'base64'],
            },
          },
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
              accountKeys: [PAYER, CONST_PDA, activeProgramId, SPL_TOKEN],
              instructions: [{ programIdIndex: 2, accounts: [0, 1, 3], data: SAMPLE_IX_DATA }],
            },
          },
          meta: {
            innerInstructions: [
              {
                index: 0,
                instructions: [
                  { programIdIndex: 3, accounts: [0, 1], data: bs58.encode(Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0])) },
                ],
              },
            ],
            preTokenBalances: [{ mint: SAMPLE_MINT }],
            postTokenBalances: [{ mint: SAMPLE_MINT }],
          },
        },
      })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: [] })
  }) as typeof fetch
}

test('descriptor satisfies X402EndpointSpec and pay v0.30.0 compliance', () => {
  assert.equal(composerLearnEndpoint, endpoint)
  assert.equal(composerLearnEndpoint, defaultExport)
  assert.equal(composerLearnEndpoint.id, 'composer-learn')
  assert.equal(composerLearnEndpoint.path, '/api/x402/composer/learn')
  assert.equal(composerLearnEndpoint.method, 'POST')
  assert.equal(composerLearnEndpoint.priceUsdcMicro, 800)
  assert.ok(composerLearnEndpoint.priceUsdcMicro >= 100)

  const summary = composerLearnEndpoint.summary
  assert.ok(summary.length >= 24 && summary.length <= 63, `summary length ${summary.length} must be 24..63`)
  assert.match(summary, /^[A-Z][a-z]+ /, 'summary must begin with a leading action verb')
  assert.ok(composerLearnEndpoint.description.length > 20)
  assert.ok(Array.isArray(composerLearnEndpoint.tags) && composerLearnEndpoint.tags.length >= 2)
  assert.ok(validPublicKey(composerLearnEndpoint.inputExample.programId))
  assert.equal(typeof composerLearnEndpoint.inputSchema, 'object')
  assert.equal(typeof composerLearnEndpoint.outputSchema, 'object')
  assert.equal(typeof composerLearnEndpoint.handler, 'function')
})

test('happy path: reverse-engineers target program with ProgramData, discriminators, CPIs, focusAccounts, and callable recipes', async () => {
  const ctx: X402HandlerContext = {
    rpcUrl: 'https://rpc.holosol.xyz/',
    fetch: createFakeRpc(TARGET_PROG),
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
  }
  const res = await composerLearnEndpoint.handler(
    {
      programId: TARGET_PROG,
      limit: 5,
      maxRecipes: 2,
      payer: PAYER,
      focusAccounts: [CONST_PDA],
    },
    ctx,
  )

  assert.equal(res.status, 200)
  const body = res.body as any
  assert.equal(body.ok, true)
  assert.equal(body.address, TARGET_PROG)
  assert.equal(body.program.executable, true)
  assert.equal(body.program.programData, PROGRAM_DATA.toBase58())
  assert.equal(body.program.lastDeploySlot, 401_234_567)
  assert.equal(body.program.upgradeAuthority, UPGRADE_AUTH.toBase58())
  assert.equal(body.program.dataSpace, 392_128)
  assert.equal(body.evidence.signaturesSampled, 2)
  assert.equal(body.evidence.instructionsLearned, 1)
  assert.equal(body.evidence.source, 'holosol-greedy-research')

  assert.equal(body.instructions.length, 1)
  assert.deepEqual(body.instructions[0].discriminator, DISC)
  assert.equal(body.instructions[0].discriminatorHex, '1122334455667788')
  assert.equal(body.instructions[0].accounts[1].address, CONST_PDA)
  assert.deepEqual(body.instructions[0].matchedFocusAccounts, [CONST_PDA])
  assert.ok(body.cpiCallees.some((c: any) => c.program === SPL_TOKEN && c.name === 'SPL Token'))
  assert.ok(body.mintsObserved.includes(SAMPLE_MINT))

  assert.equal(body.recipes.length, 2)
  assert.equal(body.recipes[0].composeViaLpZap, LP_ZAP_DECLARED_PROGRAM_ID)
  assert.equal(body.recipes[0].composerFeeBps, 1)
  assert.equal(body.recipes[0].batchRequest.endpoint, '/api/x402/composer/batch')
  assert.equal(body.recipes[0].batchRequest.payer, PAYER)
  assert.equal(body.recipes[0].batchRequest.instructions.length, 1)
  assert.equal(body.recipes[1].intentRequest.endpoint, '/api/x402/composer/intent')
  assert.equal(body.recipes[1].intentRequest.payer, PAYER)

  assert.equal(body.composer.programId, LP_ZAP_DECLARED_PROGRAM_ID)
  assert.equal(body.composer.feeBps, 1)
  assert.equal(body.composer.selfComposeDisallowed, true)
})

test('happy path: parallel on-chain Anchor IDL inflate and shipped DEX IDL summary', async () => {
  const onchainRes = await composerLearnEndpoint.handler(
    { programId: TARGET_IDL_PROG, limit: 4, includeIdl: true },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: createFakeRpc(TARGET_IDL_PROG) },
  )
  assert.equal(onchainRes.status, 200)
  const onchain = onchainRes.body as any
  assert.equal(onchain.hasPublishedIdl, true)
  assert.equal(onchain.idlInstructionCount, 1)
  assert.equal(onchain.idlSummary.name, 'sample_vault')
  assert.equal(onchain.idlSummary.version, '1.2.3')
  assert.equal(onchain.instructions[0].name, 'deposit_vault')
  assert.equal(onchain.instructions[0].nameSource, 'idl')

  const shippedRes = await composerLearnEndpoint.handler(
    { programId: ORCA_WHIRLPOOL, limit: 2, includeIdl: true },
    { rpcUrl: 'https://rpc.holosol.xyz/', fetch: createFakeRpc(ORCA_WHIRLPOOL) },
  )
  assert.equal(shippedRes.status, 200)
  const shipped = shippedRes.body as any
  assert.equal(shipped.recognizedAs, 'orca')
  assert.equal(shipped.hasPublishedIdl, true)
  assert.ok(shipped.idlInstructionCount > 0)
  assert.ok(shipped.idlSummary.instructionCount > 0)
})

test('adversarial: rejects self-compose of lp-zap program with HTTP 400', async () => {
  const ctx: X402HandlerContext = {
    rpcUrl: 'https://rpc.holosol.xyz/',
    fetch: createFakeRpc(TARGET_PROG),
  }

  const direct = await composerLearnEndpoint.handler({ programId: LP_ZAP_DECLARED_PROGRAM_ID }, ctx)
  assert.equal(direct.status, 400)
  assert.equal(direct.body.ok, false)
  assert.equal(direct.body.code, 'SELF_COMPOSE_DISALLOWED')
  assert.match(String(direct.body.error), /Self-composition/i)

  const customCtx = { ...ctx, composerProgramId: CUSTOM_COMPOSER }
  const customDirect = await composerLearnEndpoint.handler({ programId: CUSTOM_COMPOSER }, customCtx)
  assert.equal(customDirect.status, 400)
  assert.equal(customDirect.body.code, 'SELF_COMPOSE_DISALLOWED')

  const badPayer = await composerLearnEndpoint.handler(
    { programId: TARGET_PROG, payer: LP_ZAP_DECLARED_PROGRAM_ID },
    ctx,
  )
  assert.equal(badPayer.status, 400)
  assert.equal(badPayer.body.code, 'SELF_COMPOSE_DISALLOWED')

  const badFocus = await composerLearnEndpoint.handler(
    { programId: TARGET_PROG, focusAccounts: [LP_ZAP_DECLARED_PROGRAM_ID] },
    ctx,
  )
  assert.equal(badFocus.status, 400)
  assert.equal(badFocus.body.code, 'SELF_COMPOSE_DISALLOWED')

  const badNestedStep = await composerLearnEndpoint.handler(
    { programId: TARGET_PROG, instructions: [{ programId: LP_ZAP_DECLARED_PROGRAM_ID }] },
    ctx,
  )
  assert.equal(badNestedStep.status, 400)
  assert.equal(badNestedStep.body.code, 'SELF_COMPOSE_DISALLOWED')
})

test('adversarial: rejects invalid pubkeys, malformed bodies, proto pollution, and unbounded arrays', async () => {
  const ctx: X402HandlerContext = {
    rpcUrl: 'https://rpc.holosol.xyz/',
    fetch: createFakeRpc(TARGET_PROG),
  }

  const cases: Array<[string, any]> = [
    ['null body', null],
    ['array body', []],
    ['missing programId', {}],
    ['non-string programId', { programId: 12345 }],
    ['invalid base58 programId', { programId: 'not-a-valid-solana-pubkey-0OIl!' }],
    ['short programId', { programId: '1111111111111111111111111111111' }],
    ['proto pollution key', JSON.parse(`{"programId":"${TARGET_PROG}","__proto__":{"polluted":true}}`)],
    ['limit below 1', { programId: TARGET_PROG, limit: 0 }],
    ['limit above 20', { programId: TARGET_PROG, limit: 21 }],
    ['float limit', { programId: TARGET_PROG, limit: 2.5 }],
    ['string limit', { programId: TARGET_PROG, limit: '5' }],
    ['maxRecipes above 8', { programId: TARGET_PROG, maxRecipes: 9 }],
    ['maxRecipes zero', { programId: TARGET_PROG, maxRecipes: 0 }],
    ['non-boolean includeIdl', { programId: TARGET_PROG, includeIdl: 'yes' }],
    ['invalid payer', { programId: TARGET_PROG, payer: 'invalid-payer' }],
    ['non-array focusAccounts', { programId: TARGET_PROG, focusAccounts: CONST_PDA }],
    ['focusAccounts > 8', { programId: TARGET_PROG, focusAccounts: Array.from({ length: 9 }, () => CONST_PDA) }],
    ['focusAccounts invalid pubkey', { programId: TARGET_PROG, focusAccounts: [CONST_PDA, 'bad-key'] }],
    ['steps > 8', { programId: TARGET_PROG, steps: Array.from({ length: 9 }, () => ({ programId: TARGET_PROG })) }],
    ['instructions > 8', { programId: TARGET_PROG, instructions: Array.from({ length: 9 }, () => ({ programId: TARGET_PROG })) }],
  ]

  for (const [label, payload] of cases) {
    const res = await composerLearnEndpoint.handler(payload, ctx)
    assert.equal(res.status, 400, `${label} should return HTTP 400`)
    assert.equal(res.body.ok, false, `${label} should set ok=false`)
    assert.equal(typeof res.body.error, 'string', `${label} should include error string`)
    assert.equal(typeof res.body.code, 'string', `${label} should include error code`)
  }
})

test('error hygiene: catches upstream throws without 500 or leaking secrets, tokens, URLs, IPs, paths, or stacks', async () => {
  const leakErr = new Error(
    'RPC failed at https://mainnet.helius-rpc.com/?api-key=supersecretkey123 Bearer holo_live_tok_987654321 10.20.30.40:8899 /Users/stacc/private/server.ts:99\n    at Object.secretFn (/Users/stacc/private/server.ts:99:11)',
  )
  const res = await composerLearnEndpoint.handler(
    { programId: TARGET_PROG },
    {
      composer: {
        learnProgram: async () => {
          throw leakErr
        },
      },
    },
  )

  assert.equal(res.status, 502)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.code, 'LEARN_FAILED')
  assert.equal('stack' in res.body, false)

  const serialized = JSON.stringify(res.body)
  assert.doesNotMatch(serialized, /supersecretkey123/)
  assert.doesNotMatch(serialized, /holo_live_tok_987654321/)
  assert.doesNotMatch(serialized, /helius-rpc\.com/)
  assert.doesNotMatch(serialized, /10\.20\.30\.40/)
  assert.doesNotMatch(serialized, /\/Users\/stacc/)
  assert.doesNotMatch(serialized, /secretFn/)
})
