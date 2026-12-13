import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Keypair } from '@solana/web3.js'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftl-x402-wallets-top-lps-'))
process.env.DATA_DIR = tmpDir

const {
  walletsTopLpsEndpoint,
  endpoint,
  default: defaultExport,
} = await import('../src/x402/endpoints/wallets-top-lps.ts')

const LP_ZAP = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
const SOL_MINT = 'So11111111111111111111111111111111111111112'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

function pk(): string {
  return Keypair.generate().publicKey.toBase58()
}

function createSchemaDb(): DatabaseSync {
  const mem = new DatabaseSync(':memory:')
  mem.exec(`
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      chain TEXT NOT NULL, kind TEXT NOT NULL, stage TEXT NOT NULL, lane TEXT NOT NULL,
      venue TEXT NOT NULL, ix TEXT NOT NULL,
      pool TEXT, token TEXT, quote TEXT, wallet TEXT NOT NULL,
      amounts TEXT NOT NULL, quote_ui REAL, fee_bps INTEGER,
      tx TEXT NOT NULL, slot INTEGER NOT NULL, ts INTEGER NOT NULL, confirmed_ts INTEGER,
      flags TEXT NOT NULL
    );
    CREATE TABLE pools (
      chain TEXT NOT NULL, address TEXT NOT NULL, venue TEXT NOT NULL,
      token TEXT, quote TEXT, mint_a TEXT, mint_b TEXT, fee_bps INTEGER,
      created_ts INTEGER, creator TEXT, init_tx TEXT,
      liq_events INTEGER NOT NULL DEFAULT 0, funded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chain, address)
    );
    CREATE TABLE tokens (
      chain TEXT NOT NULL, address TEXT NOT NULL,
      symbol TEXT, name TEXT, image TEXT, decimals INTEGER, meta_ts INTEGER,
      launched_ts INTEGER, launch_venue TEXT, launch_tx TEXT, creator TEXT,
      graduated_ts INTEGER, first_pool_ts INTEGER,
      pools INTEGER NOT NULL DEFAULT 0, funded_pools INTEGER NOT NULL DEFAULT 0,
      lp_wallets INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0, score REAL NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (chain, address)
    );
    CREATE TABLE wallets (
      chain TEXT NOT NULL, address TEXT NOT NULL, label TEXT,
      inits INTEGER NOT NULL DEFAULT 0, adds INTEGER NOT NULL DEFAULT 0, removes INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0, hits INTEGER NOT NULL DEFAULT 0,
      first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL,
      PRIMARY KEY (chain, address)
    );
    CREATE TABLE follows (
      user TEXT NOT NULL, kind TEXT NOT NULL, chain TEXT NOT NULL, address TEXT NOT NULL, ts INTEGER NOT NULL,
      PRIMARY KEY (user, kind, chain, address)
    );
  `)
  return mem
}

function seedFixture(nowMs: number) {
  const mem = createSchemaDb()
  const whaleApex = pk()
  const whaleInflow = pk()
  const whaleJit = pk()
  const followerA = pk()
  const followerB = pk()

  const tokenGood = pk()
  const tokenDlmm = pk()
  const tokenHoneypot = pk()
  const tokenUsdc = pk()

  const poolCpmm = pk()
  const poolDlmm = pk()
  const poolAmmV4 = pk()
  const poolHoneypot = pk()
  const poolUsdc = pk()

  // Seed tokens
  const insTok = mem.prepare(
    'INSERT INTO tokens (chain, address, symbol, name, decimals, pools, funded_pools, last_ts, flags) VALUES (?,?,?,?,?,?,?,?,?)',
  )
  insTok.run('solana', tokenGood, 'ALPHA', 'Alpha Token', 6, 2, 2, nowMs - 10_000, '[]')
  insTok.run('solana', tokenDlmm, 'BETA', 'Beta Coin', 9, 1, 1, nowMs - 20_000, '[]')
  insTok.run('solana', tokenHoneypot, 'TRAP', 'Trap Token', 6, 1, 1, nowMs - 30_000, '["honeypot_fee"]')
  insTok.run('solana', tokenUsdc, 'STBL', 'Stable Pair', 6, 1, 1, nowMs - 40_000, '[]')

  // Seed pools
  const insPool = mem.prepare(
    'INSERT INTO pools (chain, address, venue, token, quote, fee_bps, created_ts, creator, liq_events, funded) VALUES (?,?,?,?,?,?,?,?,?,?)',
  )
  insPool.run('solana', poolCpmm, 'raydium-cpmm', tokenGood, SOL_MINT, 25, nowMs - 60_000, whaleApex, 4, 1)
  insPool.run('solana', poolDlmm, 'meteora-dlmm', tokenDlmm, SOL_MINT, 20, nowMs - 50_000, whaleApex, 3, 1)
  insPool.run('solana', poolAmmV4, 'raydium-amm', tokenGood, SOL_MINT, 25, nowMs - 45_000, whaleInflow, 2, 1)
  insPool.run('solana', poolHoneypot, 'raydium-cpmm', tokenHoneypot, SOL_MINT, 7500, nowMs - 35_000, whaleInflow, 1, 1)
  insPool.run('solana', poolUsdc, 'orca', tokenUsdc, USDC_MINT, 30, nowMs - 25_000, whaleApex, 1, 1)

  // Seed wallets (historical hits/tokens)
  const insWallet = mem.prepare(
    'INSERT INTO wallets (chain, address, label, inits, adds, removes, tokens, hits, first_ts, last_ts) VALUES (?,?,?,?,?,?,?,?,?,?)',
  )
  insWallet.run('solana', whaleApex, 'Apex LP', 5, 12, 1, 10, 8, nowMs - 86_400_000 * 5, nowMs - 10_000)
  insWallet.run('solana', whaleInflow, 'Big Capital', 2, 4, 0, 10, 1, nowMs - 86_400_000 * 3, nowMs - 15_000)
  insWallet.run('solana', whaleJit, null, 0, 5, 5, 5, 0, nowMs - 86_400_000, nowMs - 5_000)

  // Seed follows
  const insFollow = mem.prepare(
    'INSERT INTO follows (user, kind, chain, address, ts) VALUES (?,?,?,?,?)',
  )
  insFollow.run(followerA, 'wallet', 'solana', whaleApex, nowMs - 1000)
  insFollow.run(followerB, 'wallet', 'solana', whaleApex, nowMs - 2000)

  // Seed events
  const insEv = mem.prepare(`
    INSERT INTO events
      (id, chain, kind, stage, lane, venue, ix, pool, token, quote, wallet, amounts, quote_ui, fee_bps, tx, slot, ts, confirmed_ts, flags)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  // whaleApex: two events on same poolCpmm (to test dedupe) + one on poolDlmm + one USDC pool
  insEv.run(
    'ev-apex-1', 'solana', 'pool_init', 'confirmed', 'geyser-primary',
    'raydium-cpmm', 'initialize', poolCpmm, tokenGood, SOL_MINT, whaleApex,
    '[]', 20.5, 25, 'txApex1', 350000001, nowMs - 60_000, nowMs - 59_000, '["first_pool"]',
  )
  insEv.run(
    'ev-apex-2', 'solana', 'liq_add', 'confirmed', 'geyser-primary',
    'raydium-cpmm', 'deposit', poolCpmm, tokenGood, SOL_MINT, whaleApex,
    '[]', 35.0, 25, 'txApex2', 350000010, nowMs - 10_000, nowMs - 9_000, '[]',
  )
  insEv.run(
    'ev-apex-3', 'solana', 'liq_add', 'confirmed', 'geyser-primary',
    'meteora-dlmm', 'add_liquidity', poolDlmm, tokenDlmm, SOL_MINT, whaleApex,
    '[]', 25.0, 20, 'txApex3', 350000008, nowMs - 20_000, nowMs - 19_000, '[]',
  )
  insEv.run(
    'ev-apex-usdc', 'solana', 'liq_add', 'confirmed', 'geyser-primary',
    'orca', 'increase_liquidity', poolUsdc, tokenUsdc, USDC_MINT, whaleApex,
    '[]', 10.0, 30, 'txApexUsdc', 350000007, nowMs - 25_000, nowMs - 24_000, '[]',
  )
  // Failed event must be excluded from metrics & signals
  insEv.run(
    'ev-apex-failed', 'solana', 'liq_add', 'failed', 'geyser-primary',
    'raydium-cpmm', 'deposit', poolCpmm, tokenGood, SOL_MINT, whaleApex,
    '[]', 9999.0, 25, 'txApexFail', 350000012, nowMs - 1_000, null, '[]',
  )
  // Non-solana chain event must be excluded
  insEv.run(
    'ev-rh-1', 'robinhood', 'liq_add', 'confirmed', 'logs',
    'uniswap-v4', 'ModifyLiquidity', '0x1111111111111111111111111111111111111111',
    '0x2222222222222222222222222222222222222222', '0x0000000000000000000000000000000000000000',
    '0x3333333333333333333333333333333333333333', '[]', 5000, 30, '0xdeadbeef', 100, nowMs - 5_000, nowMs - 4_000, '[]',
  )

  // whaleInflow: huge SOL inflow on raydium-amm (indexed slug for raydium-amm-v4) + honeypot pool
  insEv.run(
    'ev-inflow-1', 'solana', 'liq_add', 'confirmed', 'geyser-primary',
    'raydium-amm', 'deposit', poolAmmV4, tokenGood, SOL_MINT, whaleInflow,
    '[]', 400.0, 25, 'txInflow1', 350000009, nowMs - 15_000, nowMs - 14_000, '[]',
  )
  insEv.run(
    'ev-inflow-trap', 'solana', 'pool_init', 'confirmed', 'geyser-primary',
    'raydium-cpmm', 'initialize', poolHoneypot, tokenHoneypot, SOL_MINT, whaleInflow,
    '[]', 50.0, 7500, 'txInflowTrap', 350000005, nowMs - 35_000, nowMs - 34_000, '["honeypot_fee"]',
  )

  // whaleJit: high activity with jit flags and removes
  for (let i = 0; i < 4; i++) {
    insEv.run(
      `ev-jit-add-${i}`, 'solana', 'liq_add', 'confirmed', 'geyser-primary',
      'raydium-cpmm', 'deposit', poolCpmm, tokenGood, SOL_MINT, whaleJit,
      '[]', 2.0, 25, `txJitAdd${i}`, 350000020 + i, nowMs - 8_000 + i * 100, nowMs - 7_000 + i * 100, '["jit"]',
    )
    insEv.run(
      `ev-jit-rem-${i}`, 'solana', 'liq_remove', 'confirmed', 'geyser-primary',
      'raydium-cpmm', 'withdraw', poolCpmm, tokenGood, SOL_MINT, whaleJit,
      '[]', 2.0, 25, `txJitRem${i}`, 350000030 + i, nowMs - 6_000 + i * 100, nowMs - 5_000 + i * 100, '["jit"]',
    )
  }

  return {
    mem,
    whaleApex,
    whaleInflow,
    whaleJit,
    tokenGood,
    tokenDlmm,
    tokenHoneypot,
    tokenUsdc,
    poolCpmm,
    poolDlmm,
    poolAmmV4,
    poolHoneypot,
    poolUsdc,
  }
}

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test('endpoint descriptor complies with x402 v2 and pay v0.30.0 schema rules', () => {
  assert.equal(walletsTopLpsEndpoint, endpoint)
  assert.equal(walletsTopLpsEndpoint, defaultExport)
  assert.equal(walletsTopLpsEndpoint.id, 'wallets-top-lps')
  assert.equal(walletsTopLpsEndpoint.path, '/api/x402/wallets/top-lps')
  assert.equal(walletsTopLpsEndpoint.method, 'POST')
  assert.equal(walletsTopLpsEndpoint.priceUsdcMicro, 300)
  assert.ok(walletsTopLpsEndpoint.priceUsdcMicro >= 100)

  const summary = walletsTopLpsEndpoint.summary
  assert.ok(summary.length >= 24 && summary.length <= 63, `summary length ${summary.length} out of 24..63`)
  assert.match(summary, /^[A-Z][a-z]+\s/, 'summary must start with a capitalized action verb')
  assert.ok(!summary.includes('--') && !summary.includes('—') && !summary.includes('–'))

  assert.ok(walletsTopLpsEndpoint.description.length > 40)
  assert.ok(Array.isArray(walletsTopLpsEndpoint.tags) && walletsTopLpsEndpoint.tags.length >= 3)
  assert.equal((walletsTopLpsEndpoint.inputSchema as any).type, 'object')
  assert.equal((walletsTopLpsEndpoint.inputSchema as any).additionalProperties, false)
  assert.equal((walletsTopLpsEndpoint.outputSchema as any).type, 'object')
  assert.equal(typeof walletsTopLpsEndpoint.handler, 'function')
})

test('happy path: returns ranked LP whale leaderboard and deduplicated copy-LP zap signals', async () => {
  const nowMs = 1_765_600_000_000
  const fx = seedFixture(nowMs)
  const payer = pk()
  try {
    const res = await walletsTopLpsEndpoint.handler(
      {
        windowHours: 24,
        limit: 10,
        signalLimit: 10,
        sortBy: 'score',
        defaultZapSolLamports: '250000000',
        slippageBps: 75,
        payer,
      },
      { db: fx.mem, now: () => nowMs },
    )

    assert.equal(res.status, 200)
    const body = res.body as any
    assert.equal(body.chain, 'solana')
    assert.equal(body.generatedAtMs, nowMs)
    assert.equal(body.composerProgramId, LP_ZAP)
    assert.equal(body.composerFeeBps, 1)
    assert.ok(body.venuesIndexed >= 30)

    // Leaderboard ranking by score: whaleApex (8 hits, 0.8 hitRate, 90.5 inflow) beats whaleInflow and whaleJit
    assert.equal(body.leaderboard.length, 3)
    assert.equal(body.leaderboard[0].rank, 1)
    assert.equal(body.leaderboard[0].address, fx.whaleApex)
    assert.equal(body.leaderboard[0].label, 'Apex LP')
    assert.equal(body.leaderboard[0].tier, 'apex')
    assert.equal(body.leaderboard[0].followers, 2)
    assert.equal(body.leaderboard[0].inflowQuote, 90.5) // failed 9999.0 excluded!
    assert.equal(body.leaderboard[0].hitRate, 0.8)
    assert.equal(body.leaderboard[0].topVenue, 'raydium-cpmm')

    // whaleJit has jitRatio === 1 and lower score than real LPs
    const jitEntry = body.leaderboard.find((w: any) => w.address === fx.whaleJit)
    assert.equal(jitEntry.jitRatio, 1)
    assert.equal(jitEntry.netInflowQuote, 0)
    assert.ok(body.leaderboard[0].whaleScore > jitEntry.whaleScore)

    // Copy signals deduplicated per (wallet, pool)
    const apexCpmmSignals = body.copySignals.filter(
      (s: any) => s.wallet === fx.whaleApex && s.pool === fx.poolCpmm,
    )
    assert.equal(apexCpmmSignals.length, 1)
    assert.equal(apexCpmmSignals[0].signalId, 'ev-apex-2') // newest event wins
    assert.equal(apexCpmmSignals[0].zapReady, true)
    assert.equal(apexCpmmSignals[0].confidence, 'high')
    assert.equal(apexCpmmSignals[0].tokenSymbol, 'ALPHA')
    assert.deepEqual(apexCpmmSignals[0].zapParams, {
      endpoint: '/api/x402/lp-zap/in',
      method: 'POST',
      composerProgramId: LP_ZAP,
      composerFeeBps: 1,
      owner: payer,
      mint: fx.tokenGood,
      pool: fx.poolCpmm,
      venue: 'raydium-cpmm',
      poolKind: 'constant',
      amountLamports: '250000000',
      slippageBps: 75,
      preference: 'constant',
      mode: 'composed',
      venueParams: { wrapSol: true },
    })

    // Meteora DLMM signal carries concentrated binCount venueParams
    const dlmmSignal = body.copySignals.find((s: any) => s.pool === fx.poolDlmm)
    assert.equal(dlmmSignal.zapReady, true)
    assert.equal(dlmmSignal.poolKind, 'concentrated')
    assert.deepEqual(dlmmSignal.zapParams.venueParams, { binCount: 60 })

    // Honeypot pool is flagged and NOT zapReady
    const trapSignal = body.copySignals.find((s: any) => s.pool === fx.poolHoneypot)
    assert.equal(trapSignal.zapReady, false)
    assert.equal(trapSignal.zapParams, null)
    assert.ok(trapSignal.riskWarnings.includes('honeypot_fee'))

    // Non-SOL USDC pool is NOT zapReady
    const usdcSignal = body.copySignals.find((s: any) => s.pool === fx.poolUsdc)
    assert.equal(usdcSignal.zapReady, false)
    assert.equal(usdcSignal.zapParams, null)
    assert.ok(usdcSignal.riskWarnings.includes('non_sol_quote'))
  } finally {
    fx.mem.close()
  }
})

test('supports sortBy modes, venue alias filtering, onlyZapReady, and wallet filters', async () => {
  const nowMs = 1_765_600_000_000
  const fx = seedFixture(nowMs)
  try {
    // sortBy: inflow -> whaleInflow (450 SOL) ranks #1
    const byInflow = await walletsTopLpsEndpoint.handler(
      { sortBy: 'inflow', onlyZapReady: true, includeFlags: false },
      { db: fx.mem, now: () => nowMs },
    )
    assert.equal(byInflow.status, 200)
    const inflowBody = byInflow.body as any
    assert.equal(inflowBody.leaderboard[0].address, fx.whaleInflow)
    assert.ok(inflowBody.copySignals.length > 0)
    for (const s of inflowBody.copySignals) {
      assert.equal(s.zapReady, true)
      assert.equal(s.flags, undefined)
      assert.ok(s.zapParams !== null)
    }

    // sortBy: activity -> whaleJit has 4 adds + 4 removes (highest activity in window)
    const byActivity = await walletsTopLpsEndpoint.handler(
      { sortBy: 'activity' },
      { db: fx.mem, now: () => nowMs },
    )
    assert.equal(byActivity.status, 200)
    assert.equal((byActivity.body as any).leaderboard[0].address, fx.whaleJit)

    // Venue alias raydium-amm-v4 matches stored raydium-amm events
    const ammFilter = await walletsTopLpsEndpoint.handler(
      { venues: ['raydium-amm-v4'] },
      { db: fx.mem, now: () => nowMs },
    )
    assert.equal(ammFilter.status, 200)
    const ammBody = ammFilter.body as any
    assert.equal(ammBody.leaderboard.length, 1)
    assert.equal(ammBody.leaderboard[0].address, fx.whaleInflow)
    assert.equal(ammBody.leaderboard[0].topVenue, 'raydium-amm-v4')
    assert.equal(ammBody.copySignals.length, 1)
    assert.equal(ammBody.copySignals[0].venue, 'raydium-amm-v4')
    assert.equal(ammBody.copySignals[0].zapReady, true)

    // excludeWallets removes whaleApex
    const excluded = await walletsTopLpsEndpoint.handler(
      { excludeWallets: [fx.whaleApex], token: fx.tokenGood },
      { db: fx.mem, now: () => nowMs },
    )
    assert.equal(excluded.status, 200)
    const exBody = excluded.body as any
    assert.ok(exBody.leaderboard.every((w: any) => w.address !== fx.whaleApex))
    assert.ok(exBody.copySignals.every((s: any) => s.token === fx.tokenGood))
  } finally {
    fx.mem.close()
  }
})

test('falls back to historical wallets table when window has no live events and supports default DB', async () => {
  const nowMs = 1_765_600_000_000
  const mem = createSchemaDb()
  const histWhale = pk()
  try {
    mem.prepare(
      'INSERT INTO wallets (chain, address, label, inits, adds, removes, tokens, hits, first_ts, last_ts) VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run('solana', histWhale, 'OG Whale', 10, 20, 2, 12, 9, nowMs - 86_400_000 * 30, nowMs - 86_400_000 * 10)

    const res = await walletsTopLpsEndpoint.handler(
      { windowHours: 6, minTokens: 5 },
      { db: mem, now: () => nowMs },
    )
    assert.equal(res.status, 200)
    const body = res.body as any
    assert.equal(body.leaderboard.length, 1)
    assert.equal(body.leaderboard[0].address, histWhale)
    assert.equal(body.leaderboard[0].hitRate, 0.75)
    assert.equal(body.copySignals.length, 0)
  } finally {
    mem.close()
  }

  // Also test default lazy db resolution without ctx.db
  const defaultRes = await walletsTopLpsEndpoint.handler({}, {})
  assert.equal(defaultRes.status, 200)
  assert.deepEqual((defaultRes.body as any).leaderboard, [])
})

test('adversarial validation rejects self-compose, invalid pubkeys, oversized arrays, XSS, and bad types', async () => {
  const mem = createSchemaDb()
  const customComposer = pk()
  try {
    // 1. Non-object bodies
    for (const bad of [null, undefined, [], 'hello', 123, true] as any[]) {
      const r = await walletsTopLpsEndpoint.handler(bad, { db: mem })
      assert.equal(r.status, 400)
      assert.equal(r.body.code, 'INVALID_BODY')
    }

    // 2. Prototype pollution & unknown keys
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}')
    const rProto = await walletsTopLpsEndpoint.handler(protoPayload, { db: mem })
    assert.equal(rProto.status, 400)
    assert.equal(rProto.body.code, 'INVALID_KEY')

    const rUnknown = await walletsTopLpsEndpoint.handler({ evilField: 1 }, { db: mem })
    assert.equal(rUnknown.status, 400)
    assert.equal(rUnknown.body.code, 'UNKNOWN_PARAMETER')

    // 3. Self-compose of lp-zap rejected in every pubkey/program slot
    const selfComposeCases = [
      { wallets: [LP_ZAP] },
      { excludeWallets: [LP_ZAP] },
      { token: LP_ZAP },
      { payer: LP_ZAP },
      { programId: LP_ZAP },
      { instructions: [{ programId: LP_ZAP }] },
    ]
    for (const payload of selfComposeCases) {
      const r = await walletsTopLpsEndpoint.handler(payload as any, { db: mem })
      assert.equal(r.status, 400)
      assert.equal(r.body.code, 'SELF_COMPOSE_DISALLOWED')
      assert.match(String(r.body.error), /Self-composition of lp-zap program is disallowed/)
    }

    // Custom composerProgramId self-compose also rejected
    const rCustom = await walletsTopLpsEndpoint.handler(
      { wallets: [customComposer] },
      { db: mem, composerProgramId: customComposer },
    )
    assert.equal(rCustom.status, 400)
    assert.equal(rCustom.body.code, 'SELF_COMPOSE_DISALLOWED')

    // 4. Invalid pubkeys (short, non-base58, XSS, SQLi, null byte)
    for (const badPk of ['not-a-pubkey', '0OIl111111111111111111111111111111', '<script>alert(1)</script>', "' OR 1=1 --", 'abc\u0000def']) {
      const r1 = await walletsTopLpsEndpoint.handler({ token: badPk }, { db: mem })
      assert.equal(r1.status, 400)
      assert.equal(r1.body.code, 'INVALID_PUBKEY')

      const r2 = await walletsTopLpsEndpoint.handler({ wallets: [badPk] }, { db: mem })
      assert.equal(r2.status, 400)
      assert.equal(r2.body.code, 'INVALID_PUBKEY')
    }

    // 5. Array bounds (> 8 items)
    const nineWallets = Array.from({ length: 9 }, () => pk())
    const rTooManyWallets = await walletsTopLpsEndpoint.handler({ wallets: nineWallets }, { db: mem })
    assert.equal(rTooManyWallets.status, 400)
    assert.equal(rTooManyWallets.body.code, 'BOUND_EXCEEDED')

    const rTooManyExcludes = await walletsTopLpsEndpoint.handler({ excludeWallets: nineWallets }, { db: mem })
    assert.equal(rTooManyExcludes.status, 400)
    assert.equal(rTooManyExcludes.body.code, 'BOUND_EXCEEDED')

    const nineVenues = [
      'orca', 'raydium-cpmm', 'raydium-clmm', 'raydium-amm-v4',
      'meteora-dlmm', 'meteora-damm', 'meteora-damm-v2', 'pumpswap', 'saber',
    ]
    const rTooManyVenues = await walletsTopLpsEndpoint.handler({ venues: nineVenues }, { db: mem })
    assert.equal(rTooManyVenues.status, 400)
    assert.equal(rTooManyVenues.body.code, 'BOUND_EXCEEDED')

    const nineIx = Array.from({ length: 9 }, () => ({ programId: pk() }))
    const rTooManyIx = await walletsTopLpsEndpoint.handler({ instructions: nineIx } as any, { db: mem })
    assert.equal(rTooManyIx.status, 400)
    assert.equal(rTooManyIx.body.code, 'BOUND_EXCEEDED')

    // 6. Invalid venues & XSS
    for (const badVenue of ['<script>x</script>', 'unknown-dex', 'orca; DROP TABLE events;', '']) {
      const r = await walletsTopLpsEndpoint.handler({ venues: [badVenue] }, { db: mem })
      assert.equal(r.status, 400)
      assert.equal(r.body.code, 'INVALID_VENUE')
    }

    // 7. Out-of-range numbers, floats, NaN, bad lamports, bad booleans, bad sortBy
    const invalidPayloads: Record<string, unknown>[] = [
      { windowHours: 0 },
      { windowHours: 169 },
      { windowHours: Number.NaN },
      { windowHours: Number.POSITIVE_INFINITY },
      { limit: 0 },
      { limit: 51 },
      { limit: 2.5 },
      { signalLimit: 0 },
      { signalLimit: 51 },
      { minTokens: 0 },
      { minInflowQuote: -1 },
      { sortBy: 'invalid' },
      { onlyZapReady: 'true' },
      { includeFlags: 1 },
      { slippageBps: 0 },
      { slippageBps: 5001 },
      { defaultZapSolLamports: '0' },
      { defaultZapSolLamports: '999999' },
      { defaultZapSolLamports: '9999999999999999' },
      { defaultZapSolLamports: 100000000 },
    ]
    for (const payload of invalidPayloads) {
      const r = await walletsTopLpsEndpoint.handler(payload, { db: mem })
      assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(payload)}`)
    }
  } finally {
    mem.close()
  }
})

test('supports paywall.ts X402HandlerContext shape via ctx.services', async () => {
  const nowMs = 1_765_600_000_000
  const fx = seedFixture(nowMs)
  try {
    const res = await walletsTopLpsEndpoint.handler(
      { limit: 2, signalLimit: 2 },
      {
        requestId: 'req-123',
        endpointId: 'wallets-top-lps',
        path: '/api/x402/wallets/top-lps',
        url: new URL('https://ftl.holosol.xyz/api/x402/wallets/top-lps'),
        headers: {},
        payment: { authKind: 'x402', settledAt: new Date(nowMs).toISOString() },
        services: { db: fx.mem, now: () => nowMs },
      },
    )
    assert.equal(res.status, 200)
    const body = res.body as any
    assert.equal(body.leaderboard.length, 2)
    assert.equal(body.copySignals.length, 2)
    assert.equal(body.generatedAtMs, nowMs)
  } finally {
    fx.mem.close()
  }
})

test('sanitizes unexpected DB errors without leaking stack traces, SQL, or secrets', async () => {
  const brokenDb = {
    prepare() {
      throw new Error('SQLITE_CORRUPT: secret_token=sk_live_12345 SELECT * FROM events at /internal/path')
    },
  }
  const res = await walletsTopLpsEndpoint.handler({}, { db: brokenDb as any })
  assert.equal(res.status, 500)
  assert.equal(res.body.code, 'INTERNAL_ERROR')
  const serialized = JSON.stringify(res.body)
  assert.ok(!serialized.includes('SQLITE_CORRUPT'))
  assert.ok(!serialized.includes('sk_live_12345'))
  assert.ok(!serialized.includes('SELECT'))
  assert.ok(!serialized.includes('/internal/path'))
})
