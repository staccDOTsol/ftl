import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { Keypair, PublicKey } from '@solana/web3.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ftl-x402-games-'))
process.env.DATA_DIR = tmp
const { db } = await import('../src/db.ts')
const { buildFtlGamesCatalog, FTL_GAME_ENDPOINTS, gameCopyLpEndpoint, gameFeeSniperEndpoint, gameKellyLpEndpoint } = await import('../src/x402/games.ts')
const { buildPaymentRequiredChallenge, validateEndpointSpec } = await import('../src/x402/paywall.ts')
const { startApi } = await import('../src/api.ts')

const WALLET = Keypair.fromSeed(new Uint8Array(32).fill(31)).publicKey.toBase58()
const POOL = Keypair.fromSeed(new Uint8Array(32).fill(32)).publicKey.toBase58()
const TOKEN = Keypair.fromSeed(new Uint8Array(32).fill(33)).publicKey.toBase58()
const LP_ZAP = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
const BLOCKHASH = new PublicKey('11111111111111111111111111111111').toBase58()
const NOW = Date.now()

// Seed real Solana firehose rows into isolated temp DB
db.prepare(`INSERT INTO tokens(chain,address,symbol,name,pools,funded_pools,lp_wallets,events,last_ts,score,flags) VALUES('solana',?,'TEST','Test Token',1,1,1,3,?,50,'[]')`).run(TOKEN, NOW)
db.prepare(`INSERT INTO pools(chain,address,venue,token,quote,fee_bps,created_ts,creator,init_tx,liq_events,funded) VALUES('solana',?,'meteora-dlmm',?,'So11111111111111111111111111111111111111112',100,?,?, 'sigInit111111111111111111111111111111111111111111111111111111111111111111111111111111111',3,1)`).run(POOL, TOKEN, NOW - 60_000, WALLET)
db.prepare(`INSERT INTO events(id,chain,kind,stage,lane,venue,ix,pool,token,quote,wallet,amounts,quote_ui,fee_bps,tx,slot,ts,flags) VALUES('ev1','solana','liq_add','confirmed','geyser-primary','meteora-dlmm','add_liquidity',?,?,'So11111111111111111111111111111111111111112',?,'[]',12.5,100,'sigAdd1111111111111111111111111111111111111111111111111111111111111111111111111111111111',481049100,?,'[]')`).run(POOL, TOKEN, WALLET, NOW - 10_000)
db.prepare(`INSERT INTO events(id,chain,kind,stage,lane,venue,ix,pool,token,quote,wallet,amounts,quote_ui,fee_bps,tx,slot,ts,flags) VALUES('ev2','solana','liq_add','confirmed','geyser-primary','meteora-dlmm','add_liquidity',?,?,'So11111111111111111111111111111111111111112',?,'[]',8.0,100,'sigAdd2222222222222222222222222222222222222222222222222222222222222222222222222222222222',481049105,?,'[]')`).run(POOL, TOKEN, WALLET, NOW - 5_000)

const server = startApi(0)
await once(server, 'listening')
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
after(async () => {
  server.closeAllConnections()
  server.close()
  await once(server, 'close')
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('all 3 FTL game endpoints pass x402 v2 & pay v0.30.0 schema and header bounds', () => {
  assert.equal(FTL_GAME_ENDPOINTS.length, 3)
  for (const ep of FTL_GAME_ENDPOINTS) {
    assert.deepEqual(validateEndpointSpec(ep), [], `validation failed for ${ep.id}`)
    assert.ok(ep.summary.length >= 24 && ep.summary.length <= 63, `summary length out of bounds: ${ep.summary}`)
    assert.ok(ep.priceUsdcMicro >= 100)
    const challenge = buildPaymentRequiredChallenge(ep)
    assert.ok(challenge.headerValue.length <= 12_288, `PAYMENT-REQUIRED too large for ${ep.id}: ${challenge.headerValue.length}`)
  }
})

test('GET /api/x402/games emits holosol.game.v1 with verifiable DB-derived proofs and verifyCurl', async () => {
  const r = await fetch(`${base}/api/x402/games`)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('access-control-allow-origin'), '*')
  const j = await r.json() as any
  assert.equal(j.schema, 'holosol.game.v1')
  assert.equal(j.product, 'ftl')
  assert.equal(j.slotOrBlock, 481049105)
  assert.equal(j.composerProgramId, LP_ZAP)
  assert.equal(j.composerFeeBps, 1)
  assert.equal(j.games.length, 3)
  assert.deepEqual(j.games.map((g: any) => g.id), ['ftl:copy-lp', 'ftl:fee-sniper', 'ftl:kelly-lp'])
  for (const g of j.games) {
    assert.equal(g.playableNow, true)
    assert.ok(g.expectedValueBps > 0, `expected positive EV for seeded 100bp pool on ${g.id}`)
    assert.ok(g.activeGameState && typeof g.activeGameState.slot === 'number')
    assert.ok(g.equilibrium && typeof g.equilibrium.strategy === 'string')
    assert.ok(g.proof.recentTxSigs.length >= 1)
    assert.match(g.verifyCurl, /^curl -s 'https:\/\/ftl\.holosol\.xyz\//)
  }
})

test('POST /api/x402/game/{copy-lp,fee-sniper,kelly-lp} enforce 402 on empty POST, work on trial, and build unsigned lp-zap v4 tx', async () => {
  // Empty POST -> 402 (scanner safe)
  for (const p of ['/api/x402/game/copy-lp', '/api/x402/game/fee-sniper', '/api/x402/game/kelly-lp']) {
    const r = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
      body: '{}',
    })
    assert.equal(r.status, 402, `empty POST to ${p} must return 402`)
  }

  // Trial calls with non-empty JSON -> 200 live DB-derived responses
  const r1 = await fetch(`${base}/api/x402/game/copy-lp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
    body: JSON.stringify({ windowHours: 24, limit: 5 }),
  })
  assert.equal(r1.status, 200)
  assert.equal(r1.headers.get('x-ftl-trial'), 'active')
  const j1 = await r1.json() as any
  assert.equal(j1.gameId, 'ftl:copy-lp')
  assert.equal(j1.signals[0].wallet, WALLET)
  assert.equal(j1.signals[0].inflowSol, 20.5)

  const r2 = await fetch(`${base}/api/x402/game/fee-sniper`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
    body: JSON.stringify({ windowHours: 6, limit: 5 }),
  })
  assert.equal(r2.status, 200)
  const j2 = await r2.json() as any
  assert.equal(j2.gameId, 'ftl:fee-sniper')
  assert.equal(j2.pools[0].pool, POOL)

  // Direct handler test with fake RPC to verify unsigned atomic lp-zap v4 tx generation + adversarial guards
  const fakeFetch: typeof fetch = (async (_u: any, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    if (req.method === 'getLatestBlockhash') {
      return Response.json({ jsonrpc: '2.0', id: 1, result: { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 999 } } })
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result: { value: { err: null, unitsConsumed: 19_500 } } })
  }) as typeof fetch

  const fakeCtx: any = {
    requestId: 'req-1',
    endpointId: 'game-kelly-lp',
    path: '/api/x402/game/kelly-lp',
    url: new URL('https://ftl.holosol.xyz/api/x402/game/kelly-lp'),
    headers: {},
    payment: { authKind: 'trial', settledAt: new Date().toISOString() },
    services: { db, rpcUrl: 'https://rpc.holosol.xyz/', fetch: fakeFetch, composerProgramId: LP_ZAP },
  }
  const kellyRes = await gameKellyLpEndpoint.handler({ capitalSol: 2, maxRiskBps: 2500, wallet: WALLET }, fakeCtx)
  assert.equal(kellyRes.status, 200)
  assert.ok((kellyRes.body.allocations as any[]).length >= 1)
  assert.equal((kellyRes.body.atomicTx as any).built, true)
  assert.equal((kellyRes.body.atomicTx as any).unsigned, true)
  assert.equal((kellyRes.body.atomicTx as any).composerProgramId, LP_ZAP)
  assert.equal((kellyRes.body.atomicTx as any).simulation.ok, true)

  // Adversarial: self-compose & invalid pubkey & negative capitalSol -> 400
  const selfComp = await gameCopyLpEndpoint.handler({ wallet: LP_ZAP }, fakeCtx)
  assert.equal(selfComp.status, 400)
  const badCap = await gameKellyLpEndpoint.handler({ capitalSol: -5 }, fakeCtx)
  assert.equal(badCap.status, 400)
  const badVenue = await gameFeeSniperEndpoint.handler({ venue: 'nonexistent-dex' }, fakeCtx)
  assert.equal(badVenue.status, 400)
  assert.equal(buildFtlGamesCatalog({ db }).schema, 'holosol.game.v1')
})
