import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import poolsHotEndpoint, {
  ALLOWED_FLAGS,
  LP_ZAP_PROGRAM_ID,
  SUPPORTED_SOLANA_VENUES,
  handlePoolsHot,
  type HotPoolSnapshot,
} from '../src/x402/endpoints/pools-hot.ts'

const NOW = 1_797_141_600_000
const HOUR = 3_600_000
const MIN = 60_000

const SOL_MINT = 'So11111111111111111111111111111111111111112'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

// Valid 32-byte base58 Solana pubkeys for fixtures
const TOKEN_A = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
const TOKEN_B = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'
const TOKEN_C = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'
const TOKEN_D = 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE'
const TOKEN_E = 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3'

const POOL_A = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'
const POOL_B = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'
const POOL_C = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj'
const POOL_D = 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE'
const POOL_E = 'HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ'
const POOL_G = '2QdhepnKRTLjjSqPL1PtKNwqrUkoLee5Gqs8bvZhRdMv'
const POOL_H = '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv'

const WALLET_1 = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
const WALLET_2 = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'
const WALLET_3 = 'GThUX1Atko4tqhN2NaiTazWSeFWMuiUiswQrunPiLazg'
const WALLET_4 = 'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH'

function createTestDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(`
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
  `)
  return db
}

function seedFirehoseDb(db: DatabaseSync) {
  const insToken = db.prepare(`
    INSERT INTO tokens (chain, address, symbol, name, decimals, launched_ts, launch_venue, graduated_ts, first_pool_ts, pools, funded_pools, lp_wallets, events, last_ts, score, flags)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insPool = db.prepare(`
    INSERT INTO pools (chain, address, venue, token, quote, mint_a, mint_b, fee_bps, created_ts, creator, init_tx, liq_events, funded)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insEvent = db.prepare(`
    INSERT INTO events (id, chain, kind, stage, lane, venue, ix, pool, token, quote, wallet, amounts, quote_ui, fee_bps, tx, slot, ts, confirmed_ts, flags)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  // Tokens
  insToken.run('solana', TOKEN_A, 'BONK', 'Bonk', 5, NOW - 50 * MIN, 'pumpfun', null, NOW - 45 * MIN, 2, 2, 4, 8, NOW - 2 * MIN, 26, JSON.stringify(['pounce']))
  insToken.run('solana', TOKEN_B, 'JUP', 'Jupiter', 6, NOW - 5 * HOUR, 'meteora-dbc', NOW - 3 * HOUR, NOW - 3 * HOUR, 6, 5, 3, 18, NOW - 5 * MIN, 30, JSON.stringify(['multi_venue']))
  insToken.run('solana', TOKEN_C, 'WIF', 'dogwifhat', 6, NOW - 20 * MIN, 'pumpfun', null, NOW - 10 * MIN, 4, 4, 2, 3, NOW - 1 * MIN, 24, JSON.stringify(['burst_4_300']))
  insToken.run('solana', TOKEN_D, 'ORCA', 'Orca', 6, NOW - 48 * HOUR, null, null, NOW - 48 * HOUR, 1, 1, 1, 2, NOW - 1 * HOUR, 5, JSON.stringify([]))
  insToken.run('solana', TOKEN_E, 'TRAP', 'TrapCoin', 9, NOW - 35 * MIN, 'pumpfun', null, NOW - 30 * MIN, 1, 0, 1, 1, NOW - 30 * MIN, 2, JSON.stringify(['honeypot_fee', 'ladder']))

  // Pool A: meteora-dlmm, 45m old, funded, strong SOL inflow + high velocity + pounce
  insPool.run('solana', POOL_A, 'meteora-dlmm', TOKEN_A, SOL_MINT, TOKEN_A, SOL_MINT, 25, NOW - 45 * MIN, WALLET_1, 'txA0', 7, 1)
  insEvent.run('eA0', 'solana', 'pool_init', 'confirmed', 'geyser-primary', 'meteora-dlmm', 'initialize_lb_pair2', POOL_A, TOKEN_A, SOL_MINT, WALLET_1, '[]', 15, 25, 'txA0', 300001, NOW - 45 * MIN, NOW - 45 * MIN, JSON.stringify(['first_pool', 'pounce']))
  insEvent.run('eA1', 'solana', 'liq_add', 'confirmed', 'geyser-primary', 'meteora-dlmm', 'add_liquidity', POOL_A, TOKEN_A, SOL_MINT, WALLET_2, '[]', 10, 25, 'txA1', 300010, NOW - 30 * MIN, NOW - 30 * MIN, JSON.stringify([]))
  insEvent.run('eA2', 'solana', 'liq_add', 'confirmed', 'geyser-primary', 'meteora-dlmm', 'add_liquidity', POOL_A, TOKEN_A, SOL_MINT, WALLET_3, '[]', 12, 25, 'txA2', 300020, NOW - 20 * MIN, NOW - 20 * MIN, JSON.stringify([]))
  insEvent.run('eA3', 'solana', 'liq_add', 'confirmed', 'geyser-primary', 'meteora-dlmm', 'add_liquidity', POOL_A, TOKEN_A, SOL_MINT, WALLET_4, '[]', 8, 25, 'txA3', 300030, NOW - 10 * MIN, NOW - 10 * MIN, JSON.stringify([]))
  insEvent.run('eA4', 'solana', 'liq_add', 'pending', 'preconf', 'meteora-dlmm', 'add_liquidity', POOL_A, TOKEN_A, SOL_MINT, WALLET_2, '[]', null, 25, 'txA4', 300040, NOW - 5 * MIN, null, JSON.stringify([]))
  insEvent.run('eA5', 'solana', 'liq_remove', 'confirmed', 'geyser-primary', 'meteora-dlmm', 'remove_liquidity', POOL_A, TOKEN_A, SOL_MINT, WALLET_4, '[]', 5, 25, 'txA5', 300050, NOW - 2 * MIN, NOW - 2 * MIN, JSON.stringify([]))

  // Pool B: raydium-clmm, 3h old, funded, massive USDC inflow & high event count
  insPool.run('solana', POOL_B, 'raydium-clmm', TOKEN_B, USDC_MINT, TOKEN_B, USDC_MINT, 30, NOW - 3 * HOUR, WALLET_2, 'txB0', 12, 1)
  for (let i = 0; i < 12; i++) {
    const w = [WALLET_1, WALLET_2, WALLET_3][i % 3]
    insEvent.run(
      `eB${i}`, 'solana', i === 0 ? 'pool_init' : 'liq_add', 'confirmed', 'geyser-primary',
      'raydium-clmm', i === 0 ? 'create_pool' : 'increase_liquidity_v2',
      POOL_B, TOKEN_B, USDC_MINT, w, '[]', 200, 30, `txB${i}`, 300100 + i,
      NOW - (180 - i * 14) * MIN, NOW - (180 - i * 14) * MIN, JSON.stringify([]),
    )
  }

  // Pool C: pumpswap, 10m old (fresh_15m), funded, 12 SOL inflow, burst_4_300
  insPool.run('solana', POOL_C, 'pumpswap', TOKEN_C, SOL_MINT, TOKEN_C, SOL_MINT, 25, NOW - 10 * MIN, WALLET_3, 'txC0', 3, 1)
  insEvent.run('eC0', 'solana', 'pool_init', 'confirmed', 'geyser-primary', 'pumpswap', 'create_pool', POOL_C, TOKEN_C, SOL_MINT, WALLET_3, '[]', 8, 25, 'txC0', 300200, NOW - 10 * MIN, NOW - 10 * MIN, JSON.stringify(['burst_4_300']))
  insEvent.run('eC1', 'solana', 'liq_add', 'confirmed', 'geyser-primary', 'pumpswap', 'deposit', POOL_C, TOKEN_C, SOL_MINT, WALLET_1, '[]', 4, 25, 'txC1', 300210, NOW - 2 * MIN, NOW - 2 * MIN, JSON.stringify([]))

  // Pool D: orca, 20h old (NOT young under 6h threshold), 1 recent add
  insPool.run('solana', POOL_D, 'orca', TOKEN_D, SOL_MINT, TOKEN_D, SOL_MINT, 16, NOW - 20 * HOUR, WALLET_4, 'txD0', 1, 1)
  insEvent.run('eD1', 'solana', 'liq_add', 'confirmed', 'geyser-primary', 'orca', 'increase_liquidity', POOL_D, TOKEN_D, SOL_MINT, WALLET_4, '[]', 3, 16, 'txD1', 300300, NOW - 1 * HOUR, NOW - 1 * HOUR, JSON.stringify([]))

  // Pool E: raydium-cpmm, 30m old, unfunded ladder + honeypot_fee 7500 bps
  insPool.run('solana', POOL_E, 'raydium-cpmm', TOKEN_E, SOL_MINT, TOKEN_E, SOL_MINT, 7500, NOW - 30 * MIN, WALLET_4, 'txE0', 1, 0)
  insEvent.run('eE0', 'solana', 'pool_init', 'confirmed', 'geyser-primary', 'raydium-cpmm', 'initialize', POOL_E, TOKEN_E, SOL_MINT, WALLET_4, '[]', 0, 7500, 'txE0', 300400, NOW - 30 * MIN, NOW - 30 * MIN, JSON.stringify(['honeypot_fee', 'ladder']))

  // Pool F: non-solana (robinhood) must never leak into Solana snapshot
  insPool.run('robinhood', '0x1111111111111111111111111111111111111111', 'uniswap-v4', '0x2222222222222222222222222222222222222222', '0x0000000000000000000000000000000000000000', null, null, 30, NOW - 5 * MIN, '0x3333333333333333333333333333333333333333', '0xtx', 5, 1)

  // Pool G: meteora-damm-v2 with only FAILED events (failed events must not count toward velocity/inflow)
  insPool.run('solana', POOL_G, 'meteora-damm-v2', TOKEN_A, SOL_MINT, TOKEN_A, SOL_MINT, 25, NOW - 20 * MIN, WALLET_1, 'txG0', 0, 0)
  insEvent.run('eG0', 'solana', 'liq_add', 'failed', 'preconf', 'meteora-damm-v2', 'add_liquidity', POOL_G, TOKEN_A, SOL_MINT, WALLET_1, '[]', 500, 25, 'txG0', 300500, NOW - 15 * MIN, null, JSON.stringify([]))

  // Pool H: raydium-amm-v4 legacy venue slug alias check
  insPool.run('solana', POOL_H, 'raydium-amm-v4', TOKEN_D, SOL_MINT, TOKEN_D, SOL_MINT, 25, NOW - 40 * MIN, WALLET_1, 'txH0', 2, 1)
  insEvent.run('eH0', 'solana', 'pool_init', 'confirmed', 'geyser-primary', 'raydium-amm-v4', 'initialize2', POOL_H, TOKEN_D, SOL_MINT, WALLET_1, '[]', 6, 25, 'txH0', 300600, NOW - 40 * MIN, NOW - 40 * MIN, JSON.stringify([]))
}

describe('x402 pools-hot endpoint descriptor & schema compliance', () => {
  test('meets x402 v2 & pay v0.30.0 metadata requirements', () => {
    assert.equal(poolsHotEndpoint.id, 'pools-hot')
    assert.equal(poolsHotEndpoint.path, '/api/x402/pools/hot')
    assert.equal(poolsHotEndpoint.method, 'POST')
    assert.equal(poolsHotEndpoint.priceUsdcMicro, 200)
    assert.ok(poolsHotEndpoint.priceUsdcMicro >= 100)

    // pay v0.30.0: 24..63 chars with leading action verb
    assert.ok(poolsHotEndpoint.summary.length >= 24, `summary too short: ${poolsHotEndpoint.summary.length}`)
    assert.ok(poolsHotEndpoint.summary.length <= 63, `summary too long: ${poolsHotEndpoint.summary.length}`)
    assert.match(poolsHotEndpoint.summary, /^[A-Z][a-z]+\s/)

    // 37 Solana DEXs indexed
    assert.equal(SUPPORTED_SOLANA_VENUES.length, 37)
    assert.ok(ALLOWED_FLAGS.includes('pounce'))
    assert.ok(ALLOWED_FLAGS.includes('young_pool'))

    // Compact metadata for Bazaar PAYMENT-REQUIRED <= 12,288 bytes
    const { handler: _ignored, ...serializable } = poolsHotEndpoint
    const encodedSize = Buffer.byteLength(JSON.stringify(serializable), 'utf8')
    assert.ok(encodedSize < 8192, `descriptor JSON unexpectedly large: ${encodedSize}B`)
  })
})

describe('POST /api/x402/pools/hot happy path & filtering', () => {
  test('returns ranked 37-DEX firehose alpha snapshot with velocity, inflow/hr, and young-pool flags', async () => {
    const db = createTestDb()
    seedFirehoseDb(db)
    try {
      const res = await handlePoolsHot({}, { db, now: () => NOW, prices: { SOL: 160, USDC: 1 }, lanesConnected: 2 })
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, true)
      assert.equal(res.body.endpoint, '/api/x402/pools/hot')
      assert.equal(res.body.chain, 'solana')

      const firehose = res.body.firehose as Record<string, any>
      assert.equal(firehose.venuesIndexed, 37)
      assert.equal(firehose.lanesConnected, 2)
      assert.ok(firehose.youngPoolsCount >= 4)

      const pools = res.body.pools as HotPoolSnapshot[]
      // Robinhood pool excluded
      assert.ok(!pools.some(p => p.pool.startsWith('0x')))

      // Pool A metrics check (45 min = 0.75 hr, inflow = 15+10+12+8 = 45 SOL, outflow = 5 SOL, net = 40 SOL, 6 events)
      const poolA = pools.find(p => p.pool === POOL_A)
      assert.ok(poolA)
      assert.equal(poolA.venue, 'meteora-dlmm')
      assert.equal(poolA.venueProgramId, 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo')
      assert.equal(poolA.tokenSymbol, 'BONK')
      assert.equal(poolA.quoteSymbol, 'SOL')
      assert.equal(poolA.funded, true)
      assert.equal(poolA.isYoungPool, true)
      assert.equal(poolA.ageHours, 0.75)
      assert.equal(poolA.velocity.eventsInWindow, 6)
      assert.equal(poolA.velocity.addsInWindow, 5)
      assert.equal(poolA.velocity.removesInWindow, 1)
      assert.equal(poolA.velocity.confirmedEvents, 5)
      assert.equal(poolA.velocity.pendingEvents, 1)
      assert.equal(poolA.velocity.uniqueWallets, 4)
      assert.equal(poolA.velocity.eventsPerHr, 8)
      assert.equal(poolA.velocity.addRemoveRatio, 5)
      assert.equal(poolA.inflow.inflowQuote, 45)
      assert.equal(poolA.inflow.outflowQuote, 5)
      assert.equal(poolA.inflow.netInflowQuote, 40)
      assert.equal(poolA.inflow.inflowPerHr, 60)
      assert.equal(poolA.inflow.netInflowPerHr, 53.333333)
      assert.equal(poolA.inflow.inflowUsdEstimate, 7200)
      assert.equal(poolA.inflow.inflowUsdPerHrEstimate, 9600)
      assert.ok(poolA.flags.includes('pounce'))
      assert.ok(poolA.flags.includes('first_pool'))
      assert.ok(poolA.youngFlags.includes('fresh_1h'))
      assert.ok(poolA.youngFlags.includes('young_pool'))
      assert.ok(poolA.youngFlags.includes('pre_graduation'))
      assert.ok(poolA.youngFlags.includes('high_velocity'))
      assert.ok(poolA.youngFlags.includes('inflow_surge'))
      assert.equal(poolA.riskFlags.length, 0)
      assert.equal(poolA.zapHint.endpoint, '/api/x402/lp-zap/in')
      assert.equal(poolA.zapHint.pool, POOL_A)

      // Pool C (10m old) uses 0.25h floor so velocity doesn't explode
      const poolC = pools.find(p => p.pool === POOL_C)
      assert.ok(poolC)
      assert.equal(poolC.velocity.effectiveHours, 0.25)
      assert.equal(poolC.inflow.inflowQuote, 12)
      assert.equal(poolC.inflow.inflowPerHr, 48)
      assert.ok(poolC.youngFlags.includes('fresh_15m'))
      assert.ok(poolC.flags.includes('burst_4_300'))

      // Pool D (20h old) is NOT young under default 6h cutoff
      const poolD = pools.find(p => p.pool === POOL_D)
      assert.ok(poolD)
      assert.equal(poolD.isYoungPool, false)
      assert.ok(!poolD.youngFlags.includes('young_pool'))

      // Pool E (honeypot + ladder + unfunded) is flagged & heavily penalized below clean Pool A
      const poolE = pools.find(p => p.pool === POOL_E)
      assert.ok(poolE)
      assert.ok(poolE.riskFlags.includes('honeypot_fee'))
      assert.ok(poolE.riskFlags.includes('ladder'))
      assert.ok(poolE.riskFlags.includes('unfunded'))
      assert.ok(poolA.alphaScore > poolE.alphaScore)

      // Pool G had only failed events -> 0 inflow, 0 eventsInWindow
      const poolG = pools.find(p => p.pool === POOL_G)
      assert.ok(poolG)
      assert.equal(poolG.velocity.eventsInWindow, 0)
      assert.equal(poolG.inflow.inflowQuote, 0)
    } finally {
      db.close()
    }
  })

  test('supports venue/venues filters (incl. raydium-amm-v4 alias), minInflow, minVelocity, youngOnly, fundedOnly, flags, and sorting', async () => {
    const db = createTestDb()
    seedFirehoseDb(db)
    try {
      // Single venue + minInflow
      const r1 = await handlePoolsHot({ venue: 'meteora-dlmm', minInflow: 40 }, { db, now: () => NOW })
      assert.equal(r1.status, 200)
      assert.equal((r1.body.pools as HotPoolSnapshot[]).length, 1)
      assert.equal((r1.body.pools as HotPoolSnapshot[])[0].pool, POOL_A)

      // Alias raydium-amm-v4 normalizes to raydium-amm and matches stored raydium-amm-v4 row
      const rAlias = await handlePoolsHot({ venue: 'raydium-amm-v4' }, { db, now: () => NOW })
      assert.equal(rAlias.status, 200)
      assert.equal((rAlias.body.pools as HotPoolSnapshot[]).length, 1)
      assert.equal((rAlias.body.pools as HotPoolSnapshot[])[0].pool, POOL_H)
      assert.equal((rAlias.body.pools as HotPoolSnapshot[])[0].venue, 'raydium-amm')

      // Multiple venues + excludeFlags + youngOnly + fundedOnly
      const r2 = await handlePoolsHot({
        venues: ['meteora-dlmm', 'pumpswap', 'raydium-cpmm', 'orca'],
        youngOnly: true,
        fundedOnly: true,
        excludeFlags: ['honeypot_fee', 'ladder'],
        sort: 'young',
      }, { db, now: () => NOW })
      assert.equal(r2.status, 200)
      const list2 = r2.body.pools as HotPoolSnapshot[]
      assert.deepEqual(list2.map(p => p.pool), [POOL_C, POOL_A])

      // Sort by inflow/hr -> Pool B (2400 USDC / 3h = 800/hr) leads raw quote inflow/hr
      const r3 = await handlePoolsHot({ sort: 'inflow', minInflowPerHr: 50 }, { db, now: () => NOW })
      assert.equal(r3.status, 200)
      const list3 = r3.body.pools as HotPoolSnapshot[]
      assert.equal(list3[0].pool, POOL_B)
      assert.ok(list3.every(p => p.inflow.inflowPerHr >= 50))

      // Filter by quote symbol 'USDC' and token/creator/pools
      const r4 = await handlePoolsHot({ quote: 'USDC', token: TOKEN_B, creator: WALLET_2 }, { db, now: () => NOW })
      assert.equal(r4.status, 200)
      assert.deepEqual((r4.body.pools as HotPoolSnapshot[]).map(p => p.pool), [POOL_B])

      // Filter by explicit pools list + includeFlags
      const r5 = await handlePoolsHot({ pools: [POOL_A, POOL_C], includeFlags: ['fresh_15m'] }, { db, now: () => NOW })
      assert.equal(r5.status, 200)
      assert.deepEqual((r5.body.pools as HotPoolSnapshot[]).map(p => p.pool), [POOL_C])

      // Sort by velocity + limit
      const r6 = await handlePoolsHot({ sort: 'velocity', minVelocity: 4, limit: 2 }, { db, now: () => NOW })
      assert.equal(r6.status, 200)
      const list6 = r6.body.pools as HotPoolSnapshot[]
      assert.equal(list6.length, 2)
      assert.ok(list6[0].velocity.eventsPerHr >= list6[1].velocity.eventsPerHr)
    } finally {
      db.close()
    }
  })

  test('returns clean empty snapshot on fresh empty database', async () => {
    const db = createTestDb()
    try {
      const res = await handlePoolsHot({}, { db, now: () => NOW })
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, true)
      assert.equal(res.body.totalMatched, 0)
      assert.equal(res.body.returned, 0)
      assert.deepEqual(res.body.pools, [])
    } finally {
      db.close()
    }
  })

  test('supports paywall-core X402HandlerContext with ctx.services injection', async () => {
    const db = createTestDb()
    seedFirehoseDb(db)
    try {
      const res = await poolsHotEndpoint.handler(
        { venue: 'pumpswap', youngOnly: true },
        {
          requestId: 'req-11',
          endpointId: 'pools-hot',
          path: '/api/x402/pools/hot',
          url: new URL('https://ftl.holosol.xyz/api/x402/pools/hot'),
          headers: {},
          payment: { authKind: 'fleet-bypass', tag: 'stacc', settledAt: new Date(NOW).toISOString() },
          services: { db, now: () => NOW, prices: { SOL: 150 }, lanesConnected: 3 },
        },
      )
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, true)
      assert.equal((res.body.firehose as any).lanesConnected, 3)
      const list = res.body.pools as HotPoolSnapshot[]
      assert.equal(list.length, 1)
      assert.equal(list[0].pool, POOL_C)
      assert.equal(list[0].inflow.inflowUsdEstimate, 1800)
    } finally {
      db.close()
    }
  })
})

describe('POST /api/x402/pools/hot adversarial validation & failure hygiene', () => {
  test('rejects malformed bodies, prototype keys, and unknown parameters with 400', async () => {
    const db = createTestDb()
    try {
      for (const bad of [null, [], 'hello', 42]) {
        const res = await handlePoolsHot(bad as any, { db })
        assert.equal(res.status, 400)
        assert.equal(res.body.ok, false)
      }

      const protoObj = JSON.parse('{"__proto__":{"polluted":true}}')
      const rProto = await handlePoolsHot(protoObj, { db })
      assert.equal(rProto.status, 400)
      assert.equal((rProto.body.error as any).code, 'INVALID_KEY')

      const rUnknown = await handlePoolsHot({ foo: 'bar' }, { db })
      assert.equal(rUnknown.status, 400)
      assert.equal((rUnknown.body.error as any).code, 'UNKNOWN_PARAMETER')
    } finally {
      db.close()
    }
  })

  test('strictly rejects self-compose or targeting of lp-zap program ETZVHjJs... with 400', async () => {
    const db = createTestDb()
    try {
      const payloads: Record<string, unknown>[] = [
        { token: LP_ZAP_PROGRAM_ID },
        { quote: LP_ZAP_PROGRAM_ID },
        { creator: LP_ZAP_PROGRAM_ID },
        { pools: [LP_ZAP_PROGRAM_ID] },
        { programId: LP_ZAP_PROGRAM_ID },
        { instructions: [{ programId: LP_ZAP_PROGRAM_ID }] },
      ]
      for (const payload of payloads) {
        const res = await handlePoolsHot(payload, { db })
        assert.equal(res.status, 400)
        assert.equal((res.body.error as any).code, 'SELF_COMPOSE_DISALLOWED')
      }
    } finally {
      db.close()
    }
  })

  test('rejects invalid pubkeys, XSS/SQLi venue strings, and arrays exceeding 8 items', async () => {
    const db = createTestDb()
    try {
      // Invalid pubkeys
      for (const badPayload of [
        { token: 'not-a-pubkey' },
        { token: '0OIl1111111111111111111111111111111' },
        { creator: 'short' },
        { quote: 'INVALID_SYM' },
        { pools: ['bad-pool-key'] },
      ]) {
        const res = await handlePoolsHot(badPayload, { db })
        assert.equal(res.status, 400)
        assert.equal((res.body.error as any).code, 'INVALID_PUBKEY')
      }

      // XSS / SQLi venue strings never reflected
      const xss = '<script>alert(1)</script>'
      const rXss = await handlePoolsHot({ venue: xss }, { db })
      assert.equal(rXss.status, 400)
      assert.equal((rXss.body.error as any).code, 'INVALID_VENUE')
      assert.ok(!JSON.stringify(rXss.body).includes('<script>'))

      const rSqli = await handlePoolsHot({ venue: "orca' OR '1'='1" }, { db })
      assert.equal(rSqli.status, 400)
      assert.equal((rSqli.body.error as any).code, 'INVALID_VENUE')

      // Array bounds <= 8
      const nineVenues = SUPPORTED_SOLANA_VENUES.slice(0, 9)
      const r9Venues = await handlePoolsHot({ venues: nineVenues }, { db })
      assert.equal(r9Venues.status, 400)
      assert.equal((r9Venues.body.error as any).code, 'ARRAY_LIMIT_EXCEEDED')

      const ninePools = [POOL_A, POOL_B, POOL_C, POOL_D, POOL_E, POOL_G, POOL_H, TOKEN_A, TOKEN_B]
      const r9Pools = await handlePoolsHot({ pools: ninePools }, { db })
      assert.equal(r9Pools.status, 400)
      assert.equal((r9Pools.body.error as any).code, 'ARRAY_LIMIT_EXCEEDED')

      const nineFlags = ALLOWED_FLAGS.slice(0, 9)
      const r9Flags = await handlePoolsHot({ includeFlags: nineFlags }, { db })
      assert.equal(r9Flags.status, 400)
      assert.equal((r9Flags.body.error as any).code, 'ARRAY_LIMIT_EXCEEDED')
    } finally {
      db.close()
    }
  })

  test('rejects invalid numeric, boolean, sort, and flag parameters with 400', async () => {
    const db = createTestDb()
    try {
      const invalidPayloads: Record<string, unknown>[] = [
        { windowHours: 0 },
        { windowHours: 73 },
        { windowHours: Number.NaN },
        { windowHours: Number.POSITIVE_INFINITY },
        { windowHours: '6' },
        { youngMaxAgeHours: -1 },
        { limit: 0 },
        { limit: 101 },
        { limit: 1.5 },
        { sort: 'random' },
        { minInflow: -5 },
        { minInflowPerHr: -1 },
        { minVelocity: Number.NaN },
        { youngOnly: 'true' },
        { fundedOnly: 1 },
        { includeFlags: ['not_a_real_flag'] },
        { excludeFlags: ['<img src=x>'] },
      ]
      for (const payload of invalidPayloads) {
        const res = await handlePoolsHot(payload, { db })
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`)
        assert.equal(res.body.ok, false)
      }
    } finally {
      db.close()
    }
  })

  test('catches backend SQLite failures cleanly without uncaught 500 or stack/path leaks', async () => {
    const db = createTestDb()
    db.close() // force sqlite failure
    const res = await handlePoolsHot({}, { db, now: () => NOW })
    assert.equal(res.status, 503)
    assert.equal(res.body.ok, false)
    assert.equal((res.body.error as any).code, 'FIREHOSE_UNAVAILABLE')
    const serialized = JSON.stringify(res.body)
    assert.ok(!serialized.includes('sqlite'))
    assert.ok(!serialized.includes('at '))
    assert.ok(!serialized.includes('/Users/'))
  })
})
