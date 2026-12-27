// Specialized x402 v2 micro-API: POST /api/x402/wallets/top-lps ($0.0003 USDC)
// Real-time top Solana LP whale leaderboard and live copy-LP signal feed with
// ready-to-zap pool parameters across FTL's 37 indexed Solana DEXs.

import { firehoseDownAndEmpty, firehoseDownResponse } from '../firehose-gate.ts'
import type { DatabaseSync } from 'node:sqlite'
import { FEE_BPS, LP_ZAP_DECLARED_PROGRAM_ID } from '../../solana/compose.ts'
import { isPoolStatsVenue } from '../../solana/pool-stats.ts'
import { programIds, venueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'
import {
  HONEYPOT_FEE_BPS,
  MIN_DEPOSIT_LAMPORTS,
  SOL_MINT,
  addParameters,
  classifyPool,
  routingVenue,
  venueLabel,
} from '../../solana/zap.ts'

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  headers?: Record<string, string | string[] | undefined>
  payment?: {
    authKind?: string
    payer?: string
    tag?: string
    [key: string]: unknown
  }
  services?: Record<string, unknown>
  db?: Pick<DatabaseSync, 'prepare'>
  composerProgramId?: string
  rpcUrl?: string
  fetch?: typeof fetch
  payer?: string
  caller?: string
  now?: () => number
}

export interface X402EndpointSpec {
  id: string
  path: string
  method: 'POST'
  priceUsdcMicro: number
  summary: string
  description: string
  tags: string[]
  inputExample: Record<string, unknown>
  outputExample: Record<string, unknown>
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  handler: (
    body: Record<string, unknown>,
    ctx: X402HandlerContext,
  ) => Promise<{ status: number; body: Record<string, unknown> }>
}

const MAX_ARRAY_ITEMS = 8
const MAX_LIMIT = 50
const DEFAULT_LIMIT = 20
const DEFAULT_SIGNAL_LIMIT = 20
const DEFAULT_WINDOW_HOURS = 24
const MAX_WINDOW_HOURS = 168
const DEFAULT_ZAP_SOL_LAMPORTS = '100000000' // 0.1 SOL
const MAX_ZAP_SOL_LAMPORTS = 1_000_000_000_000n // 1,000 SOL
const DEFAULT_SLIPPAGE_BPS = 100
const MAX_SLIPPAGE_BPS = 5000
const MAX_MIN_TOKENS = 1000
const MAX_MIN_INFLOW = 1_000_000_000
const SORT_MODES = new Set(['score', 'inflow', 'hitRate', 'activity'] as const)
type SortMode = 'score' | 'inflow' | 'hitRate' | 'activity'

const ALLOWED_KEYS = new Set([
  'windowHours',
  'limit',
  'signalLimit',
  'sortBy',
  'minTokens',
  'minInflowQuote',
  'venues',
  'wallets',
  'excludeWallets',
  'token',
  'onlyZapReady',
  'includeFlags',
  'defaultZapSolLamports',
  'slippageBps',
  'payer',
])

const KNOWN_VENUES: ReadonlySet<string> = new Set([
  ...venueOf.values(),
  'raydium-amm-v4',
])

const VENUE_SLUG_RE = /^[a-z0-9-]{2,32}$/
const INTEGER_STR_RE = /^[1-9][0-9]{0,19}$/

class ValidationError extends Error {
  status: number
  code: string
  constructor(message: string, code = 'INVALID_INPUT', status = 400) {
    super(message)
    this.status = status
    this.code = code
  }
}

interface ParsedInput {
  windowHours: number
  limit: number
  signalLimit: number
  sortBy: SortMode
  minTokens: number
  minInflowQuote: number
  venues: string[]
  sqlVenues: string[]
  wallets: string[]
  excludeWallets: string[]
  token: string | null
  onlyZapReady: boolean
  includeFlags: boolean
  defaultZapSolLamports: string
  slippageBps: number
  payer: string | null
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function assertNotSelfCompose(value: string, composerProgramId: string): void {
  if (value === LP_ZAP_DECLARED_PROGRAM_ID || value === composerProgramId) {
    throw new ValidationError(
      'Self-composition of lp-zap program is disallowed',
      'SELF_COMPOSE_DISALLOWED',
      400,
    )
  }
}

function checkSelfComposeSmuggling(
  raw: Record<string, unknown>,
  composerProgramId: string,
): void {
  if (typeof raw.programId === 'string') {
    assertNotSelfCompose(raw.programId, composerProgramId)
  }
  if (Array.isArray(raw.instructions)) {
    if (raw.instructions.length > MAX_ARRAY_ITEMS) {
      throw new ValidationError(
        `instructions must contain at most ${MAX_ARRAY_ITEMS} items`,
        'BOUND_EXCEEDED',
      )
    }
    for (const item of raw.instructions) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const pid = (item as Record<string, unknown>).programId
        if (typeof pid === 'string') {
          assertNotSelfCompose(pid, composerProgramId)
        }
      }
    }
  }
}

function parsePubkey(
  v: unknown,
  field: string,
  composerProgramId: string,
): string {
  if (typeof v !== 'string' || !validPublicKey(v)) {
    throw new ValidationError(`Invalid Solana public key in ${field}`, 'INVALID_PUBKEY')
  }
  assertNotSelfCompose(v, composerProgramId)
  return v
}

function parsePubkeyList(
  v: unknown,
  field: string,
  composerProgramId: string,
): string[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) {
    throw new ValidationError(`${field} must be an array of Solana public keys`, 'INVALID_ARRAY')
  }
  if (v.length > MAX_ARRAY_ITEMS) {
    throw new ValidationError(
      `${field} supports at most ${MAX_ARRAY_ITEMS} public keys`,
      'BOUND_EXCEEDED',
    )
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of v) {
    const pk = parsePubkey(item, field, composerProgramId)
    if (!seen.has(pk)) {
      seen.add(pk)
      out.push(pk)
    }
  }
  return out
}

function parseVenues(v: unknown): { venues: string[]; sqlVenues: string[] } {
  if (v === undefined) return { venues: [], sqlVenues: [] }
  if (!Array.isArray(v)) {
    throw new ValidationError('venues must be an array of venue slugs', 'INVALID_ARRAY')
  }
  if (v.length > MAX_ARRAY_ITEMS) {
    throw new ValidationError(
      `venues supports at most ${MAX_ARRAY_ITEMS} entries`,
      'BOUND_EXCEEDED',
    )
  }
  const canonical: string[] = []
  const sqlSet = new Set<string>()
  const seen = new Set<string>()
  for (const item of v) {
    if (typeof item !== 'string' || !VENUE_SLUG_RE.test(item) || !KNOWN_VENUES.has(item)) {
      throw new ValidationError('Unknown or invalid Solana DEX venue slug', 'INVALID_VENUE')
    }
    const norm = routingVenue(item)
    if (!seen.has(norm)) {
      seen.add(norm)
      canonical.push(norm)
    }
    sqlSet.add(item)
    sqlSet.add(norm)
    if (norm === 'raydium-amm-v4') sqlSet.add('raydium-amm')
  }
  return { venues: canonical, sqlVenues: [...sqlSet] }
}

function parseIntRange(
  v: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (v === undefined) return fallback
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ValidationError(
      `${field} must be an integer between ${min} and ${max}`,
      'INVALID_RANGE',
    )
  }
  return v
}

function parseFiniteRange(
  v: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (v === undefined) return fallback
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new ValidationError(
      `${field} must be a finite number between ${min} and ${max}`,
      'INVALID_RANGE',
    )
  }
  return v
}

function parseBoolean(v: unknown, field: string, fallback: boolean): boolean {
  if (v === undefined) return fallback
  if (typeof v !== 'boolean') {
    throw new ValidationError(`${field} must be a boolean`, 'INVALID_BOOLEAN')
  }
  return v
}

function parseLamports(v: unknown): string {
  if (v === undefined) return DEFAULT_ZAP_SOL_LAMPORTS
  if (typeof v !== 'string' || !INTEGER_STR_RE.test(v)) {
    throw new ValidationError(
      'defaultZapSolLamports must be a positive base-10 integer string',
      'INVALID_AMOUNT',
    )
  }
  const n = BigInt(v)
  if (n < MIN_DEPOSIT_LAMPORTS || n > MAX_ZAP_SOL_LAMPORTS) {
    throw new ValidationError(
      `defaultZapSolLamports must be between ${MIN_DEPOSIT_LAMPORTS.toString()} and ${MAX_ZAP_SOL_LAMPORTS.toString()}`,
      'INVALID_AMOUNT',
    )
  }
  return v
}

function parseInput(raw: unknown, composerProgramId: string): ParsedInput {
  if (!isPlainObject(raw)) {
    throw new ValidationError('Request body must be a JSON object', 'INVALID_BODY')
  }
  checkSelfComposeSmuggling(raw, composerProgramId)

  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new ValidationError('Disallowed object key', 'INVALID_KEY')
    }
    if (!ALLOWED_KEYS.has(key)) {
      throw new ValidationError(`Unknown parameter: ${key}`, 'UNKNOWN_PARAMETER')
    }
  }

  const windowHours = parseFiniteRange(
    raw.windowHours,
    'windowHours',
    DEFAULT_WINDOW_HOURS,
    1,
    MAX_WINDOW_HOURS,
  )
  const limit = parseIntRange(raw.limit, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT)
  const signalLimit = parseIntRange(
    raw.signalLimit,
    'signalLimit',
    DEFAULT_SIGNAL_LIMIT,
    1,
    MAX_LIMIT,
  )
  const sortByRaw = raw.sortBy ?? 'score'
  if (typeof sortByRaw !== 'string' || !SORT_MODES.has(sortByRaw as SortMode)) {
    throw new ValidationError(
      'sortBy must be one of score, inflow, hitRate, activity',
      'INVALID_SORT',
    )
  }
  const minTokens = parseIntRange(raw.minTokens, 'minTokens', 1, 1, MAX_MIN_TOKENS)
  const minInflowQuote = parseFiniteRange(
    raw.minInflowQuote,
    'minInflowQuote',
    0,
    0,
    MAX_MIN_INFLOW,
  )
  const { venues, sqlVenues } = parseVenues(raw.venues)
  const wallets = parsePubkeyList(raw.wallets, 'wallets', composerProgramId)
  const excludeWallets = parsePubkeyList(
    raw.excludeWallets,
    'excludeWallets',
    composerProgramId,
  )
  const token =
    raw.token === undefined ? null : parsePubkey(raw.token, 'token', composerProgramId)
  const payer =
    raw.payer === undefined ? null : parsePubkey(raw.payer, 'payer', composerProgramId)
  const onlyZapReady = parseBoolean(raw.onlyZapReady, 'onlyZapReady', false)
  const includeFlags = parseBoolean(raw.includeFlags, 'includeFlags', true)
  const defaultZapSolLamports = parseLamports(raw.defaultZapSolLamports)
  const slippageBps = parseIntRange(
    raw.slippageBps,
    'slippageBps',
    DEFAULT_SLIPPAGE_BPS,
    1,
    MAX_SLIPPAGE_BPS,
  )

  return {
    windowHours,
    limit,
    signalLimit,
    sortBy: sortByRaw as SortMode,
    minTokens,
    minInflowQuote,
    venues,
    sqlVenues,
    wallets,
    excludeWallets,
    token,
    onlyZapReady,
    includeFlags,
    defaultZapSolLamports,
    slippageBps,
    payer,
  }
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : []
  } catch {
    return []
  }
}

function round4(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 10_000) / 10_000 : 0
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function computeWhaleScore(stats: {
  lifetimeHits: number
  hitRate: number
  inflowQuote: number
  windowInits: number
  windowAdds: number
  windowPools: number
  jitCount: number
  windowEvents: number
}): number {
  const jitRatio = stats.windowEvents > 0 ? stats.jitCount / stats.windowEvents : 0
  const rawScore =
    stats.lifetimeHits * 18 +
    stats.hitRate * 25 +
    Math.log1p(Math.max(0, stats.inflowQuote)) * 12 +
    Math.log1p(stats.windowInits * 2 + stats.windowAdds) * 8 +
    Math.min(stats.windowPools, 10) * 1.5 -
    (jitRatio > 0.5 ? 15 : 0)
  return round2(Math.max(0, rawScore))
}

function classifyWhaleTier(stats: {
  whaleScore: number
  inflowQuote: number
  lifetimeHits: number
}): 'apex' | 'whale' | 'shark' | 'active' {
  if (stats.inflowQuote >= 250 || stats.lifetimeHits >= 8 || stats.whaleScore >= 120) {
    return 'apex'
  }
  if (stats.inflowQuote >= 50 || stats.lifetimeHits >= 3 || stats.whaleScore >= 65) {
    return 'whale'
  }
  if (stats.inflowQuote >= 10 || stats.lifetimeHits >= 1 || stats.whaleScore >= 30) {
    return 'shark'
  }
  return 'active'
}

interface EventWalletAggRow {
  address: string
  label: string | null
  window_inits: number
  window_adds: number
  window_removes: number
  window_events: number
  window_tokens: number
  window_pools: number
  inflow_quote: number
  outflow_quote: number
  jit_count: number
  first_ts: number
  last_ts: number
  lifetime_inits: number | null
  lifetime_adds: number | null
  lifetime_removes: number | null
  lifetime_tokens: number | null
  lifetime_hits: number | null
  top_venue: string | null
  venues_csv: string | null
  followers: number
}

interface SignalRow {
  id: string
  kind: 'pool_init' | 'liq_add'
  stage: string
  venue: string
  pool: string | null
  token: string | null
  quote: string | null
  wallet: string
  quote_ui: number | null
  fee_bps: number | null
  tx: string
  slot: number
  ts: number
  flags: string
  p_quote: string | null
  p_fee_bps: number | null
  p_funded: number | null
  p_liq_events: number | null
  t_symbol: string | null
  t_name: string | null
  t_decimals: number | null
  t_flags: string | null
}

let cachedDefaultDb: Pick<DatabaseSync, 'prepare'> | null = null
async function resolveDb(
  ctx: X402HandlerContext,
): Promise<Pick<DatabaseSync, 'prepare'>> {
  const injected = ctx?.db ?? (ctx?.services?.db as Pick<DatabaseSync, 'prepare'> | undefined)
  if (injected && typeof injected.prepare === 'function') return injected
  if (!cachedDefaultDb) {
    const mod = await import('../../db.ts')
    cachedDefaultDb = mod.db
  }
  return cachedDefaultDb
}

function buildPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',')
}

function queryTopLps(
  database: Pick<DatabaseSync, 'prepare'>,
  input: ParsedInput,
  composerProgramId: string,
  nowMs: number,
): Record<string, unknown> {
  const cutoffTs = nowMs - Math.round(input.windowHours * 3_600_000)

  const where: string[] = [
    "e.chain = 'solana'",
    "e.kind IN ('pool_init', 'liq_add', 'liq_remove')",
    "e.stage != 'failed'",
    "e.wallet != ''",
    'e.ts >= ?',
  ]
  const args: unknown[] = [cutoffTs]

  if (input.sqlVenues.length > 0) {
    where.push(`e.venue IN (${buildPlaceholders(input.sqlVenues.length)})`)
    args.push(...input.sqlVenues)
  }
  if (input.wallets.length > 0) {
    where.push(`e.wallet IN (${buildPlaceholders(input.wallets.length)})`)
    args.push(...input.wallets)
  }
  if (input.excludeWallets.length > 0) {
    where.push(`e.wallet NOT IN (${buildPlaceholders(input.excludeWallets.length)})`)
    args.push(...input.excludeWallets)
  }
  if (input.token) {
    where.push('e.token = ?')
    args.push(input.token)
  }

  const topVenueWhere: string[] = [
    "e2.chain = 'solana'",
    'e2.wallet = e.wallet',
    "e2.kind IN ('pool_init', 'liq_add', 'liq_remove')",
    "e2.stage != 'failed'",
    'e2.ts >= ?',
  ]
  const topVenueArgs: unknown[] = [cutoffTs]
  if (input.sqlVenues.length > 0) {
    topVenueWhere.push(`e2.venue IN (${buildPlaceholders(input.sqlVenues.length)})`)
    topVenueArgs.push(...input.sqlVenues)
  }
  if (input.token) {
    topVenueWhere.push('e2.token = ?')
    topVenueArgs.push(input.token)
  }

  const aggSql = `
    SELECT
      e.wallet AS address,
      w.label AS label,
      SUM(CASE WHEN e.kind = 'pool_init' THEN 1 ELSE 0 END) AS window_inits,
      SUM(CASE WHEN e.kind = 'liq_add' THEN 1 ELSE 0 END) AS window_adds,
      SUM(CASE WHEN e.kind = 'liq_remove' THEN 1 ELSE 0 END) AS window_removes,
      COUNT(*) AS window_events,
      COUNT(DISTINCT CASE WHEN e.token IS NOT NULL AND e.token != '' THEN e.token END) AS window_tokens,
      COUNT(DISTINCT CASE WHEN e.pool IS NOT NULL AND e.pool != '' THEN e.pool END) AS window_pools,
      COALESCE(SUM(CASE WHEN e.kind IN ('pool_init', 'liq_add') THEN COALESCE(e.quote_ui, 0) ELSE 0 END), 0) AS inflow_quote,
      COALESCE(SUM(CASE WHEN e.kind = 'liq_remove' THEN COALESCE(e.quote_ui, 0) ELSE 0 END), 0) AS outflow_quote,
      SUM(CASE WHEN instr(e.flags, '"jit"') > 0 THEN 1 ELSE 0 END) AS jit_count,
      COALESCE(w.first_ts, MIN(e.ts)) AS first_ts,
      MAX(e.ts) AS last_ts,
      w.inits AS lifetime_inits,
      w.adds AS lifetime_adds,
      w.removes AS lifetime_removes,
      w.tokens AS lifetime_tokens,
      w.hits AS lifetime_hits,
      (
        SELECT e2.venue
        FROM events e2
        WHERE ${topVenueWhere.join(' AND ')}
        GROUP BY e2.venue
        ORDER BY COUNT(*) DESC, MAX(e2.ts) DESC
        LIMIT 1
      ) AS top_venue,
      GROUP_CONCAT(DISTINCT e.venue) AS venues_csv,
      (
        SELECT COUNT(*)
        FROM follows f
        WHERE f.kind = 'wallet' AND f.chain = 'solana' AND f.address = e.wallet
      ) AS followers
    FROM events e
    LEFT JOIN wallets w ON w.chain = e.chain AND w.address = e.wallet
    WHERE ${where.join(' AND ')}
    GROUP BY e.wallet
    LIMIT 400
  `

  const rawRows = database
    .prepare(aggSql)
    .all(...topVenueArgs, ...args) as unknown as EventWalletAggRow[]

  interface RankedWhale {
    rank: number
    address: string
    label: string | null
    tier: 'apex' | 'whale' | 'shark' | 'active'
    whaleScore: number
    hitRate: number
    lifetimeHits: number
    lifetimeTokens: number
    windowInits: number
    windowAdds: number
    windowRemoves: number
    windowEvents: number
    windowTokens: number
    windowPools: number
    inflowQuote: number
    outflowQuote: number
    netInflowQuote: number
    jitRatio: number
    topVenue: string | null
    topVenueLabel: string | null
    venues: string[]
    followers: number
    firstTs: number
    lastTs: number
  }

  let whales: RankedWhale[] = []

  for (const r of rawRows) {
    if (!validPublicKey(r.address) || r.address === composerProgramId) continue
    const lifetimeTokens = Math.max(Number(r.lifetime_tokens ?? 0), Number(r.window_tokens ?? 0))
    const lifetimeHits = Number(r.lifetime_hits ?? 0)
    const inflowQuote = round4(Number(r.inflow_quote ?? 0))
    const outflowQuote = round4(Number(r.outflow_quote ?? 0))
    const netInflowQuote = round4(inflowQuote - outflowQuote)
    if (lifetimeTokens < input.minTokens || inflowQuote < input.minInflowQuote) continue

    const hitRate = lifetimeTokens > 0 ? round4(lifetimeHits / lifetimeTokens) : 0
    const windowEvents = Number(r.window_events ?? 0)
    const jitCount = Number(r.jit_count ?? 0)
    const jitRatio = windowEvents > 0 ? round4(jitCount / windowEvents) : 0
    const windowInits = Number(r.window_inits ?? 0)
    const windowAdds = Number(r.window_adds ?? 0)
    const windowPools = Number(r.window_pools ?? 0)

    const whaleScore = computeWhaleScore({
      lifetimeHits,
      hitRate,
      inflowQuote,
      windowInits,
      windowAdds,
      windowPools,
      jitCount,
      windowEvents,
    })

    const topVenue = r.top_venue ? routingVenue(r.top_venue) : null
    const venuesList = [
      ...new Set(
        String(r.venues_csv ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map(routingVenue),
      ),
    ].slice(0, MAX_ARRAY_ITEMS)

    whales.push({
      rank: 0,
      address: r.address,
      label: r.label ?? null,
      tier: classifyWhaleTier({ whaleScore, inflowQuote, lifetimeHits }),
      whaleScore,
      hitRate,
      lifetimeHits,
      lifetimeTokens,
      windowInits,
      windowAdds,
      windowRemoves: Number(r.window_removes ?? 0),
      windowEvents,
      windowTokens: Number(r.window_tokens ?? 0),
      windowPools,
      inflowQuote,
      outflowQuote,
      netInflowQuote,
      jitRatio,
      topVenue,
      topVenueLabel: topVenue ? venueLabel(topVenue) : null,
      venues: venuesList,
      followers: Number(r.followers ?? 0),
      firstTs: Number(r.first_ts ?? 0),
      lastTs: Number(r.last_ts ?? 0),
    })
  }

  // Fallback to historical wallets table if no live window events match and no event-specific filter is active
  if (
    whales.length === 0 &&
    input.sqlVenues.length === 0 &&
    !input.token &&
    input.minInflowQuote === 0
  ) {
    const wWhere: string[] = ["w.chain = 'solana'", 'w.tokens >= ?']
    const wArgs: unknown[] = [input.minTokens]
    if (input.wallets.length > 0) {
      wWhere.push(`w.address IN (${buildPlaceholders(input.wallets.length)})`)
      wArgs.push(...input.wallets)
    }
    if (input.excludeWallets.length > 0) {
      wWhere.push(`w.address NOT IN (${buildPlaceholders(input.excludeWallets.length)})`)
      wArgs.push(...input.excludeWallets)
    }
    const histSql = `
      SELECT
        w.address, w.label, w.inits, w.adds, w.removes, w.tokens, w.hits, w.first_ts, w.last_ts,
        (SELECT COUNT(*) FROM follows f WHERE f.kind = 'wallet' AND f.chain = 'solana' AND f.address = w.address) AS followers
      FROM wallets w
      WHERE ${wWhere.join(' AND ')}
      ORDER BY w.hits DESC, w.last_ts DESC
      LIMIT 200
    `
    const histRows = database.prepare(histSql).all(...wArgs) as any[]
    for (const r of histRows) {
      if (!validPublicKey(r.address) || r.address === composerProgramId) continue
      const lifetimeTokens = Number(r.tokens ?? 0)
      const lifetimeHits = Number(r.hits ?? 0)
      const hitRate = lifetimeTokens > 0 ? round4(lifetimeHits / lifetimeTokens) : 0
      const whaleScore = computeWhaleScore({
        lifetimeHits,
        hitRate,
        inflowQuote: 0,
        windowInits: 0,
        windowAdds: 0,
        windowPools: 0,
        jitCount: 0,
        windowEvents: 0,
      })
      whales.push({
        rank: 0,
        address: r.address,
        label: r.label ?? null,
        tier: classifyWhaleTier({ whaleScore, inflowQuote: 0, lifetimeHits }),
        whaleScore,
        hitRate,
        lifetimeHits,
        lifetimeTokens,
        windowInits: 0,
        windowAdds: 0,
        windowRemoves: 0,
        windowEvents: 0,
        windowTokens: 0,
        windowPools: 0,
        inflowQuote: 0,
        outflowQuote: 0,
        netInflowQuote: 0,
        jitRatio: 0,
        topVenue: null,
        topVenueLabel: null,
        venues: [],
        followers: Number(r.followers ?? 0),
        firstTs: Number(r.first_ts ?? 0),
        lastTs: Number(r.last_ts ?? 0),
      })
    }
  }

  whales.sort((a, b) => {
    if (input.sortBy === 'inflow') {
      return (
        b.inflowQuote - a.inflowQuote ||
        b.whaleScore - a.whaleScore ||
        b.lastTs - a.lastTs ||
        a.address.localeCompare(b.address)
      )
    }
    if (input.sortBy === 'hitRate') {
      return (
        b.hitRate - a.hitRate ||
        b.lifetimeHits - a.lifetimeHits ||
        b.inflowQuote - a.inflowQuote ||
        b.lastTs - a.lastTs ||
        a.address.localeCompare(b.address)
      )
    }
    if (input.sortBy === 'activity') {
      return (
        b.windowInits + b.windowAdds - (a.windowInits + a.windowAdds) ||
        b.windowEvents - a.windowEvents ||
        b.lastTs - a.lastTs ||
        a.address.localeCompare(b.address)
      )
    }
    return (
      b.whaleScore - a.whaleScore ||
      b.inflowQuote - a.inflowQuote ||
      b.lastTs - a.lastTs ||
      a.address.localeCompare(b.address)
    )
  })

  const leaderboard = whales.slice(0, input.limit).map((w, idx) => ({
    ...w,
    rank: idx + 1,
  }))

  const whaleMap = new Map(leaderboard.map((w) => [w.address, w]))

  // Part 2: Live Copy-LP Signal Feed with ready-to-zap pool params
  const sigWhere: string[] = [
    "e.chain = 'solana'",
    "e.kind IN ('pool_init', 'liq_add')",
    "e.stage != 'failed'",
    "e.pool IS NOT NULL AND e.pool != ''",
    "e.token IS NOT NULL AND e.token != ''",
    'e.ts >= ?',
  ]
  const sigArgs: unknown[] = [cutoffTs]

  if (input.sqlVenues.length > 0) {
    sigWhere.push(`e.venue IN (${buildPlaceholders(input.sqlVenues.length)})`)
    sigArgs.push(...input.sqlVenues)
  }
  if (input.wallets.length > 0) {
    sigWhere.push(`e.wallet IN (${buildPlaceholders(input.wallets.length)})`)
    sigArgs.push(...input.wallets)
  } else if (leaderboard.length > 0) {
    const topAddresses = leaderboard.map((w) => w.address)
    sigWhere.push(`e.wallet IN (${buildPlaceholders(topAddresses.length)})`)
    sigArgs.push(...topAddresses)
  }
  if (input.excludeWallets.length > 0) {
    sigWhere.push(`e.wallet NOT IN (${buildPlaceholders(input.excludeWallets.length)})`)
    sigArgs.push(...input.excludeWallets)
  }
  if (input.token) {
    sigWhere.push('e.token = ?')
    sigArgs.push(input.token)
  }

  const sigSql = `
    SELECT
      e.id, e.kind, e.stage, e.venue, e.pool, e.token, e.quote, e.wallet,
      e.quote_ui, e.fee_bps, e.tx, e.slot, e.ts, e.flags,
      p.quote AS p_quote, p.fee_bps AS p_fee_bps, p.funded AS p_funded, p.liq_events AS p_liq_events,
      t.symbol AS t_symbol, t.name AS t_name, t.decimals AS t_decimals, t.flags AS t_flags
    FROM events e
    LEFT JOIN pools p ON p.chain = e.chain AND p.address = e.pool
    LEFT JOIN tokens t ON t.chain = e.chain AND t.address = e.token
    WHERE ${sigWhere.join(' AND ')}
    ORDER BY e.ts DESC, e.slot DESC
    LIMIT ?
  `

  const rawSignals = database
    .prepare(sigSql)
    .all(...sigArgs, Math.min(input.signalLimit * 4, 250)) as unknown as SignalRow[]

  const seenWalletPool = new Set<string>()
  const copySignals: Record<string, unknown>[] = []

  for (const s of rawSignals) {
    if (copySignals.length >= input.signalLimit) break
    if (!s.pool || !s.token) continue
    if (
      !validPublicKey(s.wallet) ||
      !validPublicKey(s.pool) ||
      !validPublicKey(s.token)
    ) {
      continue
    }
    if (
      s.wallet === composerProgramId ||
      s.pool === composerProgramId ||
      s.token === composerProgramId
    ) {
      continue
    }

    const dedupeKey = `${s.wallet}:${s.pool}`
    if (seenWalletPool.has(dedupeKey)) continue
    seenWalletPool.add(dedupeKey)

    const normVenue = routingVenue(s.venue)
    const poolKind = classifyPool(normVenue)
    const quote = s.quote ?? s.p_quote ?? null
    const feeBps = s.fee_bps ?? s.p_fee_bps ?? null
    const quoteUi = s.quote_ui !== null && s.quote_ui !== undefined ? round4(Number(s.quote_ui)) : null
    const funded = s.p_funded !== null && s.p_funded !== undefined
      ? Boolean(s.p_funded)
      : quoteUi !== null && quoteUi > 0

    const evFlags = parseJsonStringArray(s.flags)
    const tokFlags = parseJsonStringArray(s.t_flags)
    const allFlags = [...new Set([...evFlags, ...tokFlags])]

    const isHoneypot =
      (feeBps !== null && feeBps >= HONEYPOT_FEE_BPS) ||
      allFlags.includes('honeypot_fee')
    const isJit = allFlags.includes('jit')
    const isLadder = allFlags.includes('ladder')

    const riskWarnings: string[] = []
    if (isHoneypot) riskWarnings.push('honeypot_fee')
    if (isJit) riskWarnings.push('jit_lp')
    if (isLadder || !funded) riskWarnings.push('unfunded_or_ladder')
    if (quote !== SOL_MINT) riskWarnings.push('non_sol_quote')
    if (!isPoolStatsVenue(normVenue)) riskWarnings.push('venue_not_zap_supported')

    const zapReady =
      isPoolStatsVenue(normVenue) &&
      quote === SOL_MINT &&
      funded &&
      !isHoneypot

    if (input.onlyZapReady && !zapReady) continue

    const whale = whaleMap.get(s.wallet)
    const confidence: 'high' | 'medium' | 'low' =
      zapReady && !isJit && !isLadder && ((whale?.lifetimeHits ?? 0) > 0 || (quoteUi ?? 0) >= 5)
        ? 'high'
        : funded && !isHoneypot && !isJit
          ? 'medium'
          : 'low'

    const zapParams = zapReady
      ? {
          endpoint: '/api/x402/lp-zap/in',
          method: 'POST',
          composerProgramId,
          composerFeeBps: Number(FEE_BPS),
          ...(input.payer ? { owner: input.payer } : {}),
          mint: s.token,
          pool: s.pool,
          venue: normVenue,
          poolKind,
          amountLamports: input.defaultZapSolLamports,
          slippageBps: input.slippageBps,
          preference: poolKind,
          mode: 'composed',
          venueParams: addParameters(normVenue),
        }
      : null

    copySignals.push({
      signalId: s.id,
      ts: Number(s.ts),
      slot: Number(s.slot),
      tx: s.tx,
      stage: s.stage,
      action: s.kind,
      wallet: s.wallet,
      walletRank: whale?.rank ?? null,
      walletTier: whale?.tier ?? 'active',
      walletWhaleScore: whale?.whaleScore ?? 0,
      walletHitRate: whale?.hitRate ?? 0,
      walletLabel: whale?.label ?? null,
      venue: normVenue,
      venueLabel: venueLabel(normVenue),
      pool: s.pool,
      poolKind,
      token: s.token,
      tokenSymbol: s.t_symbol ?? null,
      tokenName: s.t_name ?? null,
      tokenDecimals: s.t_decimals !== null && s.t_decimals !== undefined ? Number(s.t_decimals) : null,
      quote,
      quoteUi,
      feeBps: feeBps !== null ? Number(feeBps) : null,
      funded,
      ...(input.includeFlags ? { flags: allFlags } : {}),
      riskWarnings,
      confidence,
      zapReady,
      zapParams,
    })
  }

  const zapReadyCount = copySignals.filter((x) => x.zapReady === true).length
  const totalInflowQuote = round4(
    leaderboard.reduce((acc, w) => acc + w.inflowQuote, 0),
  )

  return {
    generatedAtMs: nowMs,
    chain: 'solana',
    windowHours: input.windowHours,
    sortBy: input.sortBy,
    venuesIndexed: programIds.length,
    composerProgramId,
    composerFeeBps: Number(FEE_BPS),
    summary: {
      whalesReturned: leaderboard.length,
      copySignalsReturned: copySignals.length,
      zapReadySignals: zapReadyCount,
      totalTrackedInflowQuote: totalInflowQuote,
    },
    leaderboard,
    copySignals,
  }
}

export const walletsTopLpsEndpoint: X402EndpointSpec = {
  id: 'wallets-top-lps',
  path: '/api/x402/wallets/top-lps',
  method: 'POST',
  priceUsdcMicro: 300,
  summary: 'Rank top Solana LP whales and live copy-LP zap signals',
  description:
    'Returns the real-time top Solana LP whale leaderboard across 37 indexed DEXs ranked by composite whale score, quote inflow, graduation hit rate, or LP activity, paired with a deduplicated copy-LP signal feed containing ready-to-zap lp-zap v4 pool parameters and risk warnings.',
  tags: ['solana', 'wallets', 'leaderboard', 'whales', 'copy-lp', 'lp-zap'],
  inputExample: {
    windowHours: 24,
    limit: 10,
    signalLimit: 10,
    sortBy: 'score',
    venues: ['raydium-cpmm', 'meteora-dlmm', 'orca', 'pumpswap'],
    onlyZapReady: true,
    defaultZapSolLamports: '100000000',
    slippageBps: 100,
  },
  outputExample: {
    generatedAtMs: 1765600000000,
    chain: 'solana',
    windowHours: 24,
    sortBy: 'score',
    venuesIndexed: 37,
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
    composerFeeBps: 1,
    summary: {
      whalesReturned: 1,
      copySignalsReturned: 1,
      zapReadySignals: 1,
      totalTrackedInflowQuote: 142.5,
    },
    leaderboard: [
      {
        rank: 1,
        address: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
        label: null,
        tier: 'whale',
        whaleScore: 112.4,
        hitRate: 0.5,
        lifetimeHits: 3,
        lifetimeTokens: 6,
        windowInits: 2,
        windowAdds: 5,
        windowRemoves: 1,
        windowEvents: 8,
        windowTokens: 4,
        windowPools: 4,
        inflowQuote: 142.5,
        outflowQuote: 18.2,
        netInflowQuote: 124.3,
        jitRatio: 0,
        topVenue: 'raydium-cpmm',
        topVenueLabel: 'Raydium CPMM',
        venues: ['raydium-cpmm', 'meteora-dlmm'],
        followers: 12,
        firstTs: 1765500000000,
        lastTs: 1765599900000,
      },
    ],
    copySignals: [
      {
        signalId: 'solana:5abc...:0',
        ts: 1765599900000,
        slot: 345000123,
        tx: '5abc...',
        stage: 'confirmed',
        action: 'liq_add',
        wallet: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
        walletRank: 1,
        walletTier: 'whale',
        walletWhaleScore: 112.4,
        walletHitRate: 0.5,
        walletLabel: null,
        venue: 'raydium-cpmm',
        venueLabel: 'Raydium CPMM',
        pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
        poolKind: 'constant',
        token: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
        tokenSymbol: 'BONK',
        tokenName: 'Bonk',
        tokenDecimals: 5,
        quote: SOL_MINT,
        quoteUi: 42.5,
        feeBps: 25,
        funded: true,
        flags: [],
        riskWarnings: [],
        confidence: 'high',
        zapReady: true,
        zapParams: {
          endpoint: '/api/x402/lp-zap/in',
          method: 'POST',
          composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
          composerFeeBps: 1,
          mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
          pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
          venue: 'raydium-cpmm',
          poolKind: 'constant',
          amountLamports: '100000000',
          slippageBps: 100,
          preference: 'constant',
          mode: 'composed',
          venueParams: { wrapSol: true },
        },
      },
    ],
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      windowHours: {
        type: 'number',
        minimum: 1,
        maximum: MAX_WINDOW_HOURS,
        default: DEFAULT_WINDOW_HOURS,
        description: 'Lookback window in hours for LP whale ranking and copy-LP signals.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: 'Maximum whale wallets to return on the leaderboard.',
      },
      signalLimit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_SIGNAL_LIMIT,
        description: 'Maximum deduplicated copy-LP signals to return.',
      },
      sortBy: {
        type: 'string',
        enum: ['score', 'inflow', 'hitRate', 'activity'],
        default: 'score',
        description: 'Ranking metric for the LP whale leaderboard.',
      },
      minTokens: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_MIN_TOKENS,
        default: 1,
        description: 'Minimum distinct tokens touched to qualify for the leaderboard.',
      },
      minInflowQuote: {
        type: 'number',
        minimum: 0,
        maximum: MAX_MIN_INFLOW,
        default: 0,
        description: 'Minimum quote-asset inflow in the lookback window.',
      },
      venues: {
        type: 'array',
        maxItems: MAX_ARRAY_ITEMS,
        items: { type: 'string', pattern: '^[a-z0-9-]{2,32}$' },
        description: 'Optional filter of up to 8 Solana DEX venue slugs.',
      },
      wallets: {
        type: 'array',
        maxItems: MAX_ARRAY_ITEMS,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional watchlist of up to 8 Solana wallet pubkeys.',
      },
      excludeWallets: {
        type: 'array',
        maxItems: MAX_ARRAY_ITEMS,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional exclusion list of up to 8 Solana wallet pubkeys.',
      },
      token: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional Solana token mint filter.',
      },
      onlyZapReady: {
        type: 'boolean',
        default: false,
        description: 'When true, return only copy-LP signals ready for atomic lp-zap.',
      },
      includeFlags: {
        type: 'boolean',
        default: true,
        description: 'Include raw FTL risk flags on each copy-LP signal.',
      },
      defaultZapSolLamports: {
        type: 'string',
        pattern: '^[1-9][0-9]{6,12}$',
        default: DEFAULT_ZAP_SOL_LAMPORTS,
        description: 'SOL amount in lamports embedded into each ready-to-zap zapParams payload.',
      },
      slippageBps: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SLIPPAGE_BPS,
        default: DEFAULT_SLIPPAGE_BPS,
        description: 'Slippage tolerance in basis points embedded into zapParams.',
      },
      payer: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional caller Solana pubkey embedded as zapParams.owner.',
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: [
      'generatedAtMs',
      'chain',
      'windowHours',
      'sortBy',
      'venuesIndexed',
      'composerProgramId',
      'composerFeeBps',
      'summary',
      'leaderboard',
      'copySignals',
    ],
    properties: {
      generatedAtMs: { type: 'integer' },
      chain: { type: 'string', const: 'solana' },
      windowHours: { type: 'number' },
      sortBy: { type: 'string', enum: ['score', 'inflow', 'hitRate', 'activity'] },
      venuesIndexed: { type: 'integer' },
      composerProgramId: { type: 'string' },
      composerFeeBps: { type: 'integer' },
      summary: {
        type: 'object',
        required: [
          'whalesReturned',
          'copySignalsReturned',
          'zapReadySignals',
          'totalTrackedInflowQuote',
        ],
        properties: {
          whalesReturned: { type: 'integer' },
          copySignalsReturned: { type: 'integer' },
          zapReadySignals: { type: 'integer' },
          totalTrackedInflowQuote: { type: 'number' },
        },
      },
      leaderboard: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'rank',
            'address',
            'tier',
            'whaleScore',
            'hitRate',
            'inflowQuote',
            'netInflowQuote',
            'windowEvents',
            'lastTs',
          ],
          properties: {
            rank: { type: 'integer' },
            address: { type: 'string' },
            label: { type: ['string', 'null'] },
            tier: { type: 'string', enum: ['apex', 'whale', 'shark', 'active'] },
            whaleScore: { type: 'number' },
            hitRate: { type: 'number' },
            lifetimeHits: { type: 'integer' },
            lifetimeTokens: { type: 'integer' },
            windowInits: { type: 'integer' },
            windowAdds: { type: 'integer' },
            windowRemoves: { type: 'integer' },
            windowEvents: { type: 'integer' },
            windowTokens: { type: 'integer' },
            windowPools: { type: 'integer' },
            inflowQuote: { type: 'number' },
            outflowQuote: { type: 'number' },
            netInflowQuote: { type: 'number' },
            jitRatio: { type: 'number' },
            topVenue: { type: ['string', 'null'] },
            topVenueLabel: { type: ['string', 'null'] },
            venues: { type: 'array', items: { type: 'string' } },
            followers: { type: 'integer' },
            firstTs: { type: 'integer' },
            lastTs: { type: 'integer' },
          },
        },
      },
      copySignals: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'signalId',
            'ts',
            'slot',
            'tx',
            'action',
            'wallet',
            'venue',
            'pool',
            'poolKind',
            'token',
            'funded',
            'riskWarnings',
            'confidence',
            'zapReady',
            'zapParams',
          ],
          properties: {
            signalId: { type: 'string' },
            ts: { type: 'integer' },
            slot: { type: 'integer' },
            tx: { type: 'string' },
            stage: { type: 'string' },
            action: { type: 'string', enum: ['pool_init', 'liq_add'] },
            wallet: { type: 'string' },
            walletRank: { type: ['integer', 'null'] },
            walletTier: { type: 'string' },
            walletWhaleScore: { type: 'number' },
            walletHitRate: { type: 'number' },
            walletLabel: { type: ['string', 'null'] },
            venue: { type: 'string' },
            venueLabel: { type: 'string' },
            pool: { type: 'string' },
            poolKind: { type: 'string', enum: ['constant', 'splash', 'concentrated'] },
            token: { type: 'string' },
            tokenSymbol: { type: ['string', 'null'] },
            tokenName: { type: ['string', 'null'] },
            tokenDecimals: { type: ['integer', 'null'] },
            quote: { type: ['string', 'null'] },
            quoteUi: { type: ['number', 'null'] },
            feeBps: { type: ['integer', 'null'] },
            funded: { type: 'boolean' },
            flags: { type: 'array', items: { type: 'string' } },
            riskWarnings: { type: 'array', items: { type: 'string' } },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            zapReady: { type: 'boolean' },
            zapParams: {
              type: ['object', 'null'],
              properties: {
                endpoint: { type: 'string' },
                method: { type: 'string' },
                composerProgramId: { type: 'string' },
                composerFeeBps: { type: 'integer' },
                owner: { type: 'string' },
                mint: { type: 'string' },
                pool: { type: 'string' },
                venue: { type: 'string' },
                poolKind: { type: 'string' },
                amountLamports: { type: 'string' },
                slippageBps: { type: 'integer' },
                preference: { type: 'string' },
                mode: { type: 'string' },
                venueParams: { type: 'object' },
              },
            },
          },
        },
      },
    },
  },
  async handler(body: Record<string, unknown>, ctx: X402HandlerContext = {}) {
    try {
      const candidateComposer =
        ctx?.composerProgramId ??
        (typeof ctx?.services?.composerProgramId === 'string'
          ? ctx.services.composerProgramId
          : undefined)
      const composerProgramId =
        candidateComposer && validPublicKey(candidateComposer)
          ? candidateComposer
          : LP_ZAP_DECLARED_PROGRAM_ID
      const input = parseInput(body, composerProgramId)
      const database = await resolveDb(ctx)
      const nowFn =
        typeof ctx?.now === 'function'
          ? ctx.now
          : typeof ctx?.services?.now === 'function'
            ? (ctx.services.now as () => number)
            : null
      const nowMs = nowFn ? nowFn() : Date.now()
      const payload = queryTopLps(database, input, composerProgramId, nowMs)
      const board = Array.isArray((payload as any)?.leaderboard) ? ((payload as any).leaderboard as Array<{ windowEvents?: unknown }>) : []
      const windowEvents = board.reduce((n, r) => n + (Number(r?.windowEvents) || 0), 0)
      if (firehoseDownAndEmpty(ctx, windowEvents)) return firehoseDownResponse()
      return { status: 200, body: payload }
    } catch (err) {
      if (err instanceof ValidationError) {
        return {
          status: err.status,
          body: { error: err.message, code: err.code },
        }
      }
      return {
        status: 500,
        body: {
          error: 'Failed to compute top LP whale leaderboard',
          code: 'INTERNAL_ERROR',
        },
      }
    }
  },
}

export const endpoint: X402EndpointSpec = walletsTopLpsEndpoint
export default walletsTopLpsEndpoint
