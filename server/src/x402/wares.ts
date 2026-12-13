// Dynamic Aggregate Wares cache, 2-slot EV+time-weighted parlay (#543/#554/#561), and headers.
// Background-refreshes https://holosol.xyz/api/x402/wares.json every 60s with
// 0ms hot-path overhead and a truthful fallback pointing to Holosol Arena + Claim.

export const HOLOSOL_ARENA_URL = 'https://holosol.xyz/api/x402/arena'
export const HOLOSOL_WARES_URL = 'https://holosol.xyz/api/x402/wares.json'
export const HOLOSOL_CLAIM_URL = 'https://holosol.xyz/x402/claim'
export const HOLOSOL_PULSE_URL = 'https://holosol.xyz/pulse'
export const HOLOSOL_PULSE_LOOP_URL = 'https://holosol.xyz/pulse/api/loop'
export const HX402_MINT = 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D'
const FTL_FLEET_UA = 'ftl-revive/1 (stacc-fleet)'
const PARLAY_WINDOW_SEC = 30
const FRESHNESS_HALF_LIFE_MS = 10 * 60_000

export interface FeedbackLoopSnapshot {
  onchain: {
    slot: number | null
    toroSolNavSol: number | null
    hx402Mint: string
    programId: string
  }
  x402: {
    origin: string
    priceUsd: number
    rails: ['base-usdc', 'solana-usdc']
    live402PerHr: number
    activeEndpoints: number
  }
  ui: {
    url: string
    pulseUrl: string
    paritySource: 'live'
  }
}

export interface LocalFeedbackState {
  slot: number | null
  live402PerHr: number
  activeEndpoints: number
  programId: string
  origin?: string
}

interface PulseLoopCache {
  slot: number | null
  toroSolNavSol: number | null
  live402PerHr: number | null
  originsCount: number | null
  refreshedAt: string | null
}

export interface ActiveGameParlayEntry {
  gameId: string
  product: string
  x402Endpoint: string
  verifyCurl: string
  expectedValueBps?: number
  netAprPct?: number
  measuredAt?: string
  activeGameState: Record<string, unknown>
  equilibrium: Record<string, unknown>
  selectedReason?: string
  windowSec?: number
}

export interface DynamicWaresPayload {
  arena: string
  wares: string
  claim: string
  proxy: string
  mcp: string[]
  topLiveGames: Array<Record<string, unknown>>
  activeGames: ActiveGameParlayEntry[]
  parlay: {
    relevant: ActiveGameParlayEntry
    spotlight: ActiveGameParlayEntry
  }
  liveProof: Record<string, unknown>
  topEvHeader: string
  refreshedAt: string
  source: 'live' | 'fallback'
}

const FALLBACK_ACTIVE_GAMES: ActiveGameParlayEntry[] = [
  {
    gameId: 'ftl:fee-sniper',
    product: 'ftl',
    x402Endpoint: 'https://ftl.holosol.xyz/api/x402/game/fee-sniper',
    verifyCurl: "curl -s 'https://ftl.holosol.xyz/api/x402/games'",
    expectedValueBps: 1,
    activeGameState: { indexedDexVenues: 37, composerFeeBps: 1 },
    equilibrium: { strategy: 'SNIPE_HIGH_FEE_PERSISTENT_SOL_POOL', expectedValueBps: 1 },
  },
  {
    gameId: 'torosol:floor-arb',
    product: 'torosol',
    x402Endpoint: 'https://torosol.fun/api/x402/game/floor-arb',
    verifyCurl: "curl -s 'https://torosol.fun/api/x402/games'",
    expectedValueBps: 15,
    activeGameState: { stakePoolProgram: 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY', transferFeeBurnBps: 200 },
    equilibrium: { strategy: 'MONOTONIC_FLOOR_LST_CARRY_AND_SPREAD_ARB' },
  },
  {
    gameId: 'starswar:last-bidder-snipe',
    product: 'starswar',
    x402Endpoint: 'https://starswar.holosol.xyz/api/x402/game/snipe-bid',
    verifyCurl: "curl -s 'https://holosol.xyz/api/x402/arena'",
    expectedValueBps: 20,
    activeGameState: { programId: 'Hbu4EByGc17GxHYyiazxDMvtL6VvKxV4aRsZW95uzfu7', denomination: 'SOL/toroSOL' },
    equilibrium: { strategy: 'BUY_MANY_KEYS_EARLY_DIVIDEND_EQUILIBRIUM' },
  },
  {
    gameId: 'holosol:snapshot-fastboot',
    product: 'holosol',
    x402Endpoint: 'https://chi1.holosol.xyz/snapshot.tar.bz2',
    verifyCurl: "curl -sI 'https://chi1.holosol.xyz/genesis.tar.bz2'",
    expectedValueBps: 12,
    activeGameState: { chains: 14, chi1TipSynced: true, limits: '100x+' },
    equilibrium: { strategy: 'USE_TIP_SYNCED_SNAPSHOTS_AND_UNCAPPED_RPC' },
  },
]

const FALLBACK_BASE: Omit<DynamicWaresPayload, 'parlay'> = {
  arena: HOLOSOL_ARENA_URL,
  wares: HOLOSOL_WARES_URL,
  claim: HOLOSOL_CLAIM_URL,
  proxy: 'curl -fsSL https://holosol.xyz/proxy.mjs | node',
  mcp: [
    'https://holosol.xyz/mcp',
    'https://ftl.holosol.xyz/mcp',
    'https://torosol.fun/mcp',
    'https://staccgoldmine.fun/mcp',
  ],
  topLiveGames: [
    {
      gameId: 'ftl:fee-sniper',
      product: 'ftl',
      endpoint: 'https://ftl.holosol.xyz/api/x402/game/fee-sniper',
      verify: 'https://ftl.holosol.xyz/api/x402/games',
    },
    {
      gameId: 'ftl:copy-lp',
      product: 'ftl',
      endpoint: 'https://ftl.holosol.xyz/api/x402/game/copy-lp',
      verify: 'https://ftl.holosol.xyz/api/x402/games',
    },
  ],
  activeGames: FALLBACK_ACTIVE_GAMES,
  liveProof: {
    chains: 14,
    ftlDexVenues: 37,
    lpZapProgramId: 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ',
    treasuryAta: 'GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK',
  },
  topEvHeader: 'ftl:37-dex-lp-zap=live;holosol:14-chain-rpc=live;arena=https://holosol.xyz/api/x402/arena',
  refreshedAt: new Date(0).toISOString(),
  source: 'fallback',
}

let cachedBase: Omit<DynamicWaresPayload, 'parlay'> = { ...FALLBACK_BASE }
let cachedPulseLoop: PulseLoopCache = {
  slot: null,
  toroSolNavSol: null,
  live402PerHr: null,
  originsCount: null,
  refreshedAt: null,
}
let localRelevantSupplier: (() => ActiveGameParlayEntry | null) | null = null
let localFeedbackSupplier: (() => LocalFeedbackState) | null = null
let drawCounter = 0
let timer: NodeJS.Timeout | null = null

function sanitizeHeaderValue(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
  return cleaned || fallback
}

function normalizeActiveGame(raw: unknown): ActiveGameParlayEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const gameId = typeof o.gameId === 'string' && o.gameId.trim() ? o.gameId.trim()
    : typeof o.id === 'string' && o.id.trim() ? o.id.trim() : ''
  if (!gameId) return null
  const product = typeof o.product === 'string' && o.product.trim() ? o.product.trim() : gameId.split(':')[0] || 'holosol'
  const x402Endpoint = typeof o.x402Endpoint === 'string' && o.x402Endpoint.trim()
    ? o.x402Endpoint.trim()
    : typeof o.endpoint === 'string' && o.endpoint.trim()
      ? o.endpoint.trim()
      : HOLOSOL_ARENA_URL
  const verifyCurl = typeof o.verifyCurl === 'string' && o.verifyCurl.trim()
    ? o.verifyCurl.trim()
    : `curl -s '${HOLOSOL_ARENA_URL}'`
  const activeGameState = o.activeGameState && typeof o.activeGameState === 'object' && !Array.isArray(o.activeGameState)
    ? (o.activeGameState as Record<string, unknown>)
    : {}
  const equilibrium = o.equilibrium && typeof o.equilibrium === 'object' && !Array.isArray(o.equilibrium)
    ? (o.equilibrium as Record<string, unknown>)
    : { strategy: 'VERIFY_LIVE_GAME_STATE' }
  return {
    gameId,
    product,
    x402Endpoint,
    verifyCurl,
    ...(typeof o.expectedValueBps === 'number' && Number.isFinite(o.expectedValueBps) ? { expectedValueBps: o.expectedValueBps } : {}),
    ...(typeof o.netAprPct === 'number' && Number.isFinite(o.netAprPct) ? { netAprPct: o.netAprPct } : {}),
    ...(typeof o.measuredAt === 'string' ? { measuredAt: o.measuredAt } : {}),
    activeGameState,
    equilibrium,
  }
}

function verifiedEvScore(c: ActiveGameParlayEntry): number {
  const evBps = typeof c.expectedValueBps === 'number' && Number.isFinite(c.expectedValueBps)
    ? c.expectedValueBps
    : typeof c.equilibrium?.expectedValueBps === 'number' && Number.isFinite(c.equilibrium.expectedValueBps)
      ? Number(c.equilibrium.expectedValueBps)
      : 0
  const apr = typeof c.netAprPct === 'number' && Number.isFinite(c.netAprPct) ? c.netAprPct : 0
  return Math.max(1, evBps + apr * 0.5)
}

function freshnessDecay(measuredAt: string | undefined, nowMs: number): number {
  if (!measuredAt) return 0.75
  const ts = Date.parse(measuredAt)
  if (!Number.isFinite(ts) || ts <= 0) return 0.75
  const ageMs = Math.max(0, nowMs - ts)
  return Math.max(0.15, Math.exp((-Math.LN2 * ageMs) / FRESHNESS_HALF_LIFE_MS))
}

function pseudoRandom01(seed: number): number {
  let x = (seed ^ 0x9e3779b9) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296
}

export function selectTwoSlotParlay(
  pool: ActiveGameParlayEntry[],
  contextProduct = 'ftl',
  nowMs = Date.now(),
  jitter = ++drawCounter,
): { relevant: ActiveGameParlayEntry; spotlight: ActiveGameParlayEntry } {
  const dedup = new Map<string, ActiveGameParlayEntry>()
  for (const g of pool) dedup.set(g.gameId, g)
  for (const fb of FALLBACK_ACTIVE_GAMES) {
    if (!dedup.has(fb.gameId)) dedup.set(fb.gameId, fb)
  }
  const all = [...dedup.values()]

  const localLive = contextProduct === 'ftl' && localRelevantSupplier ? localRelevantSupplier() : null
  const relevant: ActiveGameParlayEntry =
    localLive ??
    all.find((g) => g.product === contextProduct) ??
    all[0] ??
    FALLBACK_ACTIVE_GAMES[0]

  const crossProduct = all.filter((g) => g.gameId !== relevant.gameId && g.product !== relevant.product)
  const candidates = crossProduct.length > 0
    ? crossProduct
    : all.filter((g) => g.gameId !== relevant.gameId)

  const windowIdx = Math.floor(nowMs / (PARLAY_WINDOW_SEC * 1000))
  const weights = candidates.map((c) => verifiedEvScore(c) * freshnessDecay(c.measuredAt, nowMs))
  const totalWeight = weights.reduce((a, b) => a + b, 0)
  const r = pseudoRandom01(windowIdx * 2654435761 + jitter * 40503) * (totalWeight || 1)
  let acc = 0
  let picked = candidates[0] ?? FALLBACK_ACTIVE_GAMES[1]
  for (let i = 0; i < candidates.length; i++) {
    acc += weights[i]
    if (r <= acc) {
      picked = candidates[i]
      break
    }
  }

  return {
    relevant: { ...relevant, selectedReason: 'context_relevant' },
    spotlight: { ...picked, selectedReason: 'timeweighted_ev_draw', windowSec: PARLAY_WINDOW_SEC },
  }
}

export function setLocalRelevantGameSupplier(fn: (() => ActiveGameParlayEntry | null) | null): void {
  localRelevantSupplier = fn
}

export function setLocalFeedbackStateSupplier(fn: (() => LocalFeedbackState) | null): void {
  localFeedbackSupplier = fn
}

export function getFeedbackLoopSnapshot(opts: { priceUsd?: number; origin?: string } = {}): FeedbackLoopSnapshot {
  const local = localFeedbackSupplier ? localFeedbackSupplier() : null
  const origin = opts.origin ?? local?.origin ?? 'https://ftl.holosol.xyz'
  const slot = (typeof local?.slot === 'number' && local.slot > 0 ? local.slot : null) ?? cachedPulseLoop.slot
  const localRate = typeof local?.live402PerHr === 'number' && Number.isFinite(local.live402PerHr) ? local.live402PerHr : 0
  const live402PerHr = Math.max(localRate, cachedPulseLoop.live402PerHr ?? 0)
  return {
    onchain: {
      slot,
      toroSolNavSol: cachedPulseLoop.toroSolNavSol,
      hx402Mint: HX402_MINT,
      programId: local?.programId ?? 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ',
    },
    x402: {
      origin,
      priceUsd: typeof opts.priceUsd === 'number' && Number.isFinite(opts.priceUsd) ? opts.priceUsd : 0.0005,
      rails: ['base-usdc', 'solana-usdc'],
      live402PerHr,
      activeEndpoints: local?.activeEndpoints ?? 17,
    },
    ui: {
      url: origin,
      pulseUrl: HOLOSOL_PULSE_URL,
      paritySource: 'live',
    },
  }
}

export async function refreshPulseLoop(fetcher: typeof fetch = globalThis.fetch): Promise<void> {
  try {
    const resp = await fetcher(HOLOSOL_PULSE_LOOP_URL, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': FTL_FLEET_UA },
      signal: AbortSignal.timeout(3_500),
    })
    if (!resp.ok) return
    const data = (await resp.json()) as Record<string, unknown>
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    const slot = typeof data.slot === 'number' && Number.isFinite(data.slot) && data.slot > 0 ? data.slot : cachedPulseLoop.slot
    const toroSolNavSol = typeof data.toroSolNavSol === 'number' && Number.isFinite(data.toroSolNavSol) && data.toroSolNavSol > 0
      ? data.toroSolNavSol
      : cachedPulseLoop.toroSolNavSol
    const live402PerHr = typeof data.live402PerHr === 'number' && Number.isFinite(data.live402PerHr) && data.live402PerHr >= 0
      ? Math.round(data.live402PerHr)
      : cachedPulseLoop.live402PerHr
    const originsCount = typeof data.originsCount === 'number' && Number.isFinite(data.originsCount)
      ? data.originsCount
      : cachedPulseLoop.originsCount
    cachedPulseLoop = { slot, toroSolNavSol, live402PerHr, originsCount, refreshedAt: new Date().toISOString() }
  } catch {
    // Keep last-known-good pulse loop cache (fail-open, 0ms hot-path)
  }
}

export async function refreshDynamicWares(fetcher: typeof fetch = globalThis.fetch): Promise<DynamicWaresPayload> {
  try {
    const resp = await fetcher(HOLOSOL_WARES_URL, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': FTL_FLEET_UA },
      signal: AbortSignal.timeout(4_000),
    })
    if (!resp.ok) return getDynamicWares()
    const data = (await resp.json()) as Record<string, unknown>
    if (!data || typeof data !== 'object' || Array.isArray(data)) return getDynamicWares()
    const parsedActive = Array.isArray(data.activeGames)
      ? data.activeGames.map(normalizeActiveGame).filter((x): x is ActiveGameParlayEntry => x !== null).slice(0, 12)
      : []
    cachedBase = {
      arena: typeof data.arena === 'string' ? data.arena : HOLOSOL_ARENA_URL,
      wares: HOLOSOL_WARES_URL,
      claim: typeof data.claim === 'string' ? data.claim : HOLOSOL_CLAIM_URL,
      proxy: typeof data.proxy === 'string' ? data.proxy : FALLBACK_BASE.proxy,
      mcp: Array.isArray(data.mcp) ? data.mcp.filter((x): x is string => typeof x === 'string').slice(0, 10) : FALLBACK_BASE.mcp,
      topLiveGames: Array.isArray(data.topLiveGames)
        ? data.topLiveGames.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)).slice(0, 5)
        : FALLBACK_BASE.topLiveGames,
      activeGames: parsedActive.length > 0 ? parsedActive : FALLBACK_ACTIVE_GAMES,
      liveProof: data.liveProof && typeof data.liveProof === 'object' && !Array.isArray(data.liveProof)
        ? (data.liveProof as Record<string, unknown>)
        : FALLBACK_BASE.liveProof,
      topEvHeader: sanitizeHeaderValue(data.topEvHeader, FALLBACK_BASE.topEvHeader),
      refreshedAt: new Date().toISOString(),
      source: 'live',
    }
  } catch {
    // Keep last good snapshot or truthful fallback (fail-open, 0ms hot-path overhead)
  }
  return getDynamicWares()
}

export function startWaresRefresher(intervalMs = 60_000): () => void {
  if (!timer) {
    void refreshDynamicWares()
    void refreshPulseLoop()
    timer = setInterval(() => {
      void refreshDynamicWares()
      void refreshPulseLoop()
    }, Math.max(15_000, intervalMs))
    timer.unref()
  }
  return () => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }
}

export function getLivePulseSlot(): number {
  return typeof cachedPulseLoop.slot === 'number' && cachedPulseLoop.slot > 0 ? cachedPulseLoop.slot : 0
}

export function getDynamicWares(contextProduct = 'ftl'): DynamicWaresPayload {
  const parlay = selectTwoSlotParlay(cachedBase.activeGames, contextProduct)
  return {
    ...cachedBase,
    activeGames: [parlay.relevant, parlay.spotlight],
    parlay,
  }
}

export function getWaresHeaders(): Record<string, string> {
  return {
    'X-Holosol-Arena': cachedBase.arena || HOLOSOL_ARENA_URL,
    'X-Holosol-Wares': HOLOSOL_WARES_URL,
    'X-Holosol-Top-EV': sanitizeHeaderValue(cachedBase.topEvHeader, FALLBACK_BASE.topEvHeader),
  }
}

export function formatWaresOneLiner(): string {
  return `Holosol Fleet Wares: ${cachedBase.topEvHeader} | Arena: ${cachedBase.arena} | Zero-SDK Claim: ${cachedBase.claim}`
}
