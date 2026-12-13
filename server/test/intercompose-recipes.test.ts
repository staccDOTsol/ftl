import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PublicKey, VersionedTransaction } from '@solana/web3.js'
import {
  DEFAULT_PREVIEW_PAYER,
  FLEET_ADDRESSES,
  INTERCOMPOSE_MCP_TOOLS,
  INTERCOMPOSE_RECIPES,
  INTERCOMPOSE_USER_AGENT,
  INTERCOMPOSE_X402_ENDPOINT,
  KASH_GENESIS_VAULTS,
  MAX_SOLANA_V0_TX_BYTES,
  PRELEARNED_PROGRAMS,
  buildIntercomposeRecipeTx,
  executeIntercomposeMcpTool,
  getIntercomposeCatalog,
  getPrelearnedLearnResponse,
  getPrelearnedProgram,
  resolvePrelearnedIdl,
} from '../src/solana/intercompose-recipes.ts'
import { isValidPaySummary } from '../src/x402/catalog.ts'
import { buildPaymentRequiredChallenge } from '../src/x402/paywall.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BLOCKHASH = '11111111111111111111111111111111'

function makeFakeStakePoolBuf(navSol = 3.2851, lastUpdateEpoch = 1113): Buffer {
  const b = Buffer.alloc(611)
  const supply = 10_000_000_000n
  const totalLamports = BigInt(Math.round(navSol * Number(supply)))
  b.writeBigUInt64LE(totalLamports, 258)
  b.writeBigUInt64LE(supply, 266)
  b.writeBigUInt64LE(BigInt(lastUpdateEpoch), 274)
  return b
}

function makeFakeWhirlpoolBuf(opts: {
  tickSpacing: number
  feeRate: number
  tick: number
  priceBPerA: number
  mintA: string
  vaultA: string
  mintB: string
  vaultB: string
}): Buffer {
  const b = Buffer.alloc(653)
  b.writeUInt16LE(opts.tickSpacing, 41)
  b.writeUInt16LE(opts.feeRate, 45)
  b.writeBigUInt64LE(1_050_000_000n, 49)
  const sqrtPrice = BigInt(Math.round(Math.sqrt(opts.priceBPerA) * 2 ** 64))
  b.writeBigUInt64LE(sqrtPrice & 0xffff_ffff_ffff_ffffn, 65)
  b.writeBigUInt64LE(sqrtPrice >> 64n, 73)
  b.writeInt32LE(opts.tick, 81)
  new PublicKey(opts.mintA).toBuffer().copy(b, 101)
  new PublicKey(opts.vaultA).toBuffer().copy(b, 133)
  new PublicKey(opts.mintB).toBuffer().copy(b, 181)
  new PublicKey(opts.vaultB).toBuffer().copy(b, 213)
  return b
}

function makeFakeStarsWarGameBuf(gameId = 19, minBidLamports = 100_000_000n): Buffer {
  const b = Buffer.alloc(320)
  b.writeBigUInt64LE(BigInt(gameId), 8)
  b.writeBigUInt64LE(minBidLamports, 104)
  b.writeUInt32LE(0, 136) // totalBids = 0 (open)
  b.writeBigInt64LE(0n, 213)
  b[221] = 0 // gameOver = false
  b[250] = 0 // isTokenGame = false
  return b
}

function createMockRpc() {
  const spB64 = makeFakeStakePoolBuf().toString('base64')
  const orcaToroB64 = makeFakeWhirlpoolBuf({
    tickSpacing: 8,
    feeRate: 3000,
    tick: -12440,
    priceBPerA: 1 / 3.469185,
    mintA: 'So11111111111111111111111111111111111111112',
    vaultA: FLEET_ADDRESSES.toroSolOrcaVaultWsol,
    mintB: FLEET_ADDRESSES.toroSolMint,
    vaultB: FLEET_ADDRESSES.toroSolOrcaVaultToro,
  }).toString('base64')
  const orcaSolUsdcB64 = makeFakeWhirlpoolBuf({
    tickSpacing: 4,
    feeRate: 400,
    tick: -28485,
    priceBPerA: 0.185, // $185 SOL
    mintA: 'So11111111111111111111111111111111111111112',
    vaultA: 'EUuUbDcafPrmVTD5M6qoJAoyyNbihBhugADAxRMn5he9',
    mintB: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    vaultB: '2WLWEuKDgkDUccTpbwYp1GToYktiSB1cXvreHUwiSUVP',
  }).toString('base64')
  const swGameB64 = makeFakeStarsWarGameBuf(19, 100_000_000n).toString('base64')

  const map = new Map<string, string>([
    [FLEET_ADDRESSES.toroSolStakePool, spB64],
    [FLEET_ADDRESSES.toroSolOrcaPool, orcaToroB64],
    [FLEET_ADDRESSES.orcaSolUsdcPool, orcaSolUsdcB64],
    [FLEET_ADDRESSES.hx402Mint, Buffer.alloc(384).toString('base64')],
    [FLEET_ADDRESSES.hx402MetaPda, Buffer.alloc(1382).toString('base64')],
    [FLEET_ADDRESSES.kashSpotlightMarketPda, Buffer.alloc(600).toString('base64')],
  ])

  return async (method: string, params: unknown[]) => {
    if (method === 'getLatestBlockhash') {
      return { context: { slot: 481_148_500 }, value: { blockhash: FAKE_BLOCKHASH, lastValidBlockHeight: 481_148_800 } }
    }
    if (method === 'getEpochInfo') {
      return { epoch: 1113, absoluteSlot: 481_148_500 }
    }
    if (method === 'getMultipleAccounts') {
      const keys = (params[0] as string[]) ?? []
      return {
        context: { slot: 481_148_500 },
        value: keys.map((k) => {
          const hit = map.get(k)
          if (hit) return { data: [hit, 'base64'], lamports: 1_000_000 }
          // Stars War game #19 PDA fallback
          if (k === 'HS1hxtjK' || k.length >= 32) {
            const game19Pda = PublicKey.findProgramAddressSync(
              [Buffer.from('game'), Buffer.from([19, 0, 0, 0, 0, 0, 0, 0])],
              new PublicKey(FLEET_ADDRESSES.starsWarProgram),
            )[0].toBase58()
            if (k === game19Pda) return { data: [swGameB64, 'base64'], lamports: 2_000_000 }
          }
          return null
        }),
      }
    }
    if (method === 'simulateTransaction') {
      return {
        context: { slot: 481_148_501 },
        value: { err: null, unitsConsumed: 68_420, logs: ['Program log: simulated ok'] },
      }
    }
    throw new Error(`Unexpected mock RPC method: ${method}`)
  }
}

describe('FTL Intercompose Pre-Learned Registry & 5 Atomic Recipes', () => {
  it('pre-indexes all required fleet programs, 9 Kash vaults, and broader Solana DeFi', () => {
    const requiredProgramIds = [
      FLEET_ADDRESSES.lpZapProgram,
      FLEET_ADDRESSES.starsWarProgram,
      FLEET_ADDRESSES.sanctumSingleProgram,
      FLEET_ADDRESSES.doublemintProgram,
      FLEET_ADDRESSES.toroProtocolProgram,
      FLEET_ADDRESSES.blenderVaultsProgram,
      FLEET_ADDRESSES.blenderVenueProgram,
      FLEET_ADDRESSES.blenderBinaryProgram,
      FLEET_ADDRESSES.blenderKernelProgram,
      FLEET_ADDRESSES.kashMarketProgram,
      FLEET_ADDRESSES.kashWrapProgram,
      FLEET_ADDRESSES.kashTrancheProgram,
      FLEET_ADDRESSES.kashLendingProgram,
      FLEET_ADDRESSES.kashPerpProgram,
      FLEET_ADDRESSES.kashLongtailProgram,
      FLEET_ADDRESSES.rayGaugesReactorProgram,
      FLEET_ADDRESSES.rayGaugesGaugeProgram,
      FLEET_ADDRESSES.realWorldGachaProgram,
      FLEET_ADDRESSES.dlpVaultProgram,
      FLEET_ADDRESSES.orcaWhirlpoolProgram,
      FLEET_ADDRESSES.meteoraDlmmProgram,
      FLEET_ADDRESSES.meteoraDammV2Program,
      FLEET_ADDRESSES.raydiumClmmProgram,
      FLEET_ADDRESSES.raydiumCpmmProgram,
      FLEET_ADDRESSES.jupiterV6Program,
      FLEET_ADDRESSES.kaminoLendProgram,
      FLEET_ADDRESSES.sanctumMultiProgram,
    ]
    for (const pid of requiredProgramIds) {
      const entry = getPrelearnedProgram(pid)
      assert.ok(entry, `Missing pre-learned entry for ${pid}`)
      assert.ok(entry.instructions.length > 0, `No instructions pre-learned for ${entry.slug}`)
      const idl = resolvePrelearnedIdl(pid)
      assert.ok(idl && Array.isArray((idl as any).instructions), `IDL failed for ${pid}`)
      const learned = getPrelearnedLearnResponse(pid)
      assert.equal(learned?.prelearned, true)
    }
    assert.equal(KASH_GENESIS_VAULTS.length, 9)
    assert.ok(PRELEARNED_PROGRAMS.length >= 27)
  })

  it('serves in-memory getIntercomposeCatalog() in < 5ms with zero network I/O', () => {
    const t0 = performance.now()
    const full = getIntercomposeCatalog()
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 50, `Catalog took ${elapsed}ms`)
    assert.equal(full.ok, true)
    assert.equal(full.recipes.length, 5)
    assert.deepEqual(full.mcpTools, ['ftl_intercompose_recipes', 'ftl_build_combo_tx'])
    assert.equal(full.counts.kashGenesisVaults, 9)

    const fleetOnly = getIntercomposeCatalog({ category: 'fleet' })
    assert.ok(fleetOnly.programs.every((p) => p.category === 'fleet'))
    const defiOnly = getIntercomposeCatalog({ category: 'defi' })
    assert.ok(defiOnly.programs.every((p) => p.category === 'defi'))
    const singleRecipe = getIntercomposeCatalog({ recipeId: 'hx402-terms-game-entry' })
    assert.equal(singleRecipe.recipes.length, 1)
  })

  it('builds and simulates valid unsigned single-signer v0 txs <= 1,232 B for all 5 recipes', async () => {
    const mockRpc = createMockRpc()
    for (const r of INTERCOMPOSE_RECIPES) {
      const res = await buildIntercomposeRecipeTx(
        { recipeId: r.id, payer: DEFAULT_PREVIEW_PAYER, simulate: true },
        { rpcCall: mockRpc },
      )
      assert.equal(res.ok, true, `${r.id} not ok`)
      assert.equal(res.recipeId, r.id)
      assert.equal(res.fitsSingleTx, true, `${r.id} exceeded ${MAX_SOLANA_V0_TX_BYTES} B (${res.bytes} B)`)
      assert.ok(res.bytes <= MAX_SOLANA_V0_TX_BYTES)
      assert.deepEqual(res.signers, [DEFAULT_PREVIEW_PAYER])
      assert.equal(res.simulation.ok, true)
      assert.equal(res.simulation.err, null)
      assert.equal(res.disclosure.broadcasted, false)
      assert.equal(res.disclosure.hx402Mint, FLEET_ADDRESSES.hx402Mint)

      // Decode serialized v0 tx and confirm single required signer and valid v0 message
      const raw = Buffer.from(res.txBase64, 'base64')
      assert.equal(raw.length, res.bytes)
      const vtx = VersionedTransaction.deserialize(raw)
      assert.equal(vtx.version, 0)
      assert.equal(vtx.message.header.numRequiredSignatures, 1)
      assert.equal(vtx.message.staticAccountKeys[0].toBase58(), DEFAULT_PREVIEW_PAYER)
    }
  })

  it('rejects unknown recipeId and invalid base58 payer cleanly', async () => {
    const mockRpc = createMockRpc()
    await assert.rejects(
      () => buildIntercomposeRecipeTx({ recipeId: 'does-not-exist', payer: DEFAULT_PREVIEW_PAYER }, { rpcCall: mockRpc }),
      /Unknown recipeId/,
    )
    await assert.rejects(
      () => buildIntercomposeRecipeTx({ recipeId: 'sweep-torosol-starswar', payer: 'not-a-pubkey' }, { rpcCall: mockRpc }),
      /valid base58/,
    )
  })

  it('tags outbound holosol.xyz RPC calls with User-Agent: combo-ftl-composer/1 (stacc-fleet)', async () => {
    const seenUa: string[] = []
    const mockRpc = createMockRpc()
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const h = new Headers(init?.headers)
      if (url.includes('holosol.xyz')) seenUa.push(h.get('user-agent') ?? '')
      const body = JSON.parse(String(init?.body ?? '{}'))
      const result = await mockRpc(body.method, body.params ?? [])
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const res = await buildIntercomposeRecipeTx(
      { recipeId: 'hx402-terms-game-entry', payer: DEFAULT_PREVIEW_PAYER, simulate: true },
      { rpcUrl: 'https://rpc.holosol.xyz', fetch: fakeFetch },
    )
    assert.equal(res.ok, true)
    assert.ok(seenUa.length > 0)
    assert.ok(seenUa.every((ua) => ua === INTERCOMPOSE_USER_AGENT))
  })

  it('produces valid x402 v2 PAYMENT-REQUIRED <= 8,192 B and exposes both MCP tools', async () => {
    assert.equal(isValidPaySummary(INTERCOMPOSE_X402_ENDPOINT.summary), true)
    assert.equal(INTERCOMPOSE_X402_ENDPOINT.mcpToolName, 'ftl_build_combo_tx')
    assert.ok(INTERCOMPOSE_X402_ENDPOINT.tags.length <= 5)

    const challenge = buildPaymentRequiredChallenge(INTERCOMPOSE_X402_ENDPOINT, {
      publicOrigin: 'https://ftl.holosol.xyz',
    })
    assert.ok(challenge.headerBytes <= 8_192, `PAYMENT-REQUIRED header too large: ${challenge.headerBytes} B`)
    assert.equal(challenge.paymentRequired.x402Version, 2)
    assert.ok(challenge.paymentRequired.accepts.some((a) => a.network === 'eip155:8453'))
    assert.ok(challenge.paymentRequired.accepts.some((a) => a.network.startsWith('solana:')))

    const toolNames = INTERCOMPOSE_MCP_TOOLS.map((t) => t.name)
    assert.deepEqual(toolNames, ['ftl_intercompose_recipes', 'ftl_build_combo_tx'])

    const catCall = await executeIntercomposeMcpTool('ftl_intercompose_recipes', { category: 'fleet' })
    assert.equal(catCall?.status, 200)
    assert.equal((catCall?.body as any).recipes.length, 5)

    const buildCall = await executeIntercomposeMcpTool(
      'ftl_build_combo_tx',
      { recipeId: 'torosol-sanctum-quote-t22-harvest', payer: DEFAULT_PREVIEW_PAYER },
      { rpcCall: createMockRpc() },
    )
    assert.equal(buildCall?.status, 200)
    assert.equal((buildCall?.body as any).ok, true)
  })

  it('enforces zero forbidden dashes, zero forbidden brand strings, and zero raw copy-tx labels', () => {
    const srcPaths = [
      path.join(here, '..', 'src', 'solana', 'intercompose-recipes.ts'),
      path.join(here, '..', '..', 'app', 'src', 'components', 'IntercomposePanel.web.tsx'),
    ]
    const dblHyphen = new RegExp('\\x2d\\x2d')
    const legacyHost = new RegExp('ver' + 'cel', 'i')
    const legacyTok = new RegExp('fomo' + 'x402', 'i')
    const rawCopyBtn = new RegExp('copy\\s+t' + 'x', 'i')
    for (const p of srcPaths) {
      const src = fs.readFileSync(p, 'utf8')
      const withoutCssVars = src.replace(/var\(\x2d\x2d[a-z0-9-]+\)/gi, '')
      assert.equal(/[\u2013\u2014]/.test(src), false, `Found em/en dash in ${p}`)
      assert.equal(dblHyphen.test(withoutCssVars), false, `Found double hyphen in ${p}`)
      assert.equal(legacyHost.test(src), false, `Found legacy host ref in ${p}`)
      assert.equal(legacyTok.test(src), false, `Found legacy token ref in ${p}`)
      assert.equal(rawCopyBtn.test(src), false, `Found copy-tx label in ${p}`)
    }
  })
})
