import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Keypair, PublicKey } from '@solana/web3.js'
import defaultExport, {
  LP_ZAP_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  endpoint,
  handleTokenSafety,
  tokenSafetyEndpoint,
  type SqlDatabaseLike,
} from '../src/x402/endpoints/token-safety.ts'
import { clearPoolStatsCache } from '../src/solana/pool-stats.ts'

const SECRET_RPC_URL = 'https://rpc.example.invalid/?api-key=super-secret-token-99999'

const CLEAN_MINT = Keypair.generate().publicKey.toBase58()
const RISKY_MINT = Keypair.generate().publicKey.toBase58()
const RAW_MINT = Keypair.generate().publicKey.toBase58()
const WALLET_A = Keypair.generate().publicKey.toBase58()
const WALLET_B = Keypair.generate().publicKey.toBase58()
const WALLET_C = Keypair.generate().publicKey.toBase58()
const ATA_1 = Keypair.generate().publicKey.toBase58()
const ATA_2 = Keypair.generate().publicKey.toBase58()
const ATA_3 = Keypair.generate().publicKey.toBase58()
const ATA_4 = Keypair.generate().publicKey.toBase58()
const POOL_ORCA = Keypair.generate().publicKey.toBase58()
const POOL_RAYDIUM = Keypair.generate().publicKey.toBase58()
const POOL_PUMP = Keypair.generate().publicKey.toBase58()
const AUTH_KEY = Keypair.generate().publicKey.toBase58()
const DELEGATE_KEY = Keypair.generate().publicKey.toBase58()
const HOOK_PROG = Keypair.generate().publicKey.toBase58()

// Derive a deterministic off-curve PDA to simulate a DEX pool authority
const [OFF_CURVE_PDA] = PublicKey.findProgramAddressSync(
  [Buffer.from('pool-vault-authority')],
  new PublicKey(TOKEN_PROGRAM_ID),
)
const PDA_OWNER = OFF_CURVE_PDA.toBase58()

function rpcOk(result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id: 1, result })
}

function makeMockDb(opts: {
  tokenRow?: Record<string, unknown> | null
  pools?: Record<string, unknown>[]
  events?: Record<string, unknown>[]
  holderState?: Record<string, unknown> | null
  holderCount?: number
} = {}): SqlDatabaseLike {
  return {
    prepare(sql: string) {
      return {
        get() {
          if (sql.includes('FROM tokens')) return opts.tokenRow ?? undefined
          if (sql.includes('FROM research_holder_state')) return opts.holderState ?? undefined
          if (sql.includes('FROM research_holder_owners')) return { n: opts.holderCount ?? 0 }
          return undefined
        },
        all() {
          if (sql.includes('FROM pools')) return opts.pools ?? []
          if (sql.includes('FROM events')) return opts.events ?? []
          return []
        },
      }
    },
  }
}

function makeRpcFetch(handlers: {
  getAccountInfo?: (addr: string) => unknown
  getTokenLargestAccounts?: (mint: string) => unknown
  getMultipleAccounts?: (addrs: string[]) => unknown
  httpStatus?: number
  throwErr?: Error
  poolStats?: (url: string) => Response
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url !== SECRET_RPC_URL) {
      if (handlers.poolStats) return handlers.poolStats(url)
      return new Response('not found', { status: 404 })
    }
    if (handlers.throwErr) throw handlers.throwErr
    if (handlers.httpStatus) return new Response(`boom ${SECRET_RPC_URL}`, { status: handlers.httpStatus })
    const payload = JSON.parse(String(init?.body ?? '{}'))
    const method = payload.method
    const params = payload.params ?? []
    if (method === 'getAccountInfo') {
      const val = handlers.getAccountInfo ? handlers.getAccountInfo(params[0]) : null
      return rpcOk({ context: { slot: 300_000_000 }, value: val })
    }
    if (method === 'getTokenLargestAccounts') {
      const val = handlers.getTokenLargestAccounts ? handlers.getTokenLargestAccounts(params[0]) : []
      return rpcOk({ context: { slot: 300_000_000 }, value: val })
    }
    if (method === 'getMultipleAccounts') {
      const val = handlers.getMultipleAccounts ? handlers.getMultipleAccounts(params[0]) : []
      return rpcOk({ context: { slot: 300_000_000 }, value: val })
    }
    return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } })
  }) as typeof fetch
}

test('endpoint descriptor satisfies x402 v2 & pay v0.30.0 schema constraints', () => {
  assert.equal(defaultExport, tokenSafetyEndpoint)
  assert.equal(endpoint, tokenSafetyEndpoint)
  assert.equal(tokenSafetyEndpoint.id, 'token-safety')
  assert.equal(tokenSafetyEndpoint.path, '/api/x402/token/safety')
  assert.equal(tokenSafetyEndpoint.method, 'POST')
  assert.equal(tokenSafetyEndpoint.priceUsdcMicro, 300)
  assert.ok(tokenSafetyEndpoint.priceUsdcMicro >= 100)
  assert.ok(
    tokenSafetyEndpoint.summary.length >= 24 && tokenSafetyEndpoint.summary.length <= 63,
    `summary length ${tokenSafetyEndpoint.summary.length} must be 24..63`,
  )
  assert.match(tokenSafetyEndpoint.summary, /^[A-Z][a-z]+ /, 'summary must begin with a leading action verb')
  assert.ok(tokenSafetyEndpoint.description.length > 40)
  assert.ok(Array.isArray(tokenSafetyEndpoint.tags) && tokenSafetyEndpoint.tags.length >= 3)
  assert.equal(typeof tokenSafetyEndpoint.handler, 'function')
  assert.equal((tokenSafetyEndpoint.inputSchema as any).type, 'object')
  assert.deepEqual((tokenSafetyEndpoint.inputSchema as any).required, ['mint'])
  assert.equal((tokenSafetyEndpoint.outputSchema as any).type, 'object')
})

test('happy path: clean SPL token with PDA LP vault and multi-DEX pools scores 100 / low risk', async () => {
  clearPoolStatsCache()
  const supply = 1_000_000_000_000n // 1,000,000 tokens (6 decimals)
  const mockFetch = makeRpcFetch({
    getAccountInfo: () => ({
      owner: TOKEN_PROGRAM_ID,
      lamports: 1_461_600,
      executable: false,
      data: {
        program: 'spl-token',
        parsed: {
          type: 'mint',
          info: {
            decimals: 6,
            supply: supply.toString(),
            isInitialized: true,
            mintAuthority: null,
            freezeAuthority: null,
          },
        },
      },
    }),
    getTokenLargestAccounts: () => [
      // #1 is off-curve DEX vault holding 55% — must NOT trigger whale warning!
      { address: ATA_1, amount: '550000000000', decimals: 6, uiAmount: 550000, uiAmountString: '550000' },
      // On-curve retail wallets: 4%, 3%, 2%
      { address: ATA_2, amount: '40000000000', decimals: 6, uiAmount: 40000, uiAmountString: '40000' },
      { address: ATA_3, amount: '30000000000', decimals: 6, uiAmount: 30000, uiAmountString: '30000' },
      { address: ATA_4, amount: '20000000000', decimals: 6, uiAmount: 20000, uiAmountString: '20000' },
    ],
    getMultipleAccounts: () => [
      { data: { parsed: { info: { owner: PDA_OWNER } } } },
      { data: { parsed: { info: { owner: WALLET_A } } } },
      { data: { parsed: { info: { owner: WALLET_B } } } },
      { data: { parsed: { info: { owner: WALLET_C } } } },
    ],
    poolStats: (url: string) => {
      if (url.includes('api.orca.so')) {
        return Response.json({
          data: {
            address: POOL_ORCA,
            tvlUsdc: 250_000,
            feeRate: 3000,
            tickSpacing: 64,
            stats: { '24h': { volume: 1_200_000, fees: 3600, rewards: 0 } },
          },
        })
      }
      if (url.includes('api-v3.raydium.io')) {
        return Response.json({
          data: [
            {
              id: POOL_RAYDIUM,
              programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
              tvl: 120_000,
              feeRate: 0.0025,
              day: { volume: 500_000, volumeFee: 1250, feeApr: 38.02, rewardApr: [] },
            },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    },
  })

  const mockDb = makeMockDb({
    tokenRow: { symbol: 'CLEAN', name: 'Clean Coin', launch_venue: 'pumpfun', graduated_ts: 1765000000000 },
    pools: [
      { address: POOL_ORCA, venue: 'orca', token: CLEAN_MINT, quote: 'So11111111111111111111111111111111111111112', fee_bps: 30, liq_events: 15, funded: 1 },
      { address: POOL_RAYDIUM, venue: 'raydium-cpmm', token: CLEAN_MINT, quote: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', fee_bps: 25, liq_events: 8, funded: 1 },
    ],
    events: [
      { kind: 'pool_init', quote_ui: 100 },
      { kind: 'liq_add', quote_ui: 50 },
      { kind: 'liq_remove', quote_ui: 10 },
    ],
    holderState: { state: 'live', baseline_top20_share: 18.2 },
    holderCount: 4200,
  })

  const res = await handleTokenSafety(
    { mint: CLEAN_MINT, excludeHolders: [WALLET_A] },
    { rpcUrl: SECRET_RPC_URL, fetch: mockFetch, poolStatsFetch: mockFetch, db: mockDb, now: () => 1765600000000 },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.ok, true)
  assert.equal(b.safetyScore, 100)
  assert.equal(b.riskLevel, 'low')
  assert.deepEqual(b.flags, [])
  assert.equal(b.mintInfo.symbol, 'CLEAN')
  assert.equal(b.mintInfo.mintAuthorityRevoked, true)
  assert.equal(b.mintInfo.freezeAuthorityRevoked, true)
  assert.equal(b.mintInfo.supplyUi, '1000000')
  assert.equal(b.token2022.isToken2022, false)

  // Concentration checks: off-curve PDA separated cleanly from wallets
  assert.equal(b.holders.top1Pct, 55)
  assert.equal(b.holders.offCurveVaultPct, 55)
  assert.equal(b.holders.nonPdaTop1Pct, 4)
  assert.equal(b.holders.nonPdaTop10Pct, 9)
  assert.equal(b.holders.adjustedTop10Pct, 5) // WALLET_A (4%) excluded
  assert.equal(b.holders.indexedOwnerCount, 4200)

  // 37-DEX LP depth checks
  assert.equal(b.lpDepth.dexRegistryCount, 37)
  assert.equal(b.lpDepth.indexedPoolCount, 2)
  assert.deepEqual(b.lpDepth.venuesPresent.sort(), ['orca', 'raydium-cpmm'])
  assert.equal(b.lpDepth.totalTvlUsd, 370_000)
  assert.equal(b.lpDepth.totalVolume24hUsd, 1_700_000)
  assert.equal(b.lpDepth.deepestPool.address, POOL_ORCA)
  assert.equal(b.lpDepth.recentFlow.netQuoteUi, 140)
})

test('critical Token-2022 mint catches authorities, transfer fee, permanentDelegate, transferHook, frozen default, pausable, and rug removals', async () => {
  clearPoolStatsCache()
  const mockFetch = makeRpcFetch({
    getAccountInfo: () => ({
      owner: TOKEN_2022_PROGRAM_ID,
      lamports: 2_500_000,
      executable: false,
      data: {
        program: 'spl-token-2022',
        parsed: {
          type: 'mint',
          info: {
            decimals: 9,
            supply: '1000000000000000',
            isInitialized: true,
            mintAuthority: AUTH_KEY,
            freezeAuthority: AUTH_KEY,
            extensions: [
              {
                extension: 'transferFeeConfig',
                state: {
                  transferFeeConfigAuthority: AUTH_KEY,
                  withdrawWithheldAuthority: AUTH_KEY,
                  withheldAmount: '5000000',
                  olderTransferFee: { epoch: 100, maximumFee: '100000000', transferFeeBasisPoints: 500 },
                  newerTransferFee: { epoch: 101, maximumFee: '500000000', transferFeeBasisPoints: 1500 },
                },
              },
              { extension: 'permanentDelegate', state: { delegate: DELEGATE_KEY } },
              { extension: 'transferHook', state: { authority: AUTH_KEY, programId: HOOK_PROG } },
              { extension: 'defaultAccountState', state: { accountState: 'frozen' } },
              { extension: 'pausable', state: { authority: AUTH_KEY, paused: true } },
              { extension: 'mintCloseAuthority', state: { closeAuthority: AUTH_KEY } },
              { extension: 'confidentialTransferMint', state: { authority: AUTH_KEY } },
            ],
          },
        },
      },
    }),
    getTokenLargestAccounts: () => [
      { address: ATA_1, amount: '600000000000000', decimals: 9, uiAmount: 600000, uiAmountString: '600000' },
      { address: ATA_2, amount: '200000000000000', decimals: 9, uiAmount: 200000, uiAmountString: '200000' },
    ],
    getMultipleAccounts: () => [
      { data: { parsed: { info: { owner: WALLET_A } } } },
      { data: { parsed: { info: { owner: WALLET_B } } } },
    ],
    poolStats: () =>
      Response.json({
        data: {
          address: POOL_ORCA,
          tvlUsdc: 420,
          feeRate: 10000,
          stats: { '24h': { volume: 1200, fees: 12, rewards: 0 } },
        },
      }),
  })

  const mockDb = makeMockDb({
    pools: [{ address: POOL_ORCA, venue: 'orca', token: RISKY_MINT, quote: 'So11111111111111111111111111111111111111112', fee_bps: 100, liq_events: 5, funded: 1 }],
    events: [
      { kind: 'pool_init', quote_ui: 20 },
      { kind: 'liq_remove', quote_ui: 5 },
      { kind: 'liq_remove', quote_ui: 7 },
      { kind: 'liq_remove', quote_ui: 7.5 },
    ],
  })

  const res = await handleTokenSafety(
    { mint: RISKY_MINT },
    { rpcUrl: SECRET_RPC_URL, fetch: mockFetch, poolStatsFetch: mockFetch, db: mockDb },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.riskLevel, 'critical')
  assert.equal(b.safetyScore, 0)
  assert.equal(b.token2022.isToken2022, true)
  assert.equal(b.token2022.transferFee.basisPoints, 1500)
  assert.equal(b.token2022.transferFee.mutableConfig, true)
  assert.equal(b.token2022.permanentDelegate, DELEGATE_KEY)
  assert.equal(b.token2022.transferHook.programId, HOOK_PROG)
  assert.equal(b.token2022.defaultAccountState, 'frozen')
  assert.equal(b.token2022.pausable.paused, true)
  assert.equal(b.token2022.confidentialTransfers, true)

  const codes = new Set(b.flags.map((f: any) => f.code))
  for (const expected of [
    'MINT_AUTHORITY_ACTIVE',
    'FREEZE_AUTHORITY_ACTIVE',
    'PERMANENT_DELEGATE_ENABLED',
    'DEFAULT_ACCOUNT_STATE_FROZEN',
    'TRANSFER_HOOK_ENABLED',
    'MINT_PAUSED',
    'EXTREME_TRANSFER_FEE',
    'MUTABLE_TRANSFER_FEE_CONFIG',
    'MINT_CLOSE_AUTHORITY_ACTIVE',
    'CONFIDENTIAL_TRANSFERS_ENABLED',
    'EXTREME_TOP1_CONCENTRATION',
    'HIGH_TOP10_CONCENTRATION',
    'SHALLOW_LP_DEPTH',
    'HEAVY_LP_REMOVALS',
  ]) {
    assert.ok(codes.has(expected), `expected flag ${expected}`)
  }
})

test('raw base64 Token-2022 mint TLV fallback decodes transferFee, permanentDelegate, and unknown extension', async () => {
  // Build raw 82-byte mint + zero padding to 165 + AccountType::Mint (1) + TLV entries
  const base = Buffer.alloc(166)
  base.writeUInt32LE(0, 0) // mintAuthority = None
  base.writeBigUInt64LE(500_000_000n, 36) // supply
  base[44] = 6 // decimals
  base[45] = 1 // isInitialized
  base.writeUInt32LE(0, 46) // freezeAuthority = None
  base[165] = 1 // AccountType::Mint

  // TLV 1: TransferFeeConfig (type=1, len=108)
  const feeData = Buffer.alloc(108)
  new PublicKey(AUTH_KEY).toBuffer().copy(feeData, 0) // config authority
  feeData.writeUInt16LE(500, 106) // newerTransferFee.basisPoints = 500 (5%)
  const tlv1 = Buffer.alloc(4 + 108)
  tlv1.writeUInt16LE(1, 0)
  tlv1.writeUInt16LE(108, 2)
  feeData.copy(tlv1, 4)

  // TLV 2: PermanentDelegate (type=12, len=32)
  const tlv2 = Buffer.alloc(4 + 32)
  tlv2.writeUInt16LE(12, 0)
  tlv2.writeUInt16LE(32, 2)
  new PublicKey(DELEGATE_KEY).toBuffer().copy(tlv2, 4)

  // TLV 3: Unknown future extension (type=999, len=4)
  const tlv3 = Buffer.alloc(8)
  tlv3.writeUInt16LE(999, 0)
  tlv3.writeUInt16LE(4, 2)

  const full = Buffer.concat([base, tlv1, tlv2, tlv3])

  const mockFetch = makeRpcFetch({
    getAccountInfo: () => ({
      owner: TOKEN_2022_PROGRAM_ID,
      lamports: 2_000_000,
      executable: false,
      data: [full.toString('base64'), 'base64'],
    }),
  })

  const res = await handleTokenSafety(
    { mint: RAW_MINT, includeHolders: false, includePools: false },
    { rpcUrl: SECRET_RPC_URL, fetch: mockFetch, db: null },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.mintInfo.decimals, 6)
  assert.equal(b.mintInfo.supplyAtomic, '500000000')
  assert.equal(b.token2022.transferFee.basisPoints, 500)
  assert.equal(b.token2022.transferFee.configAuthority, AUTH_KEY)
  assert.equal(b.token2022.permanentDelegate, DELEGATE_KEY)
  assert.deepEqual(b.token2022.unknownExtensionIds, [999])
  const codes = new Set(b.flags.map((f: any) => f.code))
  assert.ok(codes.has('HIGH_TRANSFER_FEE'))
  assert.ok(codes.has('MUTABLE_TRANSFER_FEE_CONFIG'))
  assert.ok(codes.has('PERMANENT_DELEGATE_ENABLED'))
  assert.ok(codes.has('UNKNOWN_TOKEN2022_EXTENSION'))
})

test('explicit pools parameter enriches live venue stats even when DB has zero pools', async () => {
  clearPoolStatsCache()
  const mockFetch = makeRpcFetch({
    getAccountInfo: () => ({
      owner: TOKEN_PROGRAM_ID,
      data: {
        parsed: {
          type: 'mint',
          info: { decimals: 6, supply: '1000000000', isInitialized: true, mintAuthority: null, freezeAuthority: null },
        },
      },
    }),
    poolStats: () =>
      Response.json({
        data: {
          address: POOL_PUMP,
          tvlUsdc: 85_000,
          feeRate: 2500,
          stats: { '24h': { volume: 300_000, fees: 750, rewards: 0 } },
        },
      }),
  })

  const res = await handleTokenSafety(
    {
      mint: CLEAN_MINT,
      includeHolders: false,
      pools: [{ venue: 'orca', address: POOL_PUMP }],
    },
    { rpcUrl: SECRET_RPC_URL, fetch: mockFetch, poolStatsFetch: mockFetch, db: null },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.lpDepth.indexedPoolCount, 1)
  assert.equal(b.lpDepth.totalTvlUsd, 85_000)
  assert.equal(b.lpDepth.deepestPool.address, POOL_PUMP)
})

test('adversarial validation rejects invalid pubkeys, self-compose lp-zap, oversized arrays, and bad types', async () => {
  const noopFetch = makeRpcFetch({})
  const ctx = { rpcUrl: SECRET_RPC_URL, fetch: noopFetch, db: null }

  // Non-object body
  for (const bad of [null, [], 'mint', 123] as any[]) {
    const r = await handleTokenSafety(bad, ctx)
    assert.equal(r.status, 400)
    assert.equal((r.body as any).ok, false)
  }

  // Invalid mint pubkeys
  for (const badMint of ['', 'abc', 'not-base58-!!!', '1'.repeat(44), 12345]) {
    const r = await handleTokenSafety({ mint: badMint } as any, ctx)
    assert.equal(r.status, 400)
    assert.equal((r.body as any).error.code, 'INVALID_MINT')
  }

  // Self-compose / lp-zap program ID forbidden everywhere
  const selfMint = await handleTokenSafety({ mint: LP_ZAP_PROGRAM_ID }, ctx)
  assert.equal(selfMint.status, 400)
  assert.equal((selfMint.body as any).error.code, 'SELF_COMPOSE_FORBIDDEN')

  const selfExclude = await handleTokenSafety({ mint: CLEAN_MINT, excludeHolders: [LP_ZAP_PROGRAM_ID] }, ctx)
  assert.equal(selfExclude.status, 400)
  assert.equal((selfExclude.body as any).error.code, 'SELF_COMPOSE_FORBIDDEN')

  const selfPool = await handleTokenSafety(
    { mint: CLEAN_MINT, pools: [{ venue: 'orca', address: LP_ZAP_PROGRAM_ID }] },
    ctx,
  )
  assert.equal(selfPool.status, 400)
  assert.equal((selfPool.body as any).error.code, 'SELF_COMPOSE_FORBIDDEN')

  const selfStep = await handleTokenSafety(
    { mint: CLEAN_MINT, steps: [{ programId: LP_ZAP_PROGRAM_ID }] },
    ctx,
  )
  assert.equal(selfStep.status, 400)
  assert.equal((selfStep.body as any).error.code, 'SELF_COMPOSE_FORBIDDEN')

  // Bounded array limits (<= 8)
  const nineKeys = Array.from({ length: 9 }, () => Keypair.generate().publicKey.toBase58())
  const tooManyExcludes = await handleTokenSafety({ mint: CLEAN_MINT, excludeHolders: nineKeys }, ctx)
  assert.equal(tooManyExcludes.status, 400)
  assert.equal((tooManyExcludes.body as any).error.code, 'ARRAY_LIMIT_EXCEEDED')

  const tooManyPools = await handleTokenSafety(
    { mint: CLEAN_MINT, pools: nineKeys.map(address => ({ venue: 'orca', address })) },
    ctx,
  )
  assert.equal(tooManyPools.status, 400)
  assert.equal((tooManyPools.body as any).error.code, 'ARRAY_LIMIT_EXCEEDED')

  const tooManySteps = await handleTokenSafety(
    { mint: CLEAN_MINT, steps: Array.from({ length: 9 }, (_, i) => ({ idx: i })) },
    ctx,
  )
  assert.equal(tooManySteps.status, 400)
  assert.equal((tooManySteps.body as any).error.code, 'STEP_LIMIT_EXCEEDED')

  // Bad numeric/boolean/venue parameters & unknown fields
  assert.equal((await handleTokenSafety({ mint: CLEAN_MINT, topHoldersLimit: 0 }, ctx)).status, 400)
  assert.equal((await handleTokenSafety({ mint: CLEAN_MINT, topHoldersLimit: 25 }, ctx)).status, 400)
  assert.equal((await handleTokenSafety({ mint: CLEAN_MINT, maxPools: 9 }, ctx)).status, 400)
  assert.equal((await handleTokenSafety({ mint: CLEAN_MINT, includeHolders: 'yes' as any }, ctx)).status, 400)
  assert.equal((await handleTokenSafety({ mint: CLEAN_MINT, pools: [{ venue: 'fake-dex', address: POOL_ORCA }] }, ctx)).status, 400)
  assert.equal((await handleTokenSafety({ mint: CLEAN_MINT, unexpectedField: true }, ctx)).status, 400)
})

test('non-existent account, non-mint account, and RPC outages return structured JSON without leaking secrets', async () => {
  // 404 missing account
  const notFound = await handleTokenSafety(
    { mint: CLEAN_MINT },
    { rpcUrl: SECRET_RPC_URL, fetch: makeRpcFetch({ getAccountInfo: () => null }), db: null },
  )
  assert.equal(notFound.status, 404)
  assert.equal((notFound.body as any).error.code, 'MINT_NOT_FOUND')

  // 400 non-mint (System Program wallet)
  const notMint = await handleTokenSafety(
    { mint: WALLET_A },
    {
      rpcUrl: SECRET_RPC_URL,
      fetch: makeRpcFetch({ getAccountInfo: () => ({ owner: '11111111111111111111111111111111', data: ['', 'base64'] }) }),
      db: null,
    },
  )
  assert.equal(notMint.status, 400)
  assert.equal((notMint.body as any).error.code, 'NOT_A_MINT')

  // 400 token account (parsed.type === 'account')
  const tokenAcct = await handleTokenSafety(
    { mint: ATA_1 },
    {
      rpcUrl: SECRET_RPC_URL,
      fetch: makeRpcFetch({
        getAccountInfo: () => ({
          owner: TOKEN_PROGRAM_ID,
          data: { parsed: { type: 'account', info: { mint: CLEAN_MINT, owner: WALLET_A } } },
        }),
      }),
      db: null,
    },
  )
  assert.equal(tokenAcct.status, 400)
  assert.equal((tokenAcct.body as any).error.code, 'NOT_A_MINT')

  // 503 RPC network failure — never throws, never leaks secret URL or stack
  const outage = await handleTokenSafety(
    { mint: CLEAN_MINT },
    {
      rpcUrl: SECRET_RPC_URL,
      fetch: makeRpcFetch({ throwErr: new Error(`ECONNREFUSED ${SECRET_RPC_URL}`) }),
      db: null,
    },
  )
  assert.equal(outage.status, 503)
  assert.equal((outage.body as any).ok, false)
  const serialized = JSON.stringify(outage.body)
  assert.ok(!serialized.includes('super-secret-token'), 'must never leak RPC credentials')
  assert.ok(!serialized.includes('ECONNREFUSED'), 'must never leak raw error strings')

  // 503 HTTP 429 rate limit
  const limited = await handleTokenSafety(
    { mint: CLEAN_MINT },
    { rpcUrl: SECRET_RPC_URL, fetch: makeRpcFetch({ httpStatus: 429 }), db: null },
  )
  assert.equal(limited.status, 503)
  assert.equal((limited.body as any).error.code, 'RPC_RATE_LIMITED')
})

test('partial holder RPC failure degrades gracefully to 200 with HOLDER_DATA_UNAVAILABLE flag', async () => {
  const partialFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const payload = JSON.parse(String(init?.body ?? '{}'))
    if (payload.method === 'getAccountInfo') {
      return rpcOk({
        context: { slot: 1 },
        value: {
          owner: TOKEN_PROGRAM_ID,
          data: {
            parsed: {
              type: 'mint',
              info: { decimals: 6, supply: '1000000000', isInitialized: true, mintAuthority: null, freezeAuthority: null },
            },
          },
        },
      })
    }
    return new Response('rate limited', { status: 429 })
  }) as typeof fetch

  const res = await handleTokenSafety(
    { mint: CLEAN_MINT, includePools: false },
    { rpcUrl: SECRET_RPC_URL, fetch: partialFetch, db: null },
  )

  assert.equal(res.status, 200)
  const b = res.body as any
  assert.equal(b.ok, true)
  assert.equal(b.holders.available, false)
  assert.ok(b.flags.some((f: any) => f.code === 'HOLDER_DATA_UNAVAILABLE'))
  assert.equal(b.complete, false)

  const withPools = await handleTokenSafety(
    { mint: CLEAN_MINT },
    { rpcUrl: SECRET_RPC_URL, fetch: partialFetch, db: null },
  )
  assert.equal(withPools.status, 200)
  const p = withPools.body as any
  assert.ok(p.flags.some((f: any) => f.code === 'LP_POOLS_UNVERIFIED'))
  assert.ok(!p.flags.some((f: any) => f.code === 'NO_INDEXED_LP_POOLS'))
})

test('works with paywall X402HandlerContext shape (services injected via ctx.services)', async () => {
  const mockFetch = makeRpcFetch({
    getAccountInfo: () => ({
      owner: TOKEN_PROGRAM_ID,
      data: {
        parsed: {
          type: 'mint',
          info: { decimals: 6, supply: '1000000000', isInitialized: true, mintAuthority: null, freezeAuthority: null },
        },
      },
    }),
  })
  const res = await tokenSafetyEndpoint.handler(
    { mint: CLEAN_MINT, includeHolders: false, includePools: false },
    {
      requestId: 'req-123',
      endpointId: 'token-safety',
      path: '/api/x402/token/safety',
      url: new URL('https://ftl.holosol.xyz/api/x402/token/safety'),
      headers: {},
      payment: { authKind: 'x402', settledAt: new Date().toISOString() },
      services: { rpcUrl: SECRET_RPC_URL, fetch: mockFetch, db: null, now: () => 1765600000000 },
    },
  )
  assert.equal(res.status, 200)
  assert.equal((res.body as any).ok, true)
  assert.equal((res.body as any).auditedAt, 1765600000000)
})
