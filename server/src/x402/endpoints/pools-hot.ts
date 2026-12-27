// Specialized x402 v2 endpoint: POST /api/x402/pools/hot ($0.0002 / 200 micro-USDC)
// Real-time 37-DEX Solana LP firehose alpha snapshot: velocity (events/hr),
// quote inflow/hr, young-pool flags, and venue/minInflow/flag filters.

import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { programIds as solanaProgramIds, venueOf as solanaVenueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'
import { firehoseDownAndEmpty, firehoseDownResponse } from '../firehose-gate.ts'

export const LP_ZAP_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  headers?: Record<string, string | string[] | undefined>
  payment?: Record<string, unknown>
  services?: Record<string, unknown>
  req?: IncomingMessage
  db?: DatabaseSync
  now?: () => number
  prices?: Record<string, number>
  lanesConnected?: number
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
  handler: (body: Record<string, unknown>, ctx: X402HandlerContext) => Promise<{ status: number; body: Record<string, unknown> }>
}

export type SortMode = 'alpha' | 'velocity' | 'inflow' | 'young' | 'newest'

export interface HotPoolSnapshot {
  pool: string
  venue: string
  venueProgramId: string | null
  token: string | null
  tokenSymbol: string | null
  tokenName: string | null
  tokenDecimals: number | null
  quote: string | null
  quoteSymbol: string | null
  creator: string | null
  feeBps: number | null
  funded: boolean
  createdTs: number | null
  lastEventTs: number | null
  latestSlot: number | null
  ageHours: number | null
  isYoungPool: boolean
  youngFlags: string[]
  flags: string[]
  riskFlags: string[]
  velocity: {
    eventsInWindow: number
    addsInWindow: number
    removesInWindow: number
    initsInWindow: number
    uniqueWallets: number
    confirmedEvents: number
    pendingEvents: number
    eventsPerHr: number
    addsPerHr: number
    removesPerHr: number
    addRemoveRatio: number | null
    effectiveHours: number
  }
  inflow: {
    quoteSymbol: string | null
    inflowQuote: number
    outflowQuote: number
    netInflowQuote: number
    inflowPerHr: number
    netInflowPerHr: number
    inflowUsdEstimate: number | null
    inflowUsdPerHrEstimate: number | null
  }
  tokenContext: {
    launchedTs: number | null
    launchVenue: string | null
    graduatedTs: number | null
    pools: number
    fundedPools: number
    lpWallets: number
    tokenScore: number
  }
  alphaScore: number
  zapHint: {
    endpoint: string
    pool: string
    venue: string
    token: string | null
    quote: string | null
  }
}

const SOLANA_QUOTES: Record<string, { symbol: string; decimals: number }> = {
  So11111111111111111111111111111111111111112: { symbol: 'SOL', decimals: 9 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: 'USDC', decimals: 6 },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: 'USDT', decimals: 6 },
  USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: { symbol: 'USD1', decimals: 6 },
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': { symbol: 'PYUSD', decimals: 6 },
}

const QUOTE_SYMBOL_TO_MINT: Record<string, string> = {
  SOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  USD1: 'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB',
  PYUSD: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo',
}

const STABLE_QUOTES = new Set(['USDC', 'USDT', 'USD1', 'PYUSD', 'USDG'])

// Build canonical 37-DEX lookup maps directly from FTL's solana/programs.ts registry
const VENUE_TO_PROGRAM = new Map<string, string>()
for (const [program, venue] of solanaVenueOf.entries()) {
  if (!VENUE_TO_PROGRAM.has(venue)) VENUE_TO_PROGRAM.set(venue, program)
}
const VENUE_ALIASES: Record<string, string> = {
  'raydium-amm-v4': 'raydium-amm',
}

export const SUPPORTED_SOLANA_VENUES: readonly string[] = Object.freeze([...VENUE_TO_PROGRAM.keys()])
const SUPPORTED_VENUE_SET = new Set<string>(SUPPORTED_SOLANA_VENUES)

const FTL_FLAGS = [
  'pounce',
  'burst_4_300',
  'burst_5_600',
  'honeypot_fee',
  'ladder',
  'jit',
  'multi_venue',
  'first_pool',
] as const

const DERIVED_YOUNG_FLAGS = [
  'fresh_15m',
  'fresh_1h',
  'young_pool',
  'pre_graduation',
  'high_velocity',
  'inflow_surge',
  'unfunded',
  'high_fee',
] as const

export const ALLOWED_FLAGS: readonly string[] = Object.freeze([...FTL_FLAGS, ...DERIVED_YOUNG_FLAGS])
const ALLOWED_FLAG_SET = new Set<string>(ALLOWED_FLAGS)
const RISK_FLAG_SET = new Set<string>(['honeypot_fee', 'ladder', 'jit', 'high_fee', 'unfunded'])
const SORT_MODES = new Set<SortMode>(['alpha', 'velocity', 'inflow', 'young', 'newest'])

const MAX_ARRAY_ITEMS = 8
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 25
const DEFAULT_WINDOW_HOURS = 6
const DEFAULT_YOUNG_MAX_AGE_HOURS = 6
const MIN_HOURS = 0.1
const MAX_HOURS = 72
const MAX_NUMERIC_FILTER = 1e15

const ALLOWED_KEYS = new Set([
  'windowHours',
  'youngMaxAgeHours',
  'limit',
  'sort',
  'venue',
  'venues',
  'minInflow',
  'minInflowPerHr',
  'minVelocity',
  'youngOnly',
  'fundedOnly',
  'token',
  'quote',
  'creator',
  'pools',
  'includeFlags',
  'excludeFlags',
])

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

interface ValidatedInput {
  windowHours: number
  youngMaxAgeHours: number
  limit: number
  sort: SortMode
  venues: string[] | null
  minInflow: number
  minInflowPerHr: number
  minVelocity: number
  youngOnly: boolean
  fundedOnly: boolean
  token: string | null
  quote: string | null
  creator: string | null
  pools: string[] | null
  includeFlags: string[]
  excludeFlags: string[]
}

function errResp(status: number, code: string, message: string): { status: number; body: Record<string, unknown> } {
  return { status, body: { ok: false, error: { code, message } } }
}

function round(v: number, digits = 4): number {
  if (!Number.isFinite(v)) return 0
  const m = 10 ** digits
  return Math.round(v * m) / m
}

function normalizeVenue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const slug = raw.trim().toLowerCase()
  if (!slug || slug.length > 48 || !/^[a-z0-9-]+$/.test(slug)) return null
  const canonical = VENUE_ALIASES[slug] ?? slug
  return SUPPORTED_VENUE_SET.has(canonical) ? canonical : null
}

function containsSelfComposeReference(body: Record<string, unknown>): boolean {
  if (body.programId === LP_ZAP_PROGRAM_ID) return true
  if (body.token === LP_ZAP_PROGRAM_ID || body.quote === LP_ZAP_PROGRAM_ID || body.creator === LP_ZAP_PROGRAM_ID) return true
  if (Array.isArray(body.pools) && body.pools.some(p => p === LP_ZAP_PROGRAM_ID)) return true
  if (Array.isArray(body.instructions)) {
    for (const ix of body.instructions) {
      if (ix && typeof ix === 'object' && !Array.isArray(ix) && (ix as Record<string, unknown>).programId === LP_ZAP_PROGRAM_ID) {
        return true
      }
    }
  }
  return false
}

function parseInput(rawBody: unknown): { ok: true; value: ValidatedInput } | { ok: false; response: { status: number; body: Record<string, unknown> } } {
  if (rawBody === undefined) rawBody = {}
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, response: errResp(400, 'INVALID_BODY', 'Request body must be a JSON object') }
  }
  const body = rawBody as Record<string, unknown>

  for (const key of Object.keys(body)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      return { ok: false, response: errResp(400, 'INVALID_KEY', 'Reserved property name is not allowed') }
    }
  }

  // Adversarial check: explicitly reject any self-compose reference to lp-zap program
  if (containsSelfComposeReference(body)) {
    return {
      ok: false,
      response: errResp(400, 'SELF_COMPOSE_DISALLOWED', `Self-composition or targeting of lp-zap program ${LP_ZAP_PROGRAM_ID} is disallowed`),
    }
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, response: errResp(400, 'UNKNOWN_PARAMETER', 'Unsupported request parameter') }
    }
  }

  // windowHours
  let windowHours = DEFAULT_WINDOW_HOURS
  if (body.windowHours !== undefined) {
    if (typeof body.windowHours !== 'number' || !Number.isFinite(body.windowHours) || body.windowHours < MIN_HOURS || body.windowHours > MAX_HOURS) {
      return { ok: false, response: errResp(400, 'INVALID_WINDOW', `windowHours must be a finite number between ${MIN_HOURS} and ${MAX_HOURS}`) }
    }
    windowHours = body.windowHours
  }

  // youngMaxAgeHours
  let youngMaxAgeHours = DEFAULT_YOUNG_MAX_AGE_HOURS
  if (body.youngMaxAgeHours !== undefined) {
    if (typeof body.youngMaxAgeHours !== 'number' || !Number.isFinite(body.youngMaxAgeHours) || body.youngMaxAgeHours < MIN_HOURS || body.youngMaxAgeHours > MAX_HOURS) {
      return { ok: false, response: errResp(400, 'INVALID_YOUNG_AGE', `youngMaxAgeHours must be a finite number between ${MIN_HOURS} and ${MAX_HOURS}`) }
    }
    youngMaxAgeHours = body.youngMaxAgeHours
  }

  // limit
  let limit = DEFAULT_LIMIT
  if (body.limit !== undefined) {
    if (typeof body.limit !== 'number' || !Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > MAX_LIMIT) {
      return { ok: false, response: errResp(400, 'INVALID_LIMIT', `limit must be an integer between 1 and ${MAX_LIMIT}`) }
    }
    limit = body.limit
  }

  // sort
  let sort: SortMode = 'alpha'
  if (body.sort !== undefined) {
    if (typeof body.sort !== 'string' || !SORT_MODES.has(body.sort as SortMode)) {
      return { ok: false, response: errResp(400, 'INVALID_SORT', 'sort must be one of: alpha, velocity, inflow, young, newest') }
    }
    sort = body.sort as SortMode
  }

  // venue / venues (bounded <= 8)
  const venueSet = new Set<string>()
  if (body.venue !== undefined) {
    const v = normalizeVenue(body.venue)
    if (!v) {
      return { ok: false, response: errResp(400, 'INVALID_VENUE', 'venue must be a valid slug from the 37 indexed Solana DEXs') }
    }
    venueSet.add(v)
  }
  if (body.venues !== undefined) {
    if (!Array.isArray(body.venues)) {
      return { ok: false, response: errResp(400, 'INVALID_VENUES', 'venues must be an array of Solana DEX venue slugs') }
    }
    if (body.venues.length > MAX_ARRAY_ITEMS) {
      return { ok: false, response: errResp(400, 'ARRAY_LIMIT_EXCEEDED', `venues cannot exceed ${MAX_ARRAY_ITEMS} entries`) }
    }
    for (const item of body.venues) {
      const v = normalizeVenue(item)
      if (!v) {
        return { ok: false, response: errResp(400, 'INVALID_VENUE', 'Each entry in venues must be a valid slug from the 37 indexed Solana DEXs') }
      }
      venueSet.add(v)
    }
    if (venueSet.size > MAX_ARRAY_ITEMS) {
      return { ok: false, response: errResp(400, 'ARRAY_LIMIT_EXCEEDED', `Combined venue filters cannot exceed ${MAX_ARRAY_ITEMS} entries`) }
    }
  }
  const venues = venueSet.size > 0 ? [...venueSet] : null

  // numeric thresholds
  let minInflow = 0
  if (body.minInflow !== undefined) {
    if (typeof body.minInflow !== 'number' || !Number.isFinite(body.minInflow) || body.minInflow < 0 || body.minInflow > MAX_NUMERIC_FILTER) {
      return { ok: false, response: errResp(400, 'INVALID_MIN_INFLOW', 'minInflow must be a finite non-negative number') }
    }
    minInflow = body.minInflow
  }

  let minInflowPerHr = 0
  if (body.minInflowPerHr !== undefined) {
    if (typeof body.minInflowPerHr !== 'number' || !Number.isFinite(body.minInflowPerHr) || body.minInflowPerHr < 0 || body.minInflowPerHr > MAX_NUMERIC_FILTER) {
      return { ok: false, response: errResp(400, 'INVALID_MIN_INFLOW_PER_HR', 'minInflowPerHr must be a finite non-negative number') }
    }
    minInflowPerHr = body.minInflowPerHr
  }

  let minVelocity = 0
  if (body.minVelocity !== undefined) {
    if (typeof body.minVelocity !== 'number' || !Number.isFinite(body.minVelocity) || body.minVelocity < 0 || body.minVelocity > MAX_NUMERIC_FILTER) {
      return { ok: false, response: errResp(400, 'INVALID_MIN_VELOCITY', 'minVelocity must be a finite non-negative number') }
    }
    minVelocity = body.minVelocity
  }

  // booleans
  let youngOnly = false
  if (body.youngOnly !== undefined) {
    if (typeof body.youngOnly !== 'boolean') {
      return { ok: false, response: errResp(400, 'INVALID_YOUNG_ONLY', 'youngOnly must be a boolean') }
    }
    youngOnly = body.youngOnly
  }

  let fundedOnly = false
  if (body.fundedOnly !== undefined) {
    if (typeof body.fundedOnly !== 'boolean') {
      return { ok: false, response: errResp(400, 'INVALID_FUNDED_ONLY', 'fundedOnly must be a boolean') }
    }
    fundedOnly = body.fundedOnly
  }

  // pubkey filters
  let token: string | null = null
  if (body.token !== undefined) {
    if (!validPublicKey(body.token)) {
      return { ok: false, response: errResp(400, 'INVALID_PUBKEY', 'token must be a valid Solana base58 public key') }
    }
    token = body.token
  }

  let quote: string | null = null
  if (body.quote !== undefined) {
    if (typeof body.quote !== 'string' || !body.quote.trim()) {
      return { ok: false, response: errResp(400, 'INVALID_QUOTE', 'quote must be a known quote symbol (SOL, USDC, USDT, USD1, PYUSD) or valid Solana public key') }
    }
    const upper = body.quote.trim().toUpperCase()
    if (Object.prototype.hasOwnProperty.call(QUOTE_SYMBOL_TO_MINT, upper)) {
      quote = QUOTE_SYMBOL_TO_MINT[upper]
    } else if (validPublicKey(body.quote)) {
      quote = body.quote
    } else {
      return { ok: false, response: errResp(400, 'INVALID_PUBKEY', 'quote must be a known quote symbol (SOL, USDC, USDT, USD1, PYUSD) or valid Solana public key') }
    }
  }

  let creator: string | null = null
  if (body.creator !== undefined) {
    if (!validPublicKey(body.creator)) {
      return { ok: false, response: errResp(400, 'INVALID_PUBKEY', 'creator must be a valid Solana base58 public key') }
    }
    creator = body.creator
  }

  let pools: string[] | null = null
  if (body.pools !== undefined) {
    if (!Array.isArray(body.pools)) {
      return { ok: false, response: errResp(400, 'INVALID_POOLS', 'pools must be an array of Solana pool public keys') }
    }
    if (body.pools.length > MAX_ARRAY_ITEMS) {
      return { ok: false, response: errResp(400, 'ARRAY_LIMIT_EXCEEDED', `pools cannot exceed ${MAX_ARRAY_ITEMS} entries`) }
    }
    const dedup = new Set<string>()
    for (const p of body.pools) {
      if (!validPublicKey(p)) {
        return { ok: false, response: errResp(400, 'INVALID_PUBKEY', 'Each entry in pools must be a valid Solana base58 public key') }
      }
      dedup.add(p)
    }
    pools = dedup.size > 0 ? [...dedup] : null
  }

  // flags (bounded <= 8)
  const parseFlagArray = (val: unknown, field: string): { ok: true; flags: string[] } | { ok: false; response: { status: number; body: Record<string, unknown> } } => {
    if (val === undefined) return { ok: true, flags: [] }
    if (!Array.isArray(val)) return { ok: false, response: errResp(400, 'INVALID_FLAGS', `${field} must be an array of flag names`) }
    if (val.length > MAX_ARRAY_ITEMS) return { ok: false, response: errResp(400, 'ARRAY_LIMIT_EXCEEDED', `${field} cannot exceed ${MAX_ARRAY_ITEMS} entries`) }
    const out = new Set<string>()
    for (const item of val) {
      if (typeof item !== 'string' || !ALLOWED_FLAG_SET.has(item)) {
        return { ok: false, response: errResp(400, 'INVALID_FLAG', `Unsupported flag in ${field}`) }
      }
      out.add(item)
    }
    return { ok: true, flags: [...out] }
  }

  const inc = parseFlagArray(body.includeFlags, 'includeFlags')
  if (!inc.ok) return inc
  const exc = parseFlagArray(body.excludeFlags, 'excludeFlags')
  if (!exc.ok) return exc

  return {
    ok: true,
    value: {
      windowHours,
      youngMaxAgeHours,
      limit,
      sort,
      venues,
      minInflow,
      minInflowPerHr,
      minVelocity,
      youngOnly,
      fundedOnly,
      token,
      quote,
      creator,
      pools,
      includeFlags: inc.flags,
      excludeFlags: exc.flags,
    },
  }
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function parseConcatFlags(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  const set = new Set<string>()
  for (const part of raw.split('||')) {
    for (const f of parseJsonStringArray(part)) set.add(f)
  }
  return [...set]
}

function computeAlphaScore(params: {
  eventsPerHr: number
  netInflowUsdEqPerHr: number
  uniqueWallets: number
  funded: boolean
  youngFlags: string[]
  flags: string[]
}): number {
  let score = 0
  score += Math.min(40, params.eventsPerHr * 2.5)
  score += Math.min(35, Math.log10(1 + Math.max(0, params.netInflowUsdEqPerHr)) * 10)
  score += Math.min(15, params.uniqueWallets * 2.5)
  score += params.funded ? 8 : -10

  if (params.youngFlags.includes('fresh_15m')) score += 6
  else if (params.youngFlags.includes('fresh_1h')) score += 4
  else if (params.youngFlags.includes('young_pool')) score += 2

  for (const f of params.flags) {
    if (f === 'pounce') score += 5
    else if (f === 'burst_4_300') score += 8
    else if (f === 'burst_5_600') score += 10
    else if (f === 'multi_venue') score += 6
    else if (f === 'first_pool') score += 2
    else if (f === 'honeypot_fee') score -= 40
    else if (f === 'ladder') score -= 15
    else if (f === 'jit') score -= 10
  }
  return round(Math.max(0, Math.min(100, score)), 2)
}

interface RawPoolRow {
  address: string
  venue: string
  token: string | null
  quote: string | null
  fee_bps: number | null
  created_ts: number | null
  creator: string | null
  funded: number
  events_in_window: number
  adds_in_window: number
  removes_in_window: number
  inits_in_window: number
  unique_wallets: number
  inflow_quote: number
  outflow_quote: number
  last_event_ts: number | null
  first_event_ts: number | null
  latest_slot: number | null
  confirmed_events: number
  pending_events: number
  event_flags_concat: string | null
  t_symbol: string | null
  t_name: string | null
  t_decimals: number | null
  t_launched_ts: number | null
  t_launch_venue: string | null
  t_graduated_ts: number | null
  t_first_pool_ts: number | null
  t_pools: number | null
  t_funded_pools: number | null
  t_lp_wallets: number | null
  t_score: number | null
  t_flags: string | null
}

let cachedDefaultDb: Promise<DatabaseSync> | null = null
let cachedLaneStatus: Promise<() => Array<{ chain: string; enabled: boolean; connected: boolean }>> | null = null

function getInjectedDb(ctx: X402HandlerContext): DatabaseSync | undefined {
  return ctx.db ?? (ctx.services?.db as DatabaseSync | undefined)
}

function getInjectedNow(ctx: X402HandlerContext): (() => number) | undefined {
  if (typeof ctx.now === 'function') return ctx.now
  if (typeof ctx.services?.now === 'function') return ctx.services.now as () => number
  return undefined
}

function getInjectedPrices(ctx: X402HandlerContext): Record<string, number> | undefined {
  if (ctx.prices && typeof ctx.prices === 'object') return ctx.prices
  if (ctx.services?.prices && typeof ctx.services.prices === 'object') return ctx.services.prices as Record<string, number>
  return undefined
}

function getInjectedLanesConnected(ctx: X402HandlerContext): number | undefined {
  if (typeof ctx.lanesConnected === 'number' && Number.isFinite(ctx.lanesConnected)) return ctx.lanesConnected
  if (typeof ctx.services?.lanesConnected === 'number' && Number.isFinite(ctx.services.lanesConnected)) return ctx.services.lanesConnected
  return undefined
}

async function resolveDb(ctx: X402HandlerContext): Promise<DatabaseSync> {
  const injected = getInjectedDb(ctx)
  if (injected) return injected
  if (!cachedDefaultDb) {
    cachedDefaultDb = import('../../db.ts').then(m => m.db)
  }
  return cachedDefaultDb
}

async function resolveLanesConnected(ctx: X402HandlerContext): Promise<number> {
  const injectedLanes = getInjectedLanesConnected(ctx)
  if (injectedLanes !== undefined) {
    return Math.max(0, Math.floor(injectedLanes))
  }
  if (getInjectedDb(ctx)) return 0
  try {
    if (!cachedLaneStatus) {
      cachedLaneStatus = import('../../hub.ts').then(m => m.laneStatus)
    }
    const fn = await cachedLaneStatus
    return fn().filter(l => l.chain === 'solana' && l.enabled && l.connected).length
  } catch {
    return 0
  }
}

export async function handlePoolsHot(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseInput(body)
  if (!parsed.ok) return parsed.response
  const input = parsed.value

  try {
    const database = await resolveDb(ctx)
    const nowFn = getInjectedNow(ctx)
    const now = nowFn ? nowFn() : Date.now()
    const cutoffTs = Math.floor(now - input.windowHours * 3_600_000)

    const where: string[] = ["p.chain = 'solana'", '(p.created_ts >= ? OR agg.last_event_ts >= ?)']
    const args: Array<string | number> = [cutoffTs, cutoffTs, cutoffTs]

    if (input.venues) {
      const expanded: string[] = []
      for (const v of input.venues) {
        expanded.push(v)
        if (v === 'raydium-amm') expanded.push('raydium-amm-v4')
      }
      where.push(`p.venue IN (${expanded.map(() => '?').join(',')})`)
      args.push(...expanded)
    }
    if (input.fundedOnly) {
      where.push('p.funded = 1')
    }
    if (input.token) {
      where.push('COALESCE(p.token, agg.last_token) = ?')
      args.push(input.token)
    }
    if (input.quote) {
      where.push('COALESCE(p.quote, agg.last_quote) = ?')
      args.push(input.quote)
    }
    if (input.creator) {
      where.push('p.creator = ?')
      args.push(input.creator)
    }
    if (input.pools) {
      where.push(`p.address IN (${input.pools.map(() => '?').join(',')})`)
      args.push(...input.pools)
    }

    const sql = `
      WITH agg AS (
        SELECT
          e.pool AS pool_address,
          COUNT(*) AS events_in_window,
          SUM(CASE WHEN e.kind IN ('pool_init', 'liq_add') THEN 1 ELSE 0 END) AS adds_in_window,
          SUM(CASE WHEN e.kind = 'liq_remove' THEN 1 ELSE 0 END) AS removes_in_window,
          SUM(CASE WHEN e.kind = 'pool_init' THEN 1 ELSE 0 END) AS inits_in_window,
          COUNT(DISTINCT e.wallet) AS unique_wallets,
          COALESCE(SUM(CASE WHEN e.kind IN ('pool_init', 'liq_add') THEN COALESCE(e.quote_ui, 0) ELSE 0 END), 0) AS inflow_quote,
          COALESCE(SUM(CASE WHEN e.kind = 'liq_remove' THEN COALESCE(e.quote_ui, 0) ELSE 0 END), 0) AS outflow_quote,
          MAX(e.ts) AS last_event_ts,
          MIN(e.ts) AS first_event_ts,
          MAX(e.slot) AS latest_slot,
          SUM(CASE WHEN e.stage = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_events,
          SUM(CASE WHEN e.stage = 'pending' THEN 1 ELSE 0 END) AS pending_events,
          GROUP_CONCAT(e.flags, '||') AS event_flags_concat,
          MAX(e.token) AS last_token,
          MAX(e.quote) AS last_quote
        FROM events e
        WHERE e.chain = 'solana'
          AND e.pool IS NOT NULL
          AND e.pool != ''
          AND e.stage != 'failed'
          AND e.ts >= ?
          AND e.kind IN ('pool_init', 'liq_add', 'liq_remove', 'launch')
        GROUP BY e.pool
      )
      SELECT
        p.address,
        p.venue,
        COALESCE(p.token, agg.last_token) AS token,
        COALESCE(p.quote, agg.last_quote) AS quote,
        p.fee_bps,
        p.created_ts,
        p.creator,
        p.funded,
        COALESCE(agg.events_in_window, 0) AS events_in_window,
        COALESCE(agg.adds_in_window, 0) AS adds_in_window,
        COALESCE(agg.removes_in_window, 0) AS removes_in_window,
        COALESCE(agg.inits_in_window, 0) AS inits_in_window,
        COALESCE(agg.unique_wallets, 0) AS unique_wallets,
        COALESCE(agg.inflow_quote, 0) AS inflow_quote,
        COALESCE(agg.outflow_quote, 0) AS outflow_quote,
        agg.last_event_ts,
        agg.first_event_ts,
        agg.latest_slot,
        COALESCE(agg.confirmed_events, 0) AS confirmed_events,
        COALESCE(agg.pending_events, 0) AS pending_events,
        agg.event_flags_concat,
        t.symbol AS t_symbol,
        t.name AS t_name,
        t.decimals AS t_decimals,
        t.launched_ts AS t_launched_ts,
        t.launch_venue AS t_launch_venue,
        t.graduated_ts AS t_graduated_ts,
        t.first_pool_ts AS t_first_pool_ts,
        t.pools AS t_pools,
        t.funded_pools AS t_funded_pools,
        t.lp_wallets AS t_lp_wallets,
        t.score AS t_score,
        t.flags AS t_flags
      FROM pools p
      LEFT JOIN agg ON agg.pool_address = p.address
      LEFT JOIN tokens t ON t.chain = 'solana' AND t.address = COALESCE(p.token, agg.last_token)
      WHERE ${where.join(' AND ')}
      LIMIT 2000
    `

    const rows = database.prepare(sql).all(...args) as unknown as RawPoolRow[]
    const priceMarks: Record<string, number> = {
      USDC: 1,
      USDT: 1,
      USD1: 1,
      PYUSD: 1,
      USDG: 1,
      ...(getInjectedPrices(ctx) ?? {}),
    }

    const activeVenueSet = new Set<string>()
    const totalInflowQuoteBySymbol: Record<string, number> = {}
    let totalEventsInWindow = 0
    let youngPoolsCount = 0

    const snapshots: HotPoolSnapshot[] = []

    for (const r of rows) {
      const canonicalVenue = VENUE_ALIASES[r.venue] ?? r.venue
      const quoteInfo = r.quote ? SOLANA_QUOTES[r.quote] : undefined
      const quoteSymbol = quoteInfo?.symbol ?? null
      const funded = r.funded === 1
      const createdTs = typeof r.created_ts === 'number' ? r.created_ts : null
      const lastEventTs = typeof r.last_event_ts === 'number' ? r.last_event_ts : createdTs
      const firstEventTs = typeof r.first_event_ts === 'number' ? r.first_event_ts : createdTs

      const ageMs = createdTs !== null ? Math.max(0, now - createdTs) : null
      const ageHours = ageMs !== null ? round(ageMs / 3_600_000, 3) : null

      const tokenBornTs = r.t_launched_ts ?? r.t_first_pool_ts ?? null
      const tokenAgeHours = tokenBornTs !== null ? Math.max(0, now - tokenBornTs) / 3_600_000 : null

      const isYoungPool = (ageHours !== null && ageHours <= input.youngMaxAgeHours)
        || (tokenAgeHours !== null && tokenAgeHours <= input.youngMaxAgeHours)

      const spanOrigin = Math.max(cutoffTs, createdTs ?? firstEventTs ?? cutoffTs)
      const activeSpanHours = Math.max(0, now - spanOrigin) / 3_600_000
      const effectiveHours = round(Math.min(input.windowHours, Math.max(0.25, activeSpanHours)), 4)

      const eventsInWindow = Number(r.events_in_window ?? 0)
      const addsInWindow = Number(r.adds_in_window ?? 0)
      const removesInWindow = Number(r.removes_in_window ?? 0)
      const initsInWindow = Number(r.inits_in_window ?? 0)
      const uniqueWallets = Number(r.unique_wallets ?? 0)
      const confirmedEvents = Number(r.confirmed_events ?? 0)
      const pendingEvents = Number(r.pending_events ?? 0)

      const eventsPerHr = round(eventsInWindow / effectiveHours, 3)
      const addsPerHr = round(addsInWindow / effectiveHours, 3)
      const removesPerHr = round(removesInWindow / effectiveHours, 3)
      const addRemoveRatio = removesInWindow > 0 ? round(addsInWindow / removesInWindow, 3) : (addsInWindow > 0 ? addsInWindow : null)

      const inflowQuote = round(Number(r.inflow_quote ?? 0), 6)
      const outflowQuote = round(Number(r.outflow_quote ?? 0), 6)
      const netInflowQuote = round(inflowQuote - outflowQuote, 6)
      const inflowPerHr = round(inflowQuote / effectiveHours, 6)
      const netInflowPerHr = round(netInflowQuote / effectiveHours, 6)

      const mark = quoteSymbol && typeof priceMarks[quoteSymbol] === 'number' && Number.isFinite(priceMarks[quoteSymbol]) && priceMarks[quoteSymbol] > 0
        ? priceMarks[quoteSymbol]
        : null
      const inflowUsdEstimate = mark !== null ? round(inflowQuote * mark, 2) : null
      const inflowUsdPerHrEstimate = mark !== null ? round(inflowPerHr * mark, 2) : null

      // Combine FTL event & token flags
      const ftlFlagSet = new Set<string>([
        ...parseConcatFlags(r.event_flags_concat),
        ...parseJsonStringArray(r.t_flags),
      ])
      if (r.fee_bps !== null && r.fee_bps >= 7000) ftlFlagSet.add('honeypot_fee')
      const flags = [...ftlFlagSet].filter(f => ALLOWED_FLAG_SET.has(f))

      // Derived young-pool & velocity flags
      const youngFlagSet = new Set<string>()
      if (ageHours !== null && ageHours <= 0.25) youngFlagSet.add('fresh_15m')
      if (ageHours !== null && ageHours <= 1) youngFlagSet.add('fresh_1h')
      if (isYoungPool) youngFlagSet.add('young_pool')
      if (r.t_launched_ts !== null && r.t_graduated_ts === null) youngFlagSet.add('pre_graduation')
      if (eventsPerHr >= 6) youngFlagSet.add('high_velocity')
      const surgeThreshold = quoteSymbol && STABLE_QUOTES.has(quoteSymbol) ? 500 : 10
      if (netInflowPerHr >= surgeThreshold) youngFlagSet.add('inflow_surge')
      if (!funded) youngFlagSet.add('unfunded')
      if (r.fee_bps !== null && r.fee_bps >= 200) youngFlagSet.add('high_fee')
      const youngFlags = [...youngFlagSet]

      const allPoolFlags = new Set<string>([...flags, ...youngFlags])
      const riskFlags = [...allPoolFlags].filter(f => RISK_FLAG_SET.has(f))

      // Post-aggregation filters
      if (inflowQuote < input.minInflow) continue
      if (inflowPerHr < input.minInflowPerHr) continue
      if (eventsPerHr < input.minVelocity) continue
      if (input.youngOnly && !isYoungPool) continue
      if (input.includeFlags.length > 0 && !input.includeFlags.some(f => allPoolFlags.has(f))) continue
      if (input.excludeFlags.length > 0 && input.excludeFlags.some(f => allPoolFlags.has(f))) continue

      const rankingUsdMultiplier = mark ?? (quoteSymbol === 'SOL' ? 150 : 1)
      const alphaScore = computeAlphaScore({
        eventsPerHr,
        netInflowUsdEqPerHr: netInflowPerHr * rankingUsdMultiplier,
        uniqueWallets,
        funded,
        youngFlags,
        flags,
      })

      activeVenueSet.add(canonicalVenue)
      totalEventsInWindow += eventsInWindow
      if (isYoungPool) youngPoolsCount++
      if (inflowQuote > 0) {
        const sym = quoteSymbol ?? 'OTHER'
        totalInflowQuoteBySymbol[sym] = round((totalInflowQuoteBySymbol[sym] ?? 0) + inflowQuote, 4)
      }

      snapshots.push({
        pool: r.address,
        venue: canonicalVenue,
        venueProgramId: VENUE_TO_PROGRAM.get(canonicalVenue) ?? null,
        token: r.token ?? null,
        tokenSymbol: r.t_symbol ?? null,
        tokenName: r.t_name ?? null,
        tokenDecimals: typeof r.t_decimals === 'number' ? r.t_decimals : null,
        quote: r.quote ?? null,
        quoteSymbol,
        creator: r.creator ?? null,
        feeBps: typeof r.fee_bps === 'number' ? r.fee_bps : null,
        funded,
        createdTs,
        lastEventTs,
        latestSlot: typeof r.latest_slot === 'number' ? r.latest_slot : null,
        ageHours,
        isYoungPool,
        youngFlags,
        flags,
        riskFlags,
        velocity: {
          eventsInWindow,
          addsInWindow,
          removesInWindow,
          initsInWindow,
          uniqueWallets,
          confirmedEvents,
          pendingEvents,
          eventsPerHr,
          addsPerHr,
          removesPerHr,
          addRemoveRatio,
          effectiveHours,
        },
        inflow: {
          quoteSymbol,
          inflowQuote,
          outflowQuote,
          netInflowQuote,
          inflowPerHr,
          netInflowPerHr,
          inflowUsdEstimate,
          inflowUsdPerHrEstimate,
        },
        tokenContext: {
          launchedTs: typeof r.t_launched_ts === 'number' ? r.t_launched_ts : null,
          launchVenue: r.t_launch_venue ?? null,
          graduatedTs: typeof r.t_graduated_ts === 'number' ? r.t_graduated_ts : null,
          pools: Number(r.t_pools ?? 0),
          fundedPools: Number(r.t_funded_pools ?? 0),
          lpWallets: Number(r.t_lp_wallets ?? 0),
          tokenScore: Number(r.t_score ?? 0),
        },
        alphaScore,
        zapHint: {
          endpoint: '/api/x402/lp-zap/in',
          pool: r.address,
          venue: canonicalVenue,
          token: r.token ?? null,
          quote: r.quote ?? null,
        },
      })
    }

    snapshots.sort((a, b) => {
      if (input.sort === 'velocity') {
        return (b.velocity.eventsPerHr - a.velocity.eventsPerHr)
          || (b.inflow.inflowPerHr - a.inflow.inflowPerHr)
          || (b.alphaScore - a.alphaScore)
      }
      if (input.sort === 'inflow') {
        return (b.inflow.inflowPerHr - a.inflow.inflowPerHr)
          || (b.inflow.inflowQuote - a.inflow.inflowQuote)
          || (b.velocity.eventsPerHr - a.velocity.eventsPerHr)
      }
      if (input.sort === 'young' || input.sort === 'newest') {
        return ((b.createdTs ?? 0) - (a.createdTs ?? 0))
          || (b.alphaScore - a.alphaScore)
      }
      return (b.alphaScore - a.alphaScore)
        || (b.velocity.eventsPerHr - a.velocity.eventsPerHr)
        || (b.inflow.inflowPerHr - a.inflow.inflowPerHr)
        || ((b.lastEventTs ?? 0) - (a.lastEventTs ?? 0))
    })

    if (firehoseDownAndEmpty(ctx, totalEventsInWindow)) return firehoseDownResponse()
    const returnedPools = snapshots.slice(0, input.limit)
    const lanesConnected = await resolveLanesConnected(ctx)

    return {
      status: 200,
      body: {
        ok: true,
        endpoint: '/api/x402/pools/hot',
        chain: 'solana',
        generatedAtMs: now,
        windowHours: input.windowHours,
        youngMaxAgeHours: input.youngMaxAgeHours,
        sort: input.sort,
        filters: {
          venues: input.venues,
          minInflow: input.minInflow,
          minInflowPerHr: input.minInflowPerHr,
          minVelocity: input.minVelocity,
          youngOnly: input.youngOnly,
          fundedOnly: input.fundedOnly,
          token: input.token,
          quote: input.quote,
          creator: input.creator,
          pools: input.pools,
          includeFlags: input.includeFlags,
          excludeFlags: input.excludeFlags,
          limit: input.limit,
        },
        firehose: {
          venuesIndexed: solanaProgramIds.length,
          activeVenuesInWindow: activeVenueSet.size,
          totalEventsInWindow,
          totalInflowQuoteBySymbol,
          youngPoolsCount,
          lanesConnected,
        },
        totalMatched: snapshots.length,
        returned: returnedPools.length,
        pools: returnedPools,
        disclosure: {
          priceUsdcMicro: 200,
          priceUsdc: '0.0002',
          dataSource: 'ftl-37dex-firehose-sqlite',
          nonCustodial: true,
          lpZapProgramId: LP_ZAP_PROGRAM_ID,
        },
      },
    }
  } catch {
    return errResp(503, 'FIREHOSE_UNAVAILABLE', 'Pool firehose snapshot is temporarily unavailable')
  }
}

export const poolsHotEndpoint: X402EndpointSpec = {
  id: 'pools-hot',
  path: '/api/x402/pools/hot',
  method: 'POST',
  priceUsdcMicro: 200,
  summary: 'Scan hot 37-DEX Solana LP pools by velocity and inflow',
  description: 'Real-time 37-DEX Solana LP firehose alpha snapshot ranked by velocity (events/hr), quote inflow/hr, unique LP breadth, and young-pool flags with strict venue, minInflow, and flag filters.',
  tags: ['solana', 'defi', 'liquidity', 'pools', 'firehose', 'alpha'],
  inputExample: {
    windowHours: 6,
    sort: 'alpha',
    venues: ['meteora-dlmm', 'raydium-clmm', 'pumpswap'],
    minInflow: 5,
    youngOnly: true,
    excludeFlags: ['honeypot_fee', 'ladder'],
    limit: 10,
  },
  outputExample: {
    ok: true,
    endpoint: '/api/x402/pools/hot',
    chain: 'solana',
    generatedAtMs: 1797141600000,
    windowHours: 6,
    youngMaxAgeHours: 6,
    sort: 'alpha',
    firehose: {
      venuesIndexed: 37,
      activeVenuesInWindow: 3,
      totalEventsInWindow: 48,
      totalInflowQuoteBySymbol: { SOL: 142.5 },
      youngPoolsCount: 6,
      lanesConnected: 2,
    },
    totalMatched: 1,
    returned: 1,
    pools: [
      {
        pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
        venue: 'meteora-dlmm',
        venueProgramId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
        token: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
        tokenSymbol: 'BONK',
        quote: 'So11111111111111111111111111111111111111112',
        quoteSymbol: 'SOL',
        feeBps: 25,
        funded: true,
        ageHours: 0.75,
        isYoungPool: true,
        youngFlags: ['fresh_1h', 'young_pool', 'high_velocity', 'inflow_surge'],
        flags: ['pounce', 'first_pool'],
        riskFlags: [],
        velocity: { eventsInWindow: 12, addsInWindow: 10, removesInWindow: 2, eventsPerHr: 16, uniqueWallets: 7 },
        inflow: { quoteSymbol: 'SOL', inflowQuote: 45.2, outflowQuote: 3.1, netInflowQuote: 42.1, inflowPerHr: 60.27, netInflowPerHr: 56.13 },
        alphaScore: 87.4,
      },
    ],
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      windowHours: { type: 'number', minimum: MIN_HOURS, maximum: MAX_HOURS, default: DEFAULT_WINDOW_HOURS, description: 'Lookback window in hours (0.1..72).' },
      youngMaxAgeHours: { type: 'number', minimum: MIN_HOURS, maximum: MAX_HOURS, default: DEFAULT_YOUNG_MAX_AGE_HOURS, description: 'Age cutoff in hours for young-pool classification.' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT, description: 'Maximum pools returned (1..100).' },
      sort: { type: 'string', enum: ['alpha', 'velocity', 'inflow', 'young', 'newest'], default: 'alpha', description: 'Ranking mode.' },
      venue: { type: 'string', enum: [...SUPPORTED_SOLANA_VENUES], description: 'Single Solana DEX venue slug filter.' },
      venues: { type: 'array', maxItems: MAX_ARRAY_ITEMS, items: { type: 'string', enum: [...SUPPORTED_SOLANA_VENUES] }, description: 'Up to 8 Solana DEX venue slugs.' },
      minInflow: { type: 'number', minimum: 0, default: 0, description: 'Minimum total quote inflow in window.' },
      minInflowPerHr: { type: 'number', minimum: 0, default: 0, description: 'Minimum quote inflow per hour.' },
      minVelocity: { type: 'number', minimum: 0, default: 0, description: 'Minimum LP events per hour.' },
      youngOnly: { type: 'boolean', default: false, description: 'Restrict results to young pools.' },
      fundedOnly: { type: 'boolean', default: false, description: 'Restrict results to funded pools.' },
      token: { type: 'string', description: 'Filter by Solana token mint pubkey.' },
      quote: { type: 'string', description: 'Filter by quote symbol (SOL, USDC, USDT, USD1, PYUSD) or Solana mint pubkey.' },
      creator: { type: 'string', description: 'Filter by pool creator wallet pubkey.' },
      pools: { type: 'array', maxItems: MAX_ARRAY_ITEMS, items: { type: 'string' }, description: 'Inspect up to 8 specific Solana pool pubkeys.' },
      includeFlags: { type: 'array', maxItems: MAX_ARRAY_ITEMS, items: { type: 'string', enum: [...ALLOWED_FLAGS] }, description: 'Require at least one listed flag.' },
      excludeFlags: { type: 'array', maxItems: MAX_ARRAY_ITEMS, items: { type: 'string', enum: [...ALLOWED_FLAGS] }, description: 'Exclude pools carrying any listed flag.' },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'endpoint', 'chain', 'generatedAtMs', 'windowHours', 'sort', 'firehose', 'totalMatched', 'returned', 'pools', 'disclosure'],
    properties: {
      ok: { type: 'boolean' },
      endpoint: { type: 'string', const: '/api/x402/pools/hot' },
      chain: { type: 'string', const: 'solana' },
      generatedAtMs: { type: 'integer' },
      windowHours: { type: 'number' },
      youngMaxAgeHours: { type: 'number' },
      sort: { type: 'string', enum: ['alpha', 'velocity', 'inflow', 'young', 'newest'] },
      firehose: {
        type: 'object',
        required: ['venuesIndexed', 'activeVenuesInWindow', 'totalEventsInWindow', 'totalInflowQuoteBySymbol', 'youngPoolsCount', 'lanesConnected'],
        properties: {
          venuesIndexed: { type: 'integer' },
          activeVenuesInWindow: { type: 'integer' },
          totalEventsInWindow: { type: 'integer' },
          totalInflowQuoteBySymbol: { type: 'object', additionalProperties: { type: 'number' } },
          youngPoolsCount: { type: 'integer' },
          lanesConnected: { type: 'integer' },
        },
      },
      totalMatched: { type: 'integer' },
      returned: { type: 'integer' },
      pools: {
        type: 'array',
        items: {
          type: 'object',
          required: ['pool', 'venue', 'funded', 'isYoungPool', 'youngFlags', 'flags', 'riskFlags', 'velocity', 'inflow', 'alphaScore', 'zapHint'],
          properties: {
            pool: { type: 'string' },
            venue: { type: 'string' },
            venueProgramId: { type: ['string', 'null'] },
            token: { type: ['string', 'null'] },
            tokenSymbol: { type: ['string', 'null'] },
            quote: { type: ['string', 'null'] },
            quoteSymbol: { type: ['string', 'null'] },
            feeBps: { type: ['integer', 'null'] },
            funded: { type: 'boolean' },
            ageHours: { type: ['number', 'null'] },
            isYoungPool: { type: 'boolean' },
            youngFlags: { type: 'array', items: { type: 'string' } },
            flags: { type: 'array', items: { type: 'string' } },
            riskFlags: { type: 'array', items: { type: 'string' } },
            velocity: { type: 'object' },
            inflow: { type: 'object' },
            tokenContext: { type: 'object' },
            alphaScore: { type: 'number' },
            zapHint: { type: 'object' },
          },
        },
      },
      disclosure: { type: 'object' },
    },
  },
  handler: handlePoolsHot,
}

export const endpoint = poolsHotEndpoint
export default poolsHotEndpoint
