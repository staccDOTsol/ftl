// Specialized x402 v2 micro-API: POST /api/x402/lp-zap/in ($0.0005 / 500 micro-USDC).
// Builds a single-transaction atomic Solana LP Zap-In (SOL -> token swap + pool deposit)
// composed via mainnet lp-zap v4 (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp fee),
// with live mainnet simulateTransaction quote and full CU / slippage / fee disclosure.
// Non-custodial: returns an unsigned transaction; never signs or holds private keys.

import { PublicKey, SystemProgram } from '@solana/web3.js'
import { config, redact } from '../../config.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { validPublicKey } from '../../solana/router.ts'
import {
  afterComposerFee,
  buildComposedTransaction,
  ComposeError,
  composerFee,
  composeZap,
  FEE_BPS,
  FEE_RECIPIENT,
  LIMITS,
  LP_ZAP_DECLARED_PROGRAM_ID,
  type ComposeCheckInput,
} from '../../solana/compose.ts'
import {
  addParameters,
  classifyPool,
  describeChoice,
  eligiblePools,
  instructionsOf,
  MIN_DEPOSIT_LAMPORTS,
  rankCandidates,
  RequestError,
  routingVenue,
  SOL_MINT,
  SPLIT_BUFFER_BPS,
  splitDeposit,
  uiText,
  venueLabel,
  type RawInstruction,
  type ZapCandidate,
  type ZapCatalog,
  type ZapPreference,
  type ZapRouter,
} from '../../solana/zap.ts'
import { assembleComposedZap, mintTokenProgram } from '../../solana/zap-compose.ts'
import {
  fetchPoolStats,
  isPoolStatsVenue,
  POOL_STATS_VENUES,
  type PoolStats,
  type PoolStatsVenue,
} from '../../solana/pool-stats.ts'

export interface X402HandlerContext {
  rpcUrl?: string
  quoteRpcUrl?: string
  composerProgramId?: string
  fetch?: typeof fetch
  now?: () => number
  router?: ZapRouter
  catalog?: ZapCatalog
  poolStats?: (venue: PoolStatsVenue, pool: string) => Promise<PoolStats>
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  payer?: string
  payment?: unknown
  headers?: Record<string, string | string[] | undefined>
  services?: Record<string, unknown>
  [key: string]: unknown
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

export const LP_ZAP_IN_PATH = '/api/x402/lp-zap/in'
export const LP_ZAP_IN_PRICE_USDC_MICRO = 500
const U64_MAX = (1n << 64n) - 1n
const I64_MIN = -(1n << 63n)
const I64_MAX = (1n << 63n) - 1n
const SYSTEM_PROGRAM_ID = SystemProgram.programId.toBase58()
const DEFAULT_SLIPPAGE_BPS = 100
const MAX_SLIPPAGE_BPS = 1000
const DEFAULT_COMPUTE_UNIT_LIMIT = 1_400_000
const MIN_COMPUTE_UNIT_LIMIT = 50_000
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000
const MAX_CANDIDATE_QUOTES = 3
const MAX_ALTERNATIVES = 4
const MAX_RPC_RESPONSE_BYTES = 4_000_000
const MAX_SIM_LOGS = 64
const MAX_SIM_LOG_LINE = 300
const BASE_TX_FEE_LAMPORTS = 5_000
const BLOCKHASH_TTL_MS = 60_000

const PREFERENCES = new Set<ZapPreference>(['auto', 'constant', 'splash', 'concentrated'])

export interface ValidatedLpZapInRequest {
  owner: string
  mint: string
  amount: string
  lamports: bigint
  slippageBps: number
  preference: ZapPreference
  pool?: string
  venue?: PoolStatsVenue
  transactionVersion: '0' | '1'
  computeUnitLimit: number
  simulate: boolean
  allowSequentialFallback: boolean
  checks: ComposeCheckInput[]
}

export interface SimulationQuote {
  attempted: boolean
  ok: boolean | null
  err: unknown
  unitsConsumed: number | null
  recommendedComputeUnitLimit: number | null
  feeLamports: number
  logs: string[]
  note?: string
}

class EndpointError extends Error {
  status: number
  code: string
  details?: Record<string, unknown>
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isNonNegIntString = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v)
const isSignedIntString = (v: unknown): v is string => typeof v === 'string' && /^-?(0|[1-9][0-9]{0,19})$/.test(v)

export function sanitizeMessage(raw: string, maxLen = 300): string {
  const firstLine = raw.split(/\r?\n\s+at\s+/)[0] ?? raw
  return redact(firstLine)
    .replace(/(?:https?|wss?|file):\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[redacted-ip]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/(?:api[-_]?key|token|secret)=[^\s&"']+/gi, '[redacted-param]')
    .replace(/(?:\/Users\/|\/home\/|\/var\/|\/etc\/)[^\s:)"']+/g, '[redacted-path]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function forbiddenProgramSet(composerProgramId?: string): Set<string> {
  const set = new Set<string>([LP_ZAP_DECLARED_PROGRAM_ID])
  if (composerProgramId && validPublicKey(composerProgramId)) set.add(composerProgramId)
  return set
}

function containsSelfComposeRef(value: unknown, forbidden: Set<string>, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false
  if (typeof value === 'string') return forbidden.has(value)
  if (Array.isArray(value)) {
    const cap = Math.min(value.length, 64)
    for (let i = 0; i < cap; i++) {
      if (containsSelfComposeRef(value[i], forbidden, depth + 1)) return true
    }
    return false
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'data') continue
      if (containsSelfComposeRef(v, forbidden, depth + 1)) return true
    }
  }
  return false
}

function instructionsContainForbidden(instructions: RawInstruction[], forbidden: Set<string>): boolean {
  for (const ix of instructions) {
    if (forbidden.has(ix.programId)) return true
    for (const key of ix.keys) {
      if (forbidden.has(key.pubkey)) return true
    }
  }
  return false
}

function assertBoundedStepArrays(body: Record<string, unknown>, forbidden: Set<string>): void {
  const stepFields = ['steps', 'instructions', 'extraSteps', 'extraInstructions'] as const
  for (const field of stepFields) {
    if (body[field] === undefined) continue
    const val = body[field]
    if (!Array.isArray(val)) {
      throw new EndpointError(400, 'INVALID_STEPS', `${field} must be an array`)
    }
    if (val.length > LIMITS.steps) {
      throw new EndpointError(400, 'TOO_MANY_STEPS', `${field} exceeds maximum of ${LIMITS.steps} composed steps`)
    }
    if (containsSelfComposeRef(val, forbidden)) {
      throw new EndpointError(400, 'SELF_COMPOSE_DISALLOWED', `Self-composition of lp-zap program ${LP_ZAP_DECLARED_PROGRAM_ID} is disallowed`)
    }
    if (val.length > 0) {
      throw new EndpointError(
        400,
        'UNSUPPORTED_CUSTOM_STEPS',
        `Custom ${field} are not accepted by /api/x402/lp-zap/in; use /api/x402/composer/batch for raw multi-instruction composition`,
      )
    }
  }
}

export function validateLpZapInRequest(body: unknown, composerProgramId?: string): ValidatedLpZapInRequest {
  if (!isRecord(body)) {
    throw new EndpointError(400, 'INVALID_BODY', 'Request body must be a JSON object')
  }

  const forbidden = forbiddenProgramSet(composerProgramId)

  // Reject any attempt to self-compose lp-zap across program/address/step fields before anything else.
  for (const field of ['programId', 'composerProgramId', 'targetProgram', 'owner', 'mint', 'pool'] as const) {
    if (typeof body[field] === 'string' && forbidden.has(body[field] as string)) {
      throw new EndpointError(400, 'SELF_COMPOSE_DISALLOWED', `Self-composition of lp-zap program ${LP_ZAP_DECLARED_PROGRAM_ID} is disallowed`)
    }
  }
  assertBoundedStepArrays(body, forbidden)

  // Validate required pubkeys.
  if (!validPublicKey(body.owner) || body.owner === SYSTEM_PROGRAM_ID) {
    throw new EndpointError(400, 'INVALID_PUBKEY', 'owner must be a valid Solana wallet public key')
  }
  const owner = body.owner

  if (!validPublicKey(body.mint) || body.mint === SYSTEM_PROGRAM_ID) {
    throw new EndpointError(400, 'INVALID_PUBKEY', 'mint must be a valid Solana token mint public key')
  }
  const mint = body.mint
  if (mint === SOL_MINT) {
    throw new EndpointError(400, 'INVALID_MINT', 'mint must be a token other than native SOL')
  }

  // Validate amount in lamports.
  if (typeof body.amount !== 'string' || !/^[1-9][0-9]{0,19}$/.test(body.amount)) {
    throw new EndpointError(400, 'INVALID_AMOUNT', 'amount must be a positive integer string in lamports')
  }
  const lamports = BigInt(body.amount)
  if (lamports < MIN_DEPOSIT_LAMPORTS || lamports > U64_MAX) {
    throw new EndpointError(
      400,
      'INVALID_AMOUNT',
      `amount must be between ${MIN_DEPOSIT_LAMPORTS.toString()} lamports (${uiText(MIN_DEPOSIT_LAMPORTS, 9)} SOL) and u64 max`,
    )
  }

  // Validate optional slippageBps.
  const slippageBps = body.slippageBps === undefined ? DEFAULT_SLIPPAGE_BPS : body.slippageBps
  if (typeof slippageBps !== 'number' || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    throw new EndpointError(400, 'INVALID_SLIPPAGE', `slippageBps must be an integer between 0 and ${MAX_SLIPPAGE_BPS}`)
  }

  // Validate optional preference.
  const preference = body.preference === undefined ? 'auto' : body.preference
  if (typeof preference !== 'string' || !PREFERENCES.has(preference as ZapPreference)) {
    throw new EndpointError(400, 'INVALID_PREFERENCE', 'preference must be auto, constant, splash, or concentrated')
  }

  // Validate optional pool.
  let pool: string | undefined
  if (body.pool !== undefined) {
    if (!validPublicKey(body.pool) || body.pool === SYSTEM_PROGRAM_ID) {
      throw new EndpointError(400, 'INVALID_PUBKEY', 'pool must be a valid Solana pool public key')
    }
    pool = body.pool
  }

  // Validate optional venue.
  let venue: PoolStatsVenue | undefined
  if (body.venue !== undefined) {
    if (typeof body.venue !== 'string' || body.venue.length > 40) {
      throw new EndpointError(400, 'INVALID_VENUE', `venue must be one of: ${POOL_STATS_VENUES.join(', ')}`)
    }
    const normalized = routingVenue(body.venue.trim().toLowerCase())
    if (!isPoolStatsVenue(normalized)) {
      throw new EndpointError(400, 'INVALID_VENUE', `Unsupported venue; supported venues: ${POOL_STATS_VENUES.join(', ')}`)
    }
    venue = normalized
  }

  // Validate optional transactionVersion.
  const rawVersion = body.transactionVersion === undefined ? '0' : String(body.transactionVersion)
  if (rawVersion !== '0' && rawVersion !== '1') {
    throw new EndpointError(400, 'INVALID_TX_VERSION', 'transactionVersion must be "0" or "1"')
  }
  const transactionVersion = rawVersion as '0' | '1'

  // Validate optional computeUnitLimit.
  const computeUnitLimit = body.computeUnitLimit === undefined ? DEFAULT_COMPUTE_UNIT_LIMIT : body.computeUnitLimit
  if (
    typeof computeUnitLimit !== 'number' ||
    !Number.isInteger(computeUnitLimit) ||
    computeUnitLimit < MIN_COMPUTE_UNIT_LIMIT ||
    computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT
  ) {
    throw new EndpointError(
      400,
      'INVALID_COMPUTE_UNITS',
      `computeUnitLimit must be an integer between ${MIN_COMPUTE_UNIT_LIMIT} and ${MAX_COMPUTE_UNIT_LIMIT}`,
    )
  }

  // Validate optional boolean flags.
  const simulate = body.simulate === undefined ? true : body.simulate
  if (typeof simulate !== 'boolean') {
    throw new EndpointError(400, 'INVALID_SIMULATE', 'simulate must be a boolean')
  }
  const allowSequentialFallback = body.allowSequentialFallback === undefined ? false : body.allowSequentialFallback
  if (typeof allowSequentialFallback !== 'boolean') {
    throw new EndpointError(400, 'INVALID_FALLBACK_FLAG', 'allowSequentialFallback must be a boolean')
  }

  // Validate optional post-execution balance checks (bounded <= 16, valid pubkeys, no self-compose).
  const checks: ComposeCheckInput[] = []
  if (body.checks !== undefined) {
    if (!Array.isArray(body.checks)) {
      throw new EndpointError(400, 'INVALID_CHECKS', 'checks must be an array')
    }
    if (body.checks.length > LIMITS.checks) {
      throw new EndpointError(400, 'TOO_MANY_CHECKS', `checks exceeds maximum of ${LIMITS.checks}`)
    }
    for (const item of body.checks) {
      if (!isRecord(item)) throw new EndpointError(400, 'INVALID_CHECKS', 'Each check must be an object')
      if (typeof item.watch === 'string' && forbidden.has(item.watch)) {
        throw new EndpointError(400, 'SELF_COMPOSE_DISALLOWED', `Self-composition of lp-zap program ${LP_ZAP_DECLARED_PROGRAM_ID} is disallowed`)
      }
      if (!validPublicKey(item.watch)) {
        throw new EndpointError(400, 'INVALID_PUBKEY', 'check.watch must be a valid Solana account public key')
      }
      if (item.kind !== 'min' && item.kind !== 'max') {
        throw new EndpointError(400, 'INVALID_CHECKS', 'check.kind must be "min" or "max"')
      }
      if (!isSignedIntString(item.bound)) {
        throw new EndpointError(400, 'INVALID_CHECKS', 'check.bound must be a signed i64 integer string')
      }
      const bound = BigInt(item.bound)
      if (bound < I64_MIN || bound > I64_MAX) {
        throw new EndpointError(400, 'INVALID_CHECKS', 'check.bound lies outside signed i64 range')
      }
      checks.push({ watch: new PublicKey(item.watch), kind: item.kind, bound })
    }
  }

  return {
    owner,
    mint,
    amount: body.amount,
    lamports,
    slippageBps,
    preference: preference as ZapPreference,
    pool,
    venue,
    transactionVersion,
    computeUnitLimit,
    simulate,
    allowSequentialFallback,
    checks,
  }
}

async function rpcCall(fetcher: typeof fetch, rpcUrl: string | undefined, method: string, params: unknown[]): Promise<any> {
  if (!rpcUrl) {
    throw new EndpointError(503, 'RPC_UNAVAILABLE', 'Solana RPC is not configured')
  }
  let response: Response
  try {
    response = await fetcher(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    throw new EndpointError(503, 'RPC_UNAVAILABLE', 'Solana RPC is temporarily unavailable; retry shortly')
  }
  if (!response.ok) {
    throw new EndpointError(response.status === 429 ? 429 : 503, 'RPC_HTTP_ERROR', 'Solana RPC request failed; retry shortly')
  }
  const reader = response.body?.getReader()
  if (!reader) {
    throw new EndpointError(502, 'RPC_EMPTY_RESPONSE', 'Solana RPC returned an empty response')
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > MAX_RPC_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error('oversized')
      }
      chunks.push(value)
    }
  } catch {
    throw new EndpointError(502, 'RPC_INVALID_RESPONSE', 'Solana RPC returned an invalid response')
  }
  let parsed: any
  try {
    parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
  } catch {
    throw new EndpointError(502, 'RPC_INVALID_JSON', 'Solana RPC returned invalid JSON')
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== '2.0' || parsed.error || !('result' in parsed)) {
    throw new EndpointError(502, 'RPC_ERROR', 'Solana RPC request failed; retry shortly')
  }
  return parsed.result
}

async function simulateTransaction(
  rpc: (method: string, params: unknown[]) => Promise<any>,
  txBase64: string,
  version: '0' | '1',
  enabled: boolean,
): Promise<SimulationQuote> {
  if (!enabled) {
    return {
      attempted: false,
      ok: null,
      err: null,
      unitsConsumed: null,
      recommendedComputeUnitLimit: null,
      feeLamports: BASE_TX_FEE_LAMPORTS,
      logs: [],
      note: 'Simulation skipped by request (simulate: false)',
    }
  }
  if (version !== '0') {
    return {
      attempted: false,
      ok: null,
      err: null,
      unitsConsumed: null,
      recommendedComputeUnitLimit: null,
      feeLamports: BASE_TX_FEE_LAMPORTS,
      logs: [],
      note: 'Live simulateTransaction requires transactionVersion "0"',
    }
  }
  try {
    const res = await rpc('simulateTransaction', [
      txBase64,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'confirmed',
      },
    ])
    const value = isRecord(res) && isRecord(res.value) ? res.value : {}
    const unitsConsumed = typeof value.unitsConsumed === 'number' && Number.isFinite(value.unitsConsumed)
      ? Math.max(0, Math.floor(value.unitsConsumed))
      : null
    const recommendedComputeUnitLimit = unitsConsumed !== null
      ? Math.min(MAX_COMPUTE_UNIT_LIMIT, Math.max(MIN_COMPUTE_UNIT_LIMIT, Math.ceil(unitsConsumed * 1.25)))
      : null
    const logs = Array.isArray(value.logs)
      ? value.logs.slice(0, MAX_SIM_LOGS).map(line => sanitizeMessage(String(line), MAX_SIM_LOG_LINE))
      : []
    const err = value.err === undefined ? null : value.err
    return {
      attempted: true,
      ok: err === null,
      err,
      unitsConsumed,
      recommendedComputeUnitLimit,
      feeLamports: BASE_TX_FEE_LAMPORTS,
      logs,
    }
  } catch {
    return {
      attempted: true,
      ok: null,
      err: 'Simulation RPC unavailable',
      unitsConsumed: null,
      recommendedComputeUnitLimit: null,
      feeLamports: BASE_TX_FEE_LAMPORTS,
      logs: [],
      note: 'Transaction built successfully; live simulation could not complete',
    }
  }
}

let lazyCatalogPromise: Promise<ZapCatalog | null> | null = null
async function loadFallbackCatalog(): Promise<ZapCatalog | null> {
  if (!lazyCatalogPromise) {
    lazyCatalogPromise = (async () => {
      try {
        const [{ db }, { getToken, rowToPool }] = await Promise.all([
          import('../../db.ts'),
          import('../../hub.ts'),
        ])
        return {
          token: (mint: string) => getToken('solana', mint),
          pools: (mint: string, limit: number) =>
            (db.prepare('SELECT * FROM pools WHERE chain = ? AND token = ? ORDER BY funded DESC, created_ts DESC LIMIT ?')
              .all('solana', mint, limit) as any[]).map(rowToPool),
        }
      } catch {
        return null
      }
    })()
  }
  return lazyCatalogPromise
}

let lazyRouterPromise: Promise<ZapRouter | null> | null = null
async function loadFallbackRouter(rpcUrl: string | undefined, composerProgramId: string, fetcher: typeof fetch): Promise<ZapRouter | null> {
  if (!config.solanaRouterUrl && !config.solanaSelfRouter) return null
  if (!lazyRouterPromise) {
    lazyRouterPromise = (async () => {
      try {
        const { createSolanaRouterHandler } = await import('../../solana/router.ts')
        return createSolanaRouterHandler({
          routerUrl: config.solanaRouterUrl,
          rpcUrl: config.solanaRpc ?? rpcUrl,
          quoteRpcUrl: rpcUrl,
          selfRouter: config.solanaSelfRouter,
          composerProgramId,
          fetch: fetcher,
          quoteFetch: fetcher,
        })
      } catch {
        return null
      }
    })()
  }
  return lazyRouterPromise
}

function formatError(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof EndpointError) {
    return {
      status: err.status,
      body: {
        error: sanitizeMessage(err.message),
        code: err.code,
        ...(err.details ? err.details : {}),
      },
    }
  }
  if (err instanceof ComposeError) {
    const isSelfCompose = /cannot compose itself/i.test(err.message)
    return {
      status: 400,
      body: {
        error: sanitizeMessage(err.message),
        code: isSelfCompose ? 'SELF_COMPOSE_DISALLOWED' : 'COMPOSE_ERROR',
      },
    }
  }
  if (err instanceof RequestError) {
    return {
      status: err.status,
      body: {
        error: sanitizeMessage(err.message),
        code: 'ZAP_REQUEST_ERROR',
      },
    }
  }
  if (isRecord(err) && typeof err.status === 'number' && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 && typeof err.message === 'string') {
    return {
      status: err.status,
      body: {
        error: sanitizeMessage(err.message),
        code: 'UPSTREAM_ERROR',
      },
    }
  }
  return {
    status: 503,
    body: {
      error: 'Atomic LP zap-in builder is temporarily unavailable; retry shortly',
      code: 'SERVICE_UNAVAILABLE',
    },
  }
}

export async function handleLpZapIn(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const svc = isRecord(ctx.services) ? ctx.services : {}
    const rawComposerId = ctx.composerProgramId ?? svc.composerProgramId
    const composerProgramId = typeof rawComposerId === 'string' && validPublicKey(rawComposerId)
      ? rawComposerId
      : (config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID)
    const req = validateLpZapInRequest(body, composerProgramId)
    const forbidden = forbiddenProgramSet(composerProgramId)

    const fetcher = (ctx.fetch ?? svc.fetch ?? solanaRpcFetch) as typeof fetch
    const now = (ctx.now ?? svc.now ?? Date.now) as () => number
    const rawRpcUrl = ctx.rpcUrl ?? ctx.quoteRpcUrl ?? svc.rpcUrl ?? svc.quoteRpcUrl ?? config.solanaQuoteRpc ?? config.solanaRpc
    const rpcUrl = typeof rawRpcUrl === 'string' ? rawRpcUrl : undefined
    const rpc = (method: string, params: unknown[]) => rpcCall(fetcher, rpcUrl, method, params)
    const customPoolStats = (ctx.poolStats ?? svc.poolStats) as ((venue: PoolStatsVenue, pool: string) => Promise<PoolStats>) | undefined
    const poolStats = customPoolStats ?? ((venue: PoolStatsVenue, pool: string) => fetchPoolStats(venue, pool, fetcher as any, { now }))

    const injectedRouter = (ctx.router ?? svc.router ?? svc.solanaRouter) as ZapRouter | undefined
    const router = injectedRouter ?? await loadFallbackRouter(rpcUrl, composerProgramId, fetcher)
    if (!router) {
      throw new EndpointError(503, 'ROUTER_UNAVAILABLE', 'Solana liquidity router is not configured')
    }
    const injectedCatalog = (ctx.catalog ?? svc.catalog ?? svc.zapCatalog) as ZapCatalog | undefined
    const catalog = injectedCatalog ?? await loadFallbackCatalog()

    // 1. Discover and rank eligible SOL-paired pools using zap.ts rules.
    const rawPools = catalog ? catalog.pools(req.mint, 100) : []
    let eligible = eligiblePools(rawPools)
    if (req.venue) {
      eligible = eligible.filter(p => p.venue === req.venue)
    }
    if (req.pool && !eligible.some(p => p.pool === req.pool)) {
      if (req.venue) {
        eligible = [{ venue: req.venue, pool: req.pool, feeBps: null }, ...eligible]
      } else {
        throw new EndpointError(409, 'POOL_NOT_ELIGIBLE', 'Requested pool is not an eligible funded SOL pool for this token')
      }
    }
    if (!eligible.length) {
      throw new EndpointError(409, 'NO_ELIGIBLE_POOL', 'No eligible SOL liquidity pool found for this token', {
        suggest: { venue: 'meteora-damm-v2', operation: 'initialize' },
      })
    }

    const statsSettled = await Promise.allSettled(eligible.map(e => poolStats(e.venue, e.pool)))
    const candidates: ZapCandidate[] = eligible.map((e, i) => {
      const s = statsSettled[i].status === 'fulfilled' ? statsSettled[i].value : null
      return { ...e, stats: s, kind: classifyPool(e.venue, s) }
    })
    let ranked = rankCandidates(candidates, req.preference)
    if (req.pool) {
      const picked = ranked.find(c => c.pool === req.pool)
      if (!picked) {
        throw new EndpointError(409, 'POOL_NOT_ELIGIBLE', 'Requested pool is not an eligible funded SOL pool for this token')
      }
      ranked = [picked, ...ranked.filter(c => c !== picked)]
    }

    // 2. Split SOL deposit (0.5% buffer, half swapped to token, half kept as SOL).
    const split = splitDeposit(req.lamports)

    // 3. Quote and build the SOL -> token swap step.
    const swapQuote = await router.quote(new URLSearchParams({
      inputMint: SOL_MINT,
      outputMint: req.mint,
      amount: split.swap.toString(),
      slippageBps: String(req.slippageBps),
      swapMode: 'ExactIn',
      transactionVersion: req.transactionVersion,
    }))
    if (!isRecord(swapQuote) || !isNonNegIntString(swapQuote.outAmount) || !isNonNegIntString(swapQuote.otherAmountThreshold)) {
      throw new EndpointError(502, 'INVALID_SWAP_QUOTE', 'Swap router returned an incomplete quote')
    }

    const builtSwap = await router.buildSwap({
      quoteResponse: swapQuote,
      userPublicKey: req.owner,
      wrapAndUnwrapSol: true,
      transactionVersion: req.transactionVersion,
    })
    if (!isRecord(builtSwap) || typeof builtSwap.swapTransaction !== 'string' || !isRecord(builtSwap.quoteResponse)) {
      throw new EndpointError(502, 'INVALID_SWAP_BUILD', 'Swap router returned an invalid swap transaction')
    }
    if (builtSwap.composed === true) {
      throw new EndpointError(400, 'SELF_COMPOSE_DISALLOWED', 'Swap router produced a pre-composed lp-zap transaction that cannot nest inside lp-zap')
    }

    const swapInstructions = instructionsOf(builtSwap.swapTransaction)
    if (!swapInstructions || swapInstructions.length === 0) {
      throw new EndpointError(422, 'SWAP_DECODE_FAILED', 'Swap transaction could not be decompiled for atomic composition')
    }
    if (instructionsContainForbidden(swapInstructions, forbidden)) {
      throw new EndpointError(400, 'SELF_COMPOSE_DISALLOWED', `Self-composition of lp-zap program ${LP_ZAP_DECLARED_PROGRAM_ID} is disallowed`)
    }

    const swapInRaw = isNonNegIntString(builtSwap.quoteResponse.inAmount)
      ? BigInt(builtSwap.quoteResponse.inAmount)
      : split.swap
    const swapExpectedOutRaw = isNonNegIntString(builtSwap.quoteResponse.outAmount)
      ? BigInt(builtSwap.quoteResponse.outAmount)
      : BigInt(swapQuote.outAmount)
    const swapMinOutRaw = isNonNegIntString(builtSwap.quoteResponse.otherAmountThreshold)
      ? BigInt(builtSwap.quoteResponse.otherAmountThreshold)
      : BigInt(swapQuote.otherAmountThreshold)

    // 4. Resolve token program for fee ATA and watch account.
    const tokenProgram = await mintTokenProgram(rpc, req.mint)
    if (!tokenProgram) {
      throw new EndpointError(422, 'UNSUPPORTED_TOKEN_PROGRAM', 'Mint is not owned by SPL Token or Token-2022')
    }

    // 5. Try top ranked pool candidates until one builds and proves for atomic 1-tx composition.
    let chosen: ZapCandidate | null = null
    let chosenAddQuote: any = null
    let chosenBuiltAdd: any = null
    let chosenAssembly: ReturnType<typeof assembleComposedZap> = null
    let firstSequentialCandidate: { candidate: ZapCandidate; addQuote: any; builtAdd: any } | null = null
    let lastCandidateError: unknown = null

    for (const candidate of ranked.slice(0, MAX_CANDIDATE_QUOTES)) {
      try {
        const params = addParameters(candidate.venue)
        const addQuote = await router.liquidityQuote({
          venue: candidate.venue,
          operation: 'add',
          owner: req.owner,
          pool: candidate.pool,
          mintA: req.mint,
          mintB: SOL_MINT,
          amountA: swapExpectedOutRaw.toString(),
          amountB: split.keep.toString(),
          slippageBps: req.slippageBps,
          parameters: params,
          transactionVersion: req.transactionVersion,
        })
        const builtAdd = await router.liquidityBuild({
          quoteId: addQuote.quoteId,
          owner: req.owner,
          transactionVersion: req.transactionVersion,
        })
        if (!isRecord(builtAdd) || !Array.isArray(builtAdd.transactions) || builtAdd.transactions.length === 0) {
          continue
        }
        if (!firstSequentialCandidate) {
          firstSequentialCandidate = { candidate, addQuote, builtAdd }
        }
        const addInstructionSets = builtAdd.transactions.map((tx: any) =>
          typeof tx?.transaction === 'string' ? instructionsOf(tx.transaction) : null,
        )
        if (addInstructionSets.some((ixs: RawInstruction[] | null) => !ixs || ixs.length === 0)) {
          continue
        }
        const flatAddInstructions = (addInstructionSets as RawInstruction[][]).flat()
        if (instructionsContainForbidden(flatAddInstructions, forbidden)) {
          throw new EndpointError(400, 'SELF_COMPOSE_DISALLOWED', `Self-composition of lp-zap program ${LP_ZAP_DECLARED_PROGRAM_ID} is disallowed`)
        }
        const assembly = assembleComposedZap({
          direction: 'in',
          owner: req.owner,
          tokenMint: req.mint,
          tokenProgram,
          swap: {
            instructions: swapInstructions,
            amountIn: swapInRaw,
            minOut: swapMinOutRaw,
          },
          add: {
            instructions: flatAddInstructions,
            quote: builtAdd.quote ?? addQuote,
          },
        })
        if (assembly) {
          chosen = candidate
          chosenAddQuote = addQuote
          chosenBuiltAdd = builtAdd
          chosenAssembly = assembly
          break
        }
      } catch (err) {
        if (err instanceof EndpointError && err.code === 'SELF_COMPOSE_DISALLOWED') throw err
        lastCandidateError = err
      }
    }

    const tokenMeta = catalog?.token(req.mint) ?? null
    const composerFeeRaw = composerFee(swapExpectedOutRaw)
    const netTokenRaw = afterComposerFee(swapExpectedOutRaw)

    // Handle case where no candidate could be atomically composed.
    if (!chosen || !chosenAssembly || !chosenBuiltAdd) {
      if (req.allowSequentialFallback && firstSequentialCandidate) {
        const { candidate, addQuote, builtAdd } = firstSequentialCandidate
        const builtAtMs = now()
        const simulation = await simulateTransaction(rpc, builtSwap.swapTransaction, req.transactionVersion, req.simulate)
        return {
          status: 200,
          body: {
            mode: 'sequential',
            atomic: false,
            direction: 'in',
            owner: req.owner,
            mint: req.mint,
            tokenSymbol: tokenMeta?.symbol ?? null,
            transactionVersion: req.transactionVersion,
            transaction: builtSwap.swapTransaction,
            transactions: [
              {
                step: 0,
                kind: 'swap',
                transaction: builtSwap.swapTransaction,
                lastValidBlockHeight: builtSwap.lastValidBlockHeight ?? null,
                transactionVersion: req.transactionVersion,
                expectedSigners: [req.owner],
              },
            ],
            builtAtMs,
            expiresAtMs: builtAtMs + BLOCKHASH_TTL_MS,
            pool: {
              venue: candidate.venue,
              venueLabel: venueLabel(candidate.venue),
              pool: candidate.pool,
              kind: candidate.kind,
              mintA: addQuote?.mintA ?? req.mint,
              mintB: addQuote?.mintB ?? SOL_MINT,
              stats: candidate.stats,
              reason: describeChoice(candidate, ranked),
            },
            alternatives: ranked.filter(c => c.pool !== candidate.pool).slice(0, MAX_ALTERNATIVES).map(c => ({
              venue: c.venue,
              pool: c.pool,
              kind: c.kind,
              stats: c.stats,
            })),
            split: {
              totalLamports: req.amount,
              totalSol: uiText(req.lamports, 9),
              swapLamports: split.swap.toString(),
              swapSol: uiText(split.swap, 9),
              keepLamports: split.keep.toString(),
              keepSol: uiText(split.keep, 9),
              bufferLamports: split.buffer.toString(),
              bufferBps: Number(SPLIT_BUFFER_BPS),
            },
            quote: {
              swap: {
                inputMint: SOL_MINT,
                outputMint: req.mint,
                inAmount: swapInRaw.toString(),
                expectedOut: swapExpectedOutRaw.toString(),
                minOut: swapMinOutRaw.toString(),
                slippageBps: req.slippageBps,
              },
              add: builtAdd.quote ?? addQuote,
            },
            simulation,
            disclosure: {
              custody: 'non-custodial',
              atomic: false,
              composerProgramId,
              composerFeeBps: 0,
              composerFeePercent: '0%',
              composerFeeRecipient: FEE_RECIPIENT.toBase58(),
              composerFeeEstimatedRaw: '0',
              composerFeeMint: req.mint,
              netTokenAfterComposerFeeRaw: swapExpectedOutRaw.toString(),
              slippageBps: req.slippageBps,
              slippagePercent: `${(req.slippageBps / 100).toFixed(2).replace(/\.?0+$/, '')}%`,
              splitBufferBps: Number(SPLIT_BUFFER_BPS),
              computeUnitLimit: req.computeUnitLimit,
              simulatedComputeUnits: simulation.unitsConsumed,
              estimatedNetworkFeeLamports: BASE_TX_FEE_LAMPORTS * 2,
              estimatedNetworkFeeSol: uiText(BigInt(BASE_TX_FEE_LAMPORTS * 2), 9),
              x402EndpointPriceUsdcMicro: LP_ZAP_IN_PRICE_USDC_MICRO,
              x402EndpointPriceUsd: '$0.0005',
              expectedSigners: [req.owner],
            },
            note: 'Atomic proof unavailable for this venue build; returning sequential step 0 swap transaction because allowSequentialFallback is true',
          },
        }
      }
      if (!firstSequentialCandidate && lastCandidateError) {
        throw lastCandidateError
      }
      throw new EndpointError(
        422,
        'COMPOSE_PROOF_UNAVAILABLE',
        'Could not prove deterministic u64 amount offsets for atomic 1-tx composition on candidate pools; pass allowSequentialFallback: true for 2-tx mode',
      )
    }

    if (chosenAssembly.steps.length > LIMITS.steps) {
      throw new EndpointError(400, 'TOO_MANY_STEPS', `Composed zap exceeds maximum of ${LIMITS.steps} steps`)
    }

    // 6. Compile single atomic lp-zap instruction and build unsigned transaction.
    const payer = new PublicKey(req.owner)
    const composerPubkey = new PublicKey(composerProgramId)
    const composed = composeZap(chosenAssembly.steps, {
      programId: composerPubkey,
      payer,
      checks: req.checks,
    })

    const latest = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
    const blockhash = latest?.value?.blockhash
    const lastValidBlockHeight = latest?.value?.lastValidBlockHeight
    if (typeof blockhash !== 'string' || !validPublicKey(blockhash) || !Number.isSafeInteger(lastValidBlockHeight) || lastValidBlockHeight < 1) {
      throw new EndpointError(502, 'INVALID_BLOCKHASH', 'Solana RPC returned an invalid recent blockhash')
    }

    const transaction = buildComposedTransaction({
      payer,
      blockhash,
      version: req.transactionVersion,
      programId: composerPubkey,
      before: composed.before,
      compose: composed.compose,
      after: composed.after,
      computeUnitLimit: req.computeUnitLimit,
    })
    const builtAtMs = now()

    // 7. Run live simulation quote for real CU / error / log disclosure.
    const simulation = await simulateTransaction(rpc, transaction, req.transactionVersion, req.simulate)

    const addQuoteObj = chosenBuiltAdd.quote ?? chosenAddQuote
    const debitOf = (mint: string) =>
      (Array.isArray(addQuoteObj?.amounts) ? addQuoteObj.amounts : []).find(
        (a: any) => isRecord(a) && a.mint === mint && a.direction === 'debit' && isNonNegIntString(a.expectedRaw),
      )
    const solDebit = debitOf(SOL_MINT)
    const tokenDebit = debitOf(req.mint)
    const positionValueLamports = split.swap + (solDebit ? BigInt(solDebit.expectedRaw) : split.keep)

    return {
      status: 200,
      body: {
        mode: 'composed',
        atomic: true,
        direction: 'in',
        owner: req.owner,
        mint: req.mint,
        tokenSymbol: tokenMeta?.symbol ?? null,
        tokenProgram,
        transactionVersion: req.transactionVersion,
        transaction,
        transactionBytes: Buffer.from(transaction, 'base64').length,
        transactions: [
          {
            step: 0,
            kind: 'composed-zap-in',
            transaction,
            lastValidBlockHeight,
            transactionVersion: req.transactionVersion,
            expectedSigners: [req.owner],
          },
        ],
        blockhash,
        lastValidBlockHeight,
        builtAtMs,
        expiresAtMs: builtAtMs + BLOCKHASH_TTL_MS,
        pool: {
          venue: chosen.venue,
          venueLabel: venueLabel(chosen.venue),
          pool: chosen.pool,
          kind: chosen.kind,
          mintA: addQuoteObj?.mintA ?? req.mint,
          mintB: addQuoteObj?.mintB ?? SOL_MINT,
          position: chosenBuiltAdd.position ?? null,
          stats: chosen.stats,
          reason: req.pool === chosen.pool
            ? `${describeChoice(chosen, ranked).replace(/\.$/, '')} (requested pool).`
            : describeChoice(chosen, ranked),
        },
        alternatives: ranked
          .filter(c => c.pool !== chosen!.pool)
          .slice(0, MAX_ALTERNATIVES)
          .map(c => ({ venue: c.venue, pool: c.pool, kind: c.kind, stats: c.stats })),
        split: {
          totalLamports: req.amount,
          totalSol: uiText(req.lamports, 9),
          swapLamports: split.swap.toString(),
          swapSol: uiText(split.swap, 9),
          keepLamports: split.keep.toString(),
          keepSol: uiText(split.keep, 9),
          bufferLamports: split.buffer.toString(),
          bufferBps: Number(SPLIT_BUFFER_BPS),
        },
        steps: [
          {
            index: 0,
            kind: 'swap',
            programId: chosenAssembly.steps[0].action.programId,
            inputMint: SOL_MINT,
            outputMint: req.mint,
            amountIn: swapInRaw.toString(),
            expectedOut: swapExpectedOutRaw.toString(),
            minOut: swapMinOutRaw.toString(),
            feeWatchedAccount: chosenAssembly.steps[0].output?.account ?? null,
          },
          {
            index: 1,
            kind: 'add',
            venue: chosen.venue,
            pool: chosen.pool,
            programId: chosenAssembly.steps[1].action.programId,
            patchCount: chosenAssembly.steps[1].amountFrom?.length ?? 0,
            patches: (chosenAssembly.steps[1].amountFrom ?? []).map(p => ({
              dataOffset: p.dataOffset,
              mode: p.mode ?? 0,
              sourceStep: p.step,
              watchAccount: p.account,
              ...(p.num !== undefined ? { num: p.num, den: p.den } : {}),
            })),
          },
        ],
        quote: {
          depositSol: uiText(req.lamports, 9),
          estimatedPositionValueSol: uiText(positionValueLamports, 9),
          tokenExpectedRaw: swapExpectedOutRaw.toString(),
          tokenMinOutRaw: swapMinOutRaw.toString(),
          tokenAfterComposerFeeRaw: netTokenRaw.toString(),
          tokenDecimals: tokenDebit?.decimals ?? tokenMeta?.decimals ?? null,
          addQuote: addQuoteObj,
        },
        simulation,
        disclosure: {
          custody: 'non-custodial',
          atomic: true,
          composerProgramId,
          composerFeeBps: Number(FEE_BPS),
          composerFeePercent: `${(Number(FEE_BPS) / 100).toFixed(2).replace(/\.?0+$/, '')}%`,
          composerFeeRecipient: FEE_RECIPIENT.toBase58(),
          composerFeeEstimatedRaw: composerFeeRaw.toString(),
          composerFeeMint: req.mint,
          netTokenAfterComposerFeeRaw: netTokenRaw.toString(),
          slippageBps: req.slippageBps,
          slippagePercent: `${(req.slippageBps / 100).toFixed(2).replace(/\.?0+$/, '')}%`,
          splitBufferBps: Number(SPLIT_BUFFER_BPS),
          computeUnitLimit: req.computeUnitLimit,
          simulatedComputeUnits: simulation.unitsConsumed,
          recommendedComputeUnitLimit: simulation.recommendedComputeUnitLimit,
          estimatedNetworkFeeLamports: simulation.feeLamports,
          estimatedNetworkFeeSol: uiText(BigInt(simulation.feeLamports), 9),
          x402EndpointPriceUsdcMicro: LP_ZAP_IN_PRICE_USDC_MICRO,
          x402EndpointPriceUsd: '$0.0005',
          expectedSigners: [req.owner],
          hoistedSetupCount: composed.before.length,
          hoistedCleanupCount: composed.after.length,
        },
      },
    }
  } catch (err) {
    return formatError(err)
  }
}

export const lpZapInEndpoint: X402EndpointSpec = {
  id: 'lp-zap-in',
  path: LP_ZAP_IN_PATH,
  method: 'POST',
  priceUsdcMicro: LP_ZAP_IN_PRICE_USDC_MICRO,
  summary: 'Build atomic 1-tx Solana LP zap-in via lp-zap v4',
  description:
    'Builds an unsigned single-transaction atomic Solana LP Zap-In (SOL swap + pool deposit) composed via mainnet lp-zap v4 (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp in-kind fee). Dynamically patches deposit amounts from the real swap token-account delta, runs live simulateTransaction quoting, and returns full CU, slippage, and fee disclosures.',
  tags: ['lp-zap', 'solana', 'liquidity', 'composer', 'defi'],
  inputExample: {
    owner: 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB',
    mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    amount: '100000000',
    slippageBps: 100,
    preference: 'auto',
    transactionVersion: '0',
    simulate: true,
  },
  outputExample: {
    mode: 'composed',
    atomic: true,
    direction: 'in',
    owner: 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB',
    mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    tokenSymbol: 'BONK',
    tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    transactionVersion: '0',
    transaction: '<base64-unsigned-v0-tx>',
    transactionBytes: 842,
    blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
    lastValidBlockHeight: 320100450,
    builtAtMs: 1797142131000,
    expiresAtMs: 1797142191000,
    pool: {
      venue: 'raydium-cpmm',
      venueLabel: 'Raydium CPMM',
      pool: '4xp7kN4nVt19caq4kM629vL8vJEqpSFVdZAh27wvYPh8',
      kind: 'constant',
      mintA: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
      mintB: 'So11111111111111111111111111111111111111112',
      reason: 'Constant-product Raydium CPMM pool, deepest liquidity for this token: $250k TVL, 0.25% fee.',
    },
    split: {
      totalLamports: '100000000',
      totalSol: '0.1',
      swapLamports: '49750000',
      swapSol: '0.04975',
      keepLamports: '49750000',
      keepSol: '0.04975',
      bufferLamports: '500000',
      bufferBps: 50,
    },
    simulation: {
      attempted: true,
      ok: true,
      err: null,
      unitsConsumed: 214500,
      recommendedComputeUnitLimit: 268125,
      feeLamports: 5000,
      logs: ['Program ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ success'],
    },
    disclosure: {
      custody: 'non-custodial',
      atomic: true,
      composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
      composerFeeBps: 1,
      composerFeePercent: '0.01%',
      composerFeeRecipient: FEE_RECIPIENT.toBase58(),
      composerFeeEstimatedRaw: '99500',
      composerFeeMint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
      netTokenAfterComposerFeeRaw: '994900500',
      slippageBps: 100,
      slippagePercent: '1%',
      splitBufferBps: 50,
      computeUnitLimit: 1400000,
      simulatedComputeUnits: 214500,
      recommendedComputeUnitLimit: 268125,
      estimatedNetworkFeeLamports: 5000,
      estimatedNetworkFeeSol: '0.000005',
      x402EndpointPriceUsdcMicro: LP_ZAP_IN_PRICE_USDC_MICRO,
      x402EndpointPriceUsd: '$0.0005',
      expectedSigners: ['GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'],
    },
  },
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['owner', 'mint', 'amount'],
    properties: {
      owner: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Solana wallet public key (base58) that will sign and own the LP position.',
      },
      mint: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Target SPL Token or Token-2022 mint address (base58, not native SOL).',
      },
      amount: {
        type: 'string',
        pattern: '^[1-9][0-9]{0,19}$',
        description: 'Total SOL deposit amount in lamports (minimum 1000000 = 0.001 SOL).',
      },
      slippageBps: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_SLIPPAGE_BPS,
        default: DEFAULT_SLIPPAGE_BPS,
        description: 'Maximum slippage tolerance in basis points (0..1000, default 100 = 1%).',
      },
      preference: {
        type: 'string',
        enum: ['auto', 'constant', 'splash', 'concentrated'],
        default: 'auto',
        description: 'Pool class preference when auto-selecting among eligible SOL pools.',
      },
      pool: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional specific eligible SOL pool address (base58).',
      },
      venue: {
        type: 'string',
        enum: [...POOL_STATS_VENUES],
        description: 'Optional liquidity venue filter.',
      },
      transactionVersion: {
        type: 'string',
        enum: ['0', '1'],
        default: '0',
        description: 'Solana unsigned transaction format ("0" for V0, "1" for SIMD-0385 V1).',
      },
      computeUnitLimit: {
        type: 'integer',
        minimum: MIN_COMPUTE_UNIT_LIMIT,
        maximum: MAX_COMPUTE_UNIT_LIMIT,
        default: DEFAULT_COMPUTE_UNIT_LIMIT,
        description: 'Compute unit limit budget for the composed transaction.',
      },
      simulate: {
        type: 'boolean',
        default: true,
        description: 'Run live simulateTransaction on Solana RPC to quote CU and logs.',
      },
      allowSequentialFallback: {
        type: 'boolean',
        default: false,
        description: 'Return step 0 sequential swap if deterministic compose proof fails.',
      },
      checks: {
        type: 'array',
        maxItems: LIMITS.checks,
        description: 'Optional post-execution balance delta checks enforced on-chain by lp-zap.',
        items: {
          type: 'object',
          required: ['watch', 'kind', 'bound'],
          additionalProperties: false,
          properties: {
            watch: { type: 'string', minLength: 32, maxLength: 44 },
            kind: { type: 'string', enum: ['min', 'max'] },
            bound: { type: 'string', pattern: '^-?(0|[1-9][0-9]{0,19})$' },
          },
        },
      },
    },
  },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: ['mode', 'atomic', 'direction', 'owner', 'mint', 'transactionVersion', 'transaction', 'transactions', 'pool', 'split', 'quote', 'simulation', 'disclosure'],
    properties: {
      mode: { type: 'string', enum: ['composed', 'sequential'] },
      atomic: { type: 'boolean' },
      direction: { type: 'string', const: 'in' },
      owner: { type: 'string' },
      mint: { type: 'string' },
      tokenSymbol: { type: ['string', 'null'] },
      tokenProgram: { type: 'string' },
      transactionVersion: { type: 'string', enum: ['0', '1'] },
      transaction: { type: 'string', description: 'Base64-encoded unsigned Solana transaction.' },
      transactionBytes: { type: 'integer' },
      transactions: { type: 'array' },
      blockhash: { type: 'string' },
      lastValidBlockHeight: { type: 'integer' },
      builtAtMs: { type: 'integer' },
      expiresAtMs: { type: 'integer' },
      pool: { type: 'object' },
      alternatives: { type: 'array' },
      split: { type: 'object' },
      steps: { type: 'array', maxItems: LIMITS.steps },
      quote: { type: 'object' },
      simulation: {
        type: 'object',
        required: ['attempted', 'ok', 'err', 'unitsConsumed', 'feeLamports', 'logs'],
        properties: {
          attempted: { type: 'boolean' },
          ok: { type: ['boolean', 'null'] },
          err: {},
          unitsConsumed: { type: ['integer', 'null'] },
          recommendedComputeUnitLimit: { type: ['integer', 'null'] },
          feeLamports: { type: 'integer' },
          logs: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
        },
      },
      disclosure: {
        type: 'object',
        required: [
          'custody',
          'atomic',
          'composerProgramId',
          'composerFeeBps',
          'composerFeeRecipient',
          'slippageBps',
          'computeUnitLimit',
          'estimatedNetworkFeeLamports',
          'x402EndpointPriceUsdcMicro',
          'expectedSigners',
        ],
      },
    },
  },
  handler: handleLpZapIn,
}

export const endpoint = lpZapInEndpoint
export default lpZapInEndpoint
