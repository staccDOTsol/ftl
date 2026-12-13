// Specialized x402 v2 micro-API: POST /api/x402/holdings/xray ($0.0003 / 300 micro-USDC)
// Instant Solana wallet X-ray: native SOL + SPL/Token-2022 balances, active LP positions
// across FTL's 37 indexed Solana DEXs, DAS metadata enrichment, and bounded unwind preview
// (remove-liquidity intents, optional live quotes, and 1 bp lp-zap v4 atomic composer hints).
// Never exposes RPC/DAS URLs, credentials, or stack traces in any reply.

import type { PoolSummary, TokenSummary } from '../../../../shared/types.ts'
import { config } from '../../config.ts'
import { FEE_BPS } from '../../solana/compose.ts'
import {
  parsePositions,
  parseTokenAccounts,
  rankActions,
  SOL_MINT,
  type HoldingAction,
  type HoldingPosition,
  type HoldingsCatalog,
  type HoldingToken,
  type TokenProgram,
} from '../../solana/holdings.ts'
import { solanaDasFetch, solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { programIds as solanaProgramIds, venueOf as solanaVenueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'
import { parseDasAsset, type TokenMetaRecord } from '../../solana/token-meta.ts'
import {
  classifyPool,
  removeIntent,
  routingVenue,
  uiText,
  venueLabel,
  type PoolKind,
} from '../../solana/zap.ts'

export const LP_ZAP_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

const MAX_RPC_RESPONSE_BYTES = 4_000_000
const MAX_DAS_RESPONSE_BYTES = 2_000_000
const MAX_STEP_BOUND = 8
const MAX_MINTS_FILTER = 8
const MAX_VENUES_FILTER = 8
const MAX_DAS_MINTS = 25
const MAX_DAS_SINGLE_FALLBACK = 8
const MAX_TOKENS_CAP = 50
const MAX_POSITIONS_CAP = 20
const MAX_POOLS_PER_MINT = 20
const DEFAULT_SLIPPAGE_BPS = 100
const MIN_SLIPPAGE_BPS = 1
const MAX_SLIPPAGE_BPS = 5_000
const RPC_TIMEOUT_MS = 15_000
const DAS_TIMEOUT_MS = 10_000
const BUY_MIN_LAMPORTS = 20_000_000n

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_BODY_KEYS = new Set([
  'owner',
  'includeDas',
  'includeUnwindPreview',
  'quoteUnwind',
  'mints',
  'venues',
  'maxUnwindSteps',
  'slippageBps',
  'maxTokens',
  'maxPositions',
])

const INDEXED_VENUES: readonly string[] = [...new Set(solanaVenueOf.values())].sort()
const KNOWN_VENUE_SLUGS: ReadonlySet<string> = new Set([
  ...INDEXED_VENUES,
  'raydium-amm',
  'raydium-amm-v4',
])

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  headers?: Record<string, string | string[] | undefined>
  payment?: Record<string, unknown>
  services?: Record<string, unknown>
  rpcUrl?: string
  dasUrl?: string
  composerProgramId?: string
  fetch?: typeof fetch
  dasFetch?: typeof fetch
  now?: () => number
  catalog?: HoldingsCatalog
  positions?: (owner: string) => Promise<unknown>
  router?: {
    positions?: (owner: string) => Promise<unknown>
    liquidityPositions?: (params: { owner: string; venue?: string; pool?: string }) => Promise<unknown>
    liquidityQuote?: (intent: unknown) => Promise<any>
    quote?: (q: URLSearchParams) => Promise<any>
  }
  tokenMetaLookup?: (mint: string) => Promise<TokenMetaRecord | null>
  payer?: string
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

export interface HoldingsXrayInput {
  owner: string
  includeDas: boolean
  includeUnwindPreview: boolean
  quoteUnwind: boolean
  mints: string[] | null
  venues: string[] | null
  maxUnwindSteps: number
  slippageBps: number
  maxTokens: number
  maxPositions: number
}

export interface XrayTokenMeta {
  mint: string
  symbol: string | null
  name: string | null
  image: string | null
  decimals: number | null
  tokenProgram: TokenProgram | null
  source: 'ftl' | 'das' | 'chain' | 'native' | 'none'
}

export interface XrayTokenHolding {
  account: string
  mint: string
  amount: string
  uiAmount: string
  decimals: number
  program: TokenProgram
  wrappedSol: boolean
  metadata: XrayTokenMeta
  poolsCount: number
  fundedPoolsCount: number
  venues: string[]
  pools: PoolSummary[]
}

export interface XrayPosition extends HoldingPosition {
  venueLabel: string
  poolKind: PoolKind
  indexedDex: boolean
  tokenA: XrayTokenMeta
  tokenB: XrayTokenMeta
}

export interface UnwindStepPreview {
  kind: 'remove' | 'swap'
  title: string
  venue?: string
  pool?: string
  position?: string
  inputMint?: string
  outputMint?: string
  amount?: string
  expectedOut?: string
  minOut?: string
  slippageBps: number
}

export interface UnwindPositionPreview {
  venue: string
  venueLabel: string
  pool: string
  position: string
  poolKind: PoolKind
  mintA: string
  mintB: string
  targetMint: string
  mode: 'composed' | 'sequential'
  quoteStatus: 'live' | 'estimated' | 'unavailable'
  quoteError?: string
  removeIntent: Record<string, unknown> | null
  steps: UnwindStepPreview[]
  estimatedReceiveLamports: string | null
  estimatedReceiveSol: string | null
  minReceiveLamports: string | null
  minReceiveSol: string | null
  networkFeeSolApprox: string
  recommendedEndpoint: string
}

class ValidationError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

class UpstreamError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const isPlainObject = (v: unknown): v is Record<string, any> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

const isNonNegIntString = (v: unknown): v is string =>
  typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v)

const hasLiquidity = (p: HoldingPosition): boolean =>
  isNonNegIntString(p.liquidity ?? '')
    ? BigInt(p.liquidity!) > 0n
    : p.removalMode === 'percentage' ||
      (p.amounts ?? []).some(
        a =>
          (isNonNegIntString(a.raw) && BigInt(a.raw!) > 0n) ||
          (isNonNegIntString(a.amount) && BigInt(a.amount!) > 0n),
      )

export function sanitizeProviderError(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  const cleaned = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[provider]')
    .replace(/wss?:\/\/[^\s"'<>]+/gi, '[provider]')
    .replace(/\b(bearer|basic)\s+[^\s,;]+/gi, '$1 [redacted]')
    .replace(/(authorization|token|api[-_]?key|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 240)
  return cleaned || fallback
}

function isDisallowedComposerProgram(value: unknown, composerProgramId?: string): boolean {
  if (typeof value !== 'string') return false
  return value === LP_ZAP_PROGRAM_ID || (!!composerProgramId && value === composerProgramId)
}

function containsSelfComposeDeep(value: unknown, composerProgramId: string | undefined, depth = 0): boolean {
  if (depth > 5 || value == null) return false
  if (typeof value === 'string') return isDisallowedComposerProgram(value, composerProgramId)
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 32); i++) {
      if (containsSelfComposeDeep(value[i], composerProgramId, depth + 1)) return true
    }
    return false
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) {
      if (containsSelfComposeDeep((value as Record<string, unknown>)[k], composerProgramId, depth + 1)) return true
    }
  }
  return false
}

function hasForbiddenKeysDeep(value: unknown, depth = 0): boolean {
  if (depth > 5 || !value || typeof value !== 'object') return false
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 32); i++) {
      if (hasForbiddenKeysDeep(value[i], depth + 1)) return true
    }
    return false
  }
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) return true
    if (hasForbiddenKeysDeep((value as Record<string, unknown>)[k], depth + 1)) return true
  }
  return false
}

export function validateHoldingsXrayInput(
  body: unknown,
  composerProgramId?: string,
): HoldingsXrayInput {
  if (!isPlainObject(body)) {
    throw new ValidationError(400, 'INVALID_BODY', 'Request body must be a JSON object')
  }
  if (hasForbiddenKeysDeep(body)) {
    throw new ValidationError(400, 'FORBIDDEN_KEY', 'Request body contains forbidden property keys')
  }

  // Adversarial guard: explicitly reject self-compose of lp-zap anywhere in payload.
  if (containsSelfComposeDeep(body, composerProgramId)) {
    throw new ValidationError(
      400,
      'SELF_COMPOSE_DISALLOWED',
      'Self-composition of lp-zap program is disallowed',
    )
  }

  // Adversarial guard: bound steps/instructions arrays even if passed unexpectedly.
  for (const stepKey of ['steps', 'instructions'] as const) {
    if (Object.prototype.hasOwnProperty.call(body, stepKey)) {
      const val = body[stepKey]
      if (Array.isArray(val) && val.length > MAX_STEP_BOUND) {
        throw new ValidationError(
          400,
          'STEP_LIMIT_EXCEEDED',
          `${stepKey} cannot exceed ${MAX_STEP_BOUND} items`,
        )
      }
      throw new ValidationError(400, 'UNKNOWN_FIELD', `Unsupported field: ${stepKey}`)
    }
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      throw new ValidationError(400, 'UNKNOWN_FIELD', `Unsupported field: ${key.slice(0, 48)}`)
    }
  }

  const owner = body.owner
  if (!validPublicKey(owner)) {
    throw new ValidationError(400, 'INVALID_OWNER', 'owner must be a valid Solana public key')
  }
  if (isDisallowedComposerProgram(owner, composerProgramId)) {
    throw new ValidationError(
      400,
      'SELF_COMPOSE_DISALLOWED',
      'Self-composition of lp-zap program is disallowed',
    )
  }

  const parseBool = (key: string, fallback: boolean): boolean => {
    const val = body[key]
    if (val === undefined) return fallback
    if (typeof val !== 'boolean') {
      throw new ValidationError(400, 'INVALID_PARAMETER', `${key} must be a boolean`)
    }
    return val
  }

  const parseBoundedInt = (key: string, fallback: number, min: number, max: number): number => {
    const val = body[key]
    if (val === undefined) return fallback
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
      throw new ValidationError(
        400,
        'INVALID_PARAMETER',
        `${key} must be an integer between ${min} and ${max}`,
      )
    }
    return val
  }

  let mints: string[] | null = null
  if (body.mints !== undefined) {
    if (!Array.isArray(body.mints)) {
      throw new ValidationError(400, 'INVALID_MINTS', 'mints must be an array of Solana mint addresses')
    }
    if (body.mints.length > MAX_MINTS_FILTER) {
      throw new ValidationError(
        400,
        'STEP_LIMIT_EXCEEDED',
        `mints cannot exceed ${MAX_MINTS_FILTER} addresses`,
      )
    }
    const dedup = new Set<string>()
    for (const m of body.mints) {
      if (!validPublicKey(m)) {
        throw new ValidationError(400, 'INVALID_MINT', 'Every entry in mints must be a valid Solana public key')
      }
      if (isDisallowedComposerProgram(m, composerProgramId)) {
        throw new ValidationError(
          400,
          'SELF_COMPOSE_DISALLOWED',
          'Self-composition of lp-zap program is disallowed',
        )
      }
      dedup.add(m)
    }
    mints = [...dedup]
  }

  let venues: string[] | null = null
  if (body.venues !== undefined) {
    if (!Array.isArray(body.venues)) {
      throw new ValidationError(400, 'INVALID_VENUES', 'venues must be an array of Solana DEX venue slugs')
    }
    if (body.venues.length > MAX_VENUES_FILTER) {
      throw new ValidationError(
        400,
        'STEP_LIMIT_EXCEEDED',
        `venues cannot exceed ${MAX_VENUES_FILTER} entries`,
      )
    }
    const dedup = new Set<string>()
    for (const v of body.venues) {
      if (typeof v !== 'string' || !v.trim() || v.length > 48) {
        throw new ValidationError(400, 'INVALID_VENUE', 'Every entry in venues must be a valid DEX venue slug')
      }
      const norm = v.trim().toLowerCase()
      if (!KNOWN_VENUE_SLUGS.has(norm)) {
        throw new ValidationError(400, 'INVALID_VENUE', `Unknown Solana DEX venue: ${norm.slice(0, 40)}`)
      }
      dedup.add(routingVenue(norm))
    }
    venues = [...dedup]
  }

  return {
    owner,
    includeDas: parseBool('includeDas', true),
    includeUnwindPreview: parseBool('includeUnwindPreview', true),
    quoteUnwind: parseBool('quoteUnwind', true),
    mints,
    venues,
    maxUnwindSteps: parseBoundedInt('maxUnwindSteps', MAX_STEP_BOUND, 1, MAX_STEP_BOUND),
    slippageBps: parseBoundedInt('slippageBps', DEFAULT_SLIPPAGE_BPS, MIN_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS),
    maxTokens: parseBoundedInt('maxTokens', MAX_TOKENS_CAP, 1, MAX_TOKENS_CAP),
    maxPositions: parseBoundedInt('maxPositions', MAX_POSITIONS_CAP, 1, MAX_POSITIONS_CAP),
  }
}

async function readBoundedJson(
  res: Response,
  maxBytes: number,
  code: string,
  invalidMessage: string,
): Promise<any> {
  const reader = res.body?.getReader()
  if (!reader) {
    const text = await res.text().catch(() => '')
    if (!text || Buffer.byteLength(text) > maxBytes) {
      throw new UpstreamError(502, code, invalidMessage)
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new UpstreamError(502, code, invalidMessage)
    }
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('response too large')
      }
      chunks.push(value)
    }
  } catch {
    throw new UpstreamError(502, code, invalidMessage)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    throw new UpstreamError(502, code, invalidMessage)
  }
}

async function jsonRpcCall(
  fetcher: typeof fetch,
  url: string,
  method: string,
  params: unknown,
  options: { timeoutMs: number; maxBytes: number; unavailableMessage: string; invalidMessage: string },
): Promise<any> {
  let r: Response
  try {
    r = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs),
    })
  } catch {
    throw new UpstreamError(503, 'UPSTREAM_UNAVAILABLE', options.unavailableMessage)
  }
  if (!r.ok) {
    throw new UpstreamError(
      r.status === 429 ? 429 : 503,
      r.status === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_UNAVAILABLE',
      options.unavailableMessage,
    )
  }
  const data = await readBoundedJson(r, options.maxBytes, 'UPSTREAM_INVALID', options.invalidMessage)
  if (!isPlainObject(data) || data.jsonrpc !== '2.0' || data.error || !('result' in data)) {
    throw new UpstreamError(502, 'UPSTREAM_RPC_ERROR', options.invalidMessage)
  }
  return data.result
}

const tokenProgramFromId = (id: string | null | undefined): TokenProgram | null =>
  id === TOKEN_PROGRAM ? 'token' : id === TOKEN_2022_PROGRAM ? 'token-2022' : null

const emptyCatalog: HoldingsCatalog = {
  token: () => null,
  pools: () => [],
  hot: () => [],
}

const solMeta = (): XrayTokenMeta => ({
  mint: SOL_MINT,
  symbol: 'SOL',
  name: 'Solana',
  image: null,
  decimals: 9,
  tokenProgram: 'token',
  source: 'native',
})

function metaFromCatalog(mint: string, row: TokenSummary | null, program: TokenProgram | null = null): XrayTokenMeta | null {
  if (mint === SOL_MINT) return solMeta()
  if (!row) return null
  if (!row.symbol && !row.name && !row.image) return null
  return {
    mint,
    symbol: row.symbol ?? null,
    name: row.name ?? null,
    image: row.image ?? null,
    decimals: Number.isInteger(row.decimals) ? row.decimals! : null,
    tokenProgram: program,
    source: 'ftl',
  }
}

function fallbackMeta(mint: string, decimals: number | null = null, program: TokenProgram | null = null): XrayTokenMeta {
  if (mint === SOL_MINT) return solMeta()
  return {
    mint,
    symbol: null,
    name: null,
    image: null,
    decimals,
    tokenProgram: program,
    source: 'none',
  }
}

async function resolveDasBatch(
  mints: string[],
  options: {
    dasUrl?: string
    dasFetch: typeof fetch
    catalog: HoldingsCatalog
    tokenMetaLookup?: (mint: string) => Promise<TokenMetaRecord | null>
    decimalsHint: Map<string, { decimals: number; program: TokenProgram }>
  },
): Promise<{
  status: 'ok' | 'partial' | 'skipped' | 'unavailable'
  queriedMints: number
  byMint: Map<string, XrayTokenMeta>
  error?: string
}> {
  const byMint = new Map<string, XrayTokenMeta>()
  byMint.set(SOL_MINT, solMeta())

  const uniqueMints = [...new Set(mints.filter(m => m !== SOL_MINT))].slice(0, MAX_DAS_MINTS)
  if (!uniqueMints.length) {
    return { status: 'ok', queriedMints: 0, byMint }
  }

  const missing: string[] = []
  for (const mint of uniqueMints) {
    const hint = options.decimalsHint.get(mint)
    const fromCat = metaFromCatalog(mint, options.catalog.token(mint), hint?.program ?? null)
    if (fromCat && fromCat.symbol && fromCat.image) {
      byMint.set(mint, {
        ...fromCat,
        decimals: fromCat.decimals ?? hint?.decimals ?? null,
      })
    } else {
      if (fromCat) {
        byMint.set(mint, {
          ...fromCat,
          decimals: fromCat.decimals ?? hint?.decimals ?? null,
        })
      }
      missing.push(mint)
    }
  }

  if (!missing.length) {
    return { status: 'ok', queriedMints: uniqueMints.length, byMint }
  }

  // Prefer injected tokenMetaLookup if provided and no explicit DAS URL override is required.
  if (options.tokenMetaLookup) {
    let failures = 0
    await Promise.all(
      missing.slice(0, MAX_DAS_MINTS).map(async mint => {
        try {
          const rec = await options.tokenMetaLookup!(mint)
          if (rec) {
            const hint = options.decimalsHint.get(mint)
            byMint.set(mint, {
              mint,
              symbol: rec.symbol ?? null,
              name: rec.name ?? null,
              image: rec.image ?? null,
              decimals: rec.decimals ?? hint?.decimals ?? null,
              tokenProgram: rec.tokenProgram ?? hint?.program ?? null,
              source: rec.source,
            })
          }
        } catch {
          failures++
        }
      }),
    )
    return {
      status: failures === 0 ? 'ok' : failures < missing.length ? 'partial' : 'unavailable',
      queriedMints: uniqueMints.length,
      byMint,
      ...(failures > 0 ? { error: 'Some DAS token metadata lookups failed' } : {}),
    }
  }

  if (!options.dasUrl) {
    return {
      status: byMint.size > 1 ? 'partial' : 'unavailable',
      queriedMints: uniqueMints.length,
      byMint,
      error: 'DAS metadata endpoint is not configured on this server',
    }
  }

  // Try single-trip DAS getAssetBatch first; fall back to bounded getAsset calls on error.
  try {
    const batchResult = await jsonRpcCall(
      options.dasFetch,
      options.dasUrl,
      'getAssetBatch',
      { ids: missing, displayOptions: { showFungible: true } },
      {
        timeoutMs: DAS_TIMEOUT_MS,
        maxBytes: MAX_DAS_RESPONSE_BYTES,
        unavailableMessage: 'DAS metadata is temporarily unavailable',
        invalidMessage: 'DAS metadata returned an invalid response',
      },
    )
    if (Array.isArray(batchResult)) {
      for (const asset of batchResult) {
        const parsed = parseDasAsset(asset)
        const id = isPlainObject(asset) && typeof asset.id === 'string' ? asset.id : null
        if (!parsed || !id || !validPublicKey(id)) continue
        const hint = options.decimalsHint.get(id)
        const prev = byMint.get(id)
        byMint.set(id, {
          mint: id,
          symbol: parsed.meta.symbol ?? prev?.symbol ?? null,
          name: parsed.meta.name ?? prev?.name ?? null,
          image: parsed.meta.image ?? prev?.image ?? null,
          decimals: parsed.meta.decimals ?? prev?.decimals ?? hint?.decimals ?? null,
          tokenProgram: tokenProgramFromId(parsed.tokenProgram) ?? prev?.tokenProgram ?? hint?.program ?? null,
          source: 'das',
        })
      }
      return { status: 'ok', queriedMints: uniqueMints.length, byMint }
    }
  } catch {
    // Fall through to bounded individual getAsset calls.
  }

  let singleFailures = 0
  const fallbackTargets = missing.slice(0, MAX_DAS_SINGLE_FALLBACK)
  await Promise.all(
    fallbackTargets.map(async mint => {
      try {
        const asset = await jsonRpcCall(
          options.dasFetch,
          options.dasUrl!,
          'getAsset',
          { id: mint, displayOptions: { showFungible: true } },
          {
            timeoutMs: DAS_TIMEOUT_MS,
            maxBytes: MAX_DAS_RESPONSE_BYTES,
            unavailableMessage: 'DAS metadata is temporarily unavailable',
            invalidMessage: 'DAS metadata returned an invalid response',
          },
        )
        const parsed = parseDasAsset(asset)
        if (parsed) {
          const hint = options.decimalsHint.get(mint)
          const prev = byMint.get(mint)
          byMint.set(mint, {
            mint,
            symbol: parsed.meta.symbol ?? prev?.symbol ?? null,
            name: parsed.meta.name ?? prev?.name ?? null,
            image: parsed.meta.image ?? prev?.image ?? null,
            decimals: parsed.meta.decimals ?? prev?.decimals ?? hint?.decimals ?? null,
            tokenProgram: tokenProgramFromId(parsed.tokenProgram) ?? prev?.tokenProgram ?? hint?.program ?? null,
            source: 'das',
          })
        }
      } catch {
        singleFailures++
      }
    }),
  )

  return {
    status: singleFailures === 0 ? 'ok' : singleFailures < fallbackTargets.length ? 'partial' : 'unavailable',
    queriedMints: uniqueMints.length,
    byMint,
    ...(singleFailures > 0 ? { error: 'DAS metadata is temporarily unavailable for some mints' } : {}),
  }
}

const creditOf = (quote: any, mint: string) =>
  (Array.isArray(quote?.amounts) ? quote.amounts : []).find(
    (a: any) => isPlainObject(a) && a.mint === mint && a.direction === 'credit' && isNonNegIntString(a.expectedRaw),
  )

export async function buildUnwindPreview(input: {
  owner: string
  positions: XrayPosition[]
  wrappedSolLamports: bigint
  maxUnwindSteps: number
  slippageBps: number
  quoteUnwind: boolean
  composerProgramId: string
  router?: X402HandlerContext['router']
}): Promise<{
  enabled: boolean
  maxSteps: number
  slippageBps: number
  totalActivePositions: number
  previewedCount: number
  truncated: boolean
  composer: { programId: string; feeBps: number; custody: 'none' }
  wrappedSol: { hasWrappedSol: boolean; lamports: string; ui: string; recommendedEndpoint: string } | null
  estimatedTotalReceiveLamports: string | null
  estimatedTotalReceiveSol: string | null
  positions: UnwindPositionPreview[]
}> {
  const capped = input.positions.slice(0, Math.min(input.maxUnwindSteps, MAX_STEP_BOUND))
  const canLiveQuote = input.quoteUnwind && typeof input.router?.liquidityQuote === 'function'

  const previews = await Promise.all(
    capped.map(async (pos): Promise<UnwindPositionPreview> => {
      const venue = routingVenue(pos.venue)
      const targetMint = pos.mintA !== SOL_MINT ? pos.mintA : pos.mintB !== SOL_MINT ? pos.mintB : pos.mintA
      const hasNonSolSide = pos.mintA !== SOL_MINT || pos.mintB !== SOL_MINT

      let intent: Record<string, unknown> | null = null
      try {
        intent = removeIntent(pos, input.owner, input.slippageBps, '0')
      } catch {
        intent = null
      }

      const removeStep: UnwindStepPreview = {
        kind: 'remove',
        title: `Withdraw liquidity from ${venueLabel(venue)}`,
        venue,
        pool: pos.pool,
        position: pos.position,
        slippageBps: input.slippageBps,
      }

      const steps: UnwindStepPreview[] = [removeStep]
      if (hasNonSolSide && targetMint !== SOL_MINT) {
        steps.push({
          kind: 'swap',
          title: `Swap ${pos.tokenA.mint === targetMint ? (pos.tokenA.symbol ?? targetMint.slice(0, 6)) : (pos.tokenB.symbol ?? targetMint.slice(0, 6))} to SOL`,
          inputMint: targetMint,
          outputMint: SOL_MINT,
          slippageBps: input.slippageBps,
        })
      }

      const composed = steps.length === 2
      const basePreview: UnwindPositionPreview = {
        venue,
        venueLabel: venueLabel(venue),
        pool: pos.pool,
        position: pos.position,
        poolKind: pos.poolKind,
        mintA: pos.mintA,
        mintB: pos.mintB,
        targetMint,
        mode: composed ? 'composed' : 'sequential',
        quoteStatus: 'estimated',
        removeIntent: intent,
        steps,
        estimatedReceiveLamports: null,
        estimatedReceiveSol: null,
        minReceiveLamports: null,
        minReceiveSol: null,
        networkFeeSolApprox: composed ? uiText(5_000n, 9) : uiText(BigInt(steps.length) * 10_000n, 9),
        recommendedEndpoint: '/api/x402/lp-zap/out',
      }

      if (!canLiveQuote || !intent) return basePreview

      try {
        const removeQuote = await input.router!.liquidityQuote!(intent)
        const solCredit = creditOf(removeQuote, SOL_MINT)
        const tokenCredit = targetMint !== SOL_MINT ? creditOf(removeQuote, targetMint) : null

        let expectedLamports = solCredit ? BigInt(solCredit.expectedRaw) : 0n
        let minLamports =
          solCredit && isNonNegIntString(solCredit.minRaw)
            ? BigInt(solCredit.minRaw)
            : solCredit
              ? (BigInt(solCredit.expectedRaw) * BigInt(10_000 - input.slippageBps)) / 10_000n
              : 0n

        const quotedSteps: UnwindStepPreview[] = [removeStep]
        if (tokenCredit && BigInt(tokenCredit.expectedRaw) > 0n) {
          if (typeof input.router?.quote === 'function') {
            const swapQ = await input.router.quote(
              new URLSearchParams({
                inputMint: targetMint,
                outputMint: SOL_MINT,
                amount: tokenCredit.expectedRaw,
                slippageBps: String(input.slippageBps),
                swapMode: 'ExactIn',
                transactionVersion: '0',
              }),
            )
            if (isPlainObject(swapQ) && isNonNegIntString(swapQ.outAmount)) {
              expectedLamports += BigInt(swapQ.outAmount)
              const minSwap = isNonNegIntString(swapQ.otherAmountThreshold)
                ? BigInt(swapQ.otherAmountThreshold)
                : (BigInt(swapQ.outAmount) * BigInt(10_000 - input.slippageBps)) / 10_000n
              minLamports += minSwap
              quotedSteps.push({
                kind: 'swap',
                title: `Swap ${targetMint.slice(0, 6)} to SOL`,
                inputMint: targetMint,
                outputMint: SOL_MINT,
                amount: tokenCredit.expectedRaw,
                expectedOut: swapQ.outAmount,
                minOut: minSwap.toString(),
                slippageBps: input.slippageBps,
              })
            }
          } else {
            quotedSteps.push({
              kind: 'swap',
              title: `Swap ${targetMint.slice(0, 6)} to SOL`,
              inputMint: targetMint,
              outputMint: SOL_MINT,
              amount: tokenCredit.expectedRaw,
              slippageBps: input.slippageBps,
            })
          }
        }

        const isComposed = quotedSteps.length === 2
        return {
          ...basePreview,
          mode: isComposed ? 'composed' : 'sequential',
          quoteStatus: 'live',
          steps: quotedSteps,
          estimatedReceiveLamports: expectedLamports.toString(),
          estimatedReceiveSol: uiText(expectedLamports, 9),
          minReceiveLamports: minLamports.toString(),
          minReceiveSol: uiText(minLamports, 9),
          networkFeeSolApprox: isComposed ? uiText(5_000n, 9) : uiText(BigInt(quotedSteps.length) * 10_000n, 9),
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error
            ? sanitizeProviderError(err.message, 'Unwind quote temporarily unavailable for this pool')
            : 'Unwind quote temporarily unavailable for this pool'
        return {
          ...basePreview,
          quoteStatus: 'unavailable',
          quoteError: msg,
        }
      }
    }),
  )

  let totalQuotedLamports: bigint | null = null
  for (const p of previews) {
    if (p.quoteStatus === 'live' && p.estimatedReceiveLamports !== null) {
      totalQuotedLamports = (totalQuotedLamports ?? 0n) + BigInt(p.estimatedReceiveLamports)
    }
  }

  return {
    enabled: true,
    maxSteps: input.maxUnwindSteps,
    slippageBps: input.slippageBps,
    totalActivePositions: input.positions.length,
    previewedCount: previews.length,
    truncated: input.positions.length > previews.length,
    composer: {
      programId: input.composerProgramId,
      feeBps: Number(FEE_BPS),
      custody: 'none',
    },
    wrappedSol:
      input.wrappedSolLamports > 0n
        ? {
            hasWrappedSol: true,
            lamports: input.wrappedSolLamports.toString(),
            ui: uiText(input.wrappedSolLamports, 9),
            recommendedEndpoint: '/api/solana/wrap/unwrap',
          }
        : null,
    estimatedTotalReceiveLamports: totalQuotedLamports !== null ? totalQuotedLamports.toString() : null,
    estimatedTotalReceiveSol: totalQuotedLamports !== null ? uiText(totalQuotedLamports, 9) : null,
    positions: previews,
  }
}

export async function handleHoldingsXray(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const safeCtx: X402HandlerContext = isPlainObject(ctx) ? ctx : {}
  const svc: Record<string, any> = isPlainObject(safeCtx.services) ? safeCtx.services : {}
  const now =
    typeof safeCtx.now === 'function'
      ? safeCtx.now
      : typeof svc.now === 'function'
        ? (svc.now as () => number)
        : Date.now
  const startedAt = now()

  try {
    const composerProgramId =
      safeCtx.composerProgramId ??
      (typeof svc.composerProgramId === 'string' ? svc.composerProgramId : undefined) ??
      config.lpZapProgramId ??
      LP_ZAP_PROGRAM_ID
    const input = validateHoldingsXrayInput(body, composerProgramId)

    const rpcUrl =
      'rpcUrl' in safeCtx
        ? safeCtx.rpcUrl
        : 'rpcUrl' in svc
          ? (typeof svc.rpcUrl === 'string' ? svc.rpcUrl : undefined)
          : (config.solanaQuoteRpc ?? config.solanaRpc)
    if (!rpcUrl) {
      return {
        status: 503,
        body: {
          error: 'Solana wallet RPC is not configured on this server',
          code: 'RPC_UNCONFIGURED',
        },
      }
    }

    const dasUrl =
      'dasUrl' in safeCtx
        ? safeCtx.dasUrl
        : 'dasUrl' in svc
          ? (typeof svc.dasUrl === 'string' ? svc.dasUrl : undefined)
          : config.solanaDasRpc
    const rpcFetcher: typeof fetch =
      safeCtx.fetch ?? (typeof svc.fetch === 'function' ? svc.fetch : solanaRpcFetch)
    const dasFetcher: typeof fetch =
      safeCtx.dasFetch ??
      safeCtx.fetch ??
      (typeof svc.dasFetch === 'function'
        ? svc.dasFetch
        : typeof svc.fetch === 'function'
          ? svc.fetch
          : solanaDasFetch)
    const catalog: HoldingsCatalog =
      safeCtx.catalog ?? (isPlainObject(svc.catalog) ? (svc.catalog as HoldingsCatalog) : emptyCatalog)
    const routerObj: X402HandlerContext['router'] =
      safeCtx.router ?? (isPlainObject(svc.router) ? (svc.router as X402HandlerContext['router']) : undefined)
    const tokenMetaLookup =
      safeCtx.tokenMetaLookup ??
      (typeof svc.tokenMetaLookup === 'function'
        ? (svc.tokenMetaLookup as (mint: string) => Promise<TokenMetaRecord | null>)
        : isPlainObject(svc.tokenMeta) && typeof svc.tokenMeta.lookup === 'function'
          ? (svc.tokenMeta.lookup as (mint: string) => Promise<TokenMetaRecord | null>)
          : undefined)

    const positionsFn =
      safeCtx.positions ??
      (typeof svc.positions === 'function' ? (svc.positions as (owner: string) => Promise<unknown>) : undefined) ??
      routerObj?.positions ??
      (routerObj?.liquidityPositions
        ? (owner: string) => routerObj.liquidityPositions!({ owner })
        : undefined)

    const rpcOpts = {
      timeoutMs: RPC_TIMEOUT_MS,
      maxBytes: MAX_RPC_RESPONSE_BYTES,
      unavailableMessage: 'Solana wallet reads are temporarily unavailable; retry shortly',
      invalidMessage: 'Solana RPC returned an invalid response',
    }

    const [balanceResult, tokenResult, token2022Result, positionsOutcome] = await Promise.all([
      jsonRpcCall(rpcFetcher, rpcUrl, 'getBalance', [input.owner, { commitment: 'confirmed' }], rpcOpts),
      jsonRpcCall(
        rpcFetcher,
        rpcUrl,
        'getTokenAccountsByOwner',
        [input.owner, { programId: TOKEN_PROGRAM }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
        rpcOpts,
      ),
      jsonRpcCall(
        rpcFetcher,
        rpcUrl,
        'getTokenAccountsByOwner',
        [input.owner, { programId: TOKEN_2022_PROGRAM }, { encoding: 'jsonParsed', commitment: 'confirmed' }],
        rpcOpts,
      ),
      positionsFn
        ? Promise.resolve()
            .then(() => positionsFn(input.owner))
            .then(data => ({ ok: true as const, data }))
            .catch((err: unknown) => ({
              ok: false as const,
              error: sanitizeProviderError(
                err instanceof Error ? err.message : isPlainObject(err) ? err.message : undefined,
                'Liquidity positions are temporarily unavailable',
              ),
            }))
        : Promise.resolve(null),
    ])

    const slot =
      isPlainObject(balanceResult) &&
      isPlainObject(balanceResult.context) &&
      Number.isSafeInteger(balanceResult.context.slot)
        ? Number(balanceResult.context.slot)
        : null

    const lamportsRaw = isPlainObject(balanceResult) ? balanceResult.value : balanceResult
    if (!Number.isSafeInteger(lamportsRaw) || lamportsRaw < 0) {
      return {
        status: 502,
        body: {
          error: 'Solana RPC returned an invalid balance',
          code: 'UPSTREAM_INVALID',
        },
      }
    }
    const nativeLamports = BigInt(lamportsRaw)

    const rawTokens = [
      ...parseTokenAccounts(isPlainObject(tokenResult) ? tokenResult.value : null, 'token'),
      ...parseTokenAccounts(isPlainObject(token2022Result) ? token2022Result.value : null, 'token-2022'),
    ]

    let wrappedSolLamports = 0n
    for (const t of rawTokens) {
      if (t.wrappedSol) wrappedSolLamports += BigInt(t.amount)
    }

    const mintFilter = input.mints ? new Set(input.mints) : null
    const venueFilter = input.venues ? new Set(input.venues) : null

    const filteredRawTokens = rawTokens
      .filter(t => !mintFilter || mintFilter.has(t.mint))
      .slice(0, input.maxTokens)

    const parsedPositions =
      positionsOutcome === null
        ? {
            positions: [] as HoldingPosition[],
            errors: [] as { venue: string; error: string }[],
            error: 'Liquidity position scanner is not configured on this server',
          }
        : positionsOutcome.ok
          ? parsePositions(positionsOutcome.data)
          : {
              positions: [] as HoldingPosition[],
              errors: [] as { venue: string; error: string }[],
              error: positionsOutcome.error,
            }

    const sanitizedVenueErrors = parsedPositions.errors.map(e => ({
      venue: e.venue,
      error: sanitizeProviderError(e.error, 'Positions unavailable for this venue'),
    }))

    const matchingPositions = parsedPositions.positions.filter(p => {
      const venue = routingVenue(p.venue)
      if (venueFilter && !venueFilter.has(venue)) return false
      if (mintFilter && !mintFilter.has(p.mintA) && !mintFilter.has(p.mintB)) return false
      return true
    })

    const activeRawPositions = matchingPositions.filter(hasLiquidity)
    const emptyFilteredCount = matchingPositions.length - activeRawPositions.length
    const cappedPositions = activeRawPositions.slice(0, input.maxPositions)

    // Collect mints for DAS enrichment + decimals hints from token accounts.
    const decimalsHint = new Map<string, { decimals: number; program: TokenProgram }>()
    for (const t of filteredRawTokens) {
      if (!decimalsHint.has(t.mint)) {
        decimalsHint.set(t.mint, { decimals: t.decimals, program: t.program })
      }
    }
    const mintsToResolve: string[] = []
    for (const t of filteredRawTokens) {
      if (!t.wrappedSol) mintsToResolve.push(t.mint)
    }
    for (const p of cappedPositions) {
      if (p.mintA !== SOL_MINT) mintsToResolve.push(p.mintA)
      if (p.mintB !== SOL_MINT) mintsToResolve.push(p.mintB)
    }

    const dasResult = input.includeDas
      ? await resolveDasBatch(mintsToResolve, {
          dasUrl,
          dasFetch: dasFetcher,
          catalog,
          tokenMetaLookup,
          decimalsHint,
        })
      : {
          status: 'skipped' as const,
          queriedMints: 0,
          byMint: new Map<string, XrayTokenMeta>([[SOL_MINT, solMeta()]]),
        }

    const metaOf = (mint: string, decimals: number | null = null, program: TokenProgram | null = null): XrayTokenMeta => {
      if (mint === SOL_MINT) return solMeta()
      const hit = dasResult.byMint.get(mint)
      if (hit) {
        return {
          ...hit,
          decimals: hit.decimals ?? decimals,
          tokenProgram: hit.tokenProgram ?? program,
        }
      }
      const fromCat = metaFromCatalog(mint, catalog.token(mint), program)
      if (fromCat) return { ...fromCat, decimals: fromCat.decimals ?? decimals }
      return fallbackMeta(mint, decimals, program)
    }

    const holdingTokensForRanking: HoldingToken[] = []
    const enrichedTokens: XrayTokenHolding[] = filteredRawTokens.map(t => {
      const catToken = t.wrappedSol ? null : catalog.token(t.mint)
      const pools = t.wrappedSol ? [] : catalog.pools(t.mint, MAX_POOLS_PER_MINT)
      const fundedPools = pools.filter(p => p.funded)
      const metadata = t.wrappedSol ? solMeta() : metaOf(t.mint, t.decimals, t.program)
      const enrichedTokenSummary: TokenSummary | null =
        catToken ??
        (metadata.symbol
          ? {
              chain: 'solana',
              address: t.mint,
              symbol: metadata.symbol,
              name: metadata.name ?? undefined,
              image: metadata.image ?? undefined,
              decimals: t.decimals,
              launchedTs: null,
              launchVenue: null,
              graduatedTs: null,
              firstPoolTs: null,
              pools: pools.length,
              fundedPools: fundedPools.length,
              lpWallets: 0,
              events: 0,
              lastTs: 0,
              score: 0,
              flags: [],
            }
          : null)
      holdingTokensForRanking.push({
        ...t,
        token: enrichedTokenSummary,
        pools,
      })
      return {
        account: t.account,
        mint: t.mint,
        amount: t.amount,
        uiAmount: uiText(t.amount, t.decimals),
        decimals: t.decimals,
        program: t.program,
        wrappedSol: t.wrappedSol,
        metadata,
        poolsCount: pools.length,
        fundedPoolsCount: fundedPools.length,
        venues: [...new Set(pools.map(p => p.venue))],
        pools,
      }
    })

    const enrichedPositions: XrayPosition[] = cappedPositions.map(p => {
      const venue = routingVenue(p.venue)
      return {
        ...p,
        venue,
        venueLabel: venueLabel(venue),
        poolKind: classifyPool(venue),
        indexedDex: KNOWN_VENUE_SLUGS.has(venue),
        tokenA: metaOf(p.mintA),
        tokenB: metaOf(p.mintB),
      }
    })

    const positionStatus: 'ok' | 'partial' | 'unavailable' =
      'error' in parsedPositions && parsedPositions.error
        ? 'unavailable'
        : sanitizedVenueErrors.length > 0
          ? 'partial'
          : 'ok'

    const unwindPreview = input.includeUnwindPreview
      ? await buildUnwindPreview({
          owner: input.owner,
          positions: enrichedPositions,
          wrappedSolLamports,
          maxUnwindSteps: input.maxUnwindSteps,
          slippageBps: input.slippageBps,
          quoteUnwind: input.quoteUnwind,
          composerProgramId,
          router: routerObj,
        })
      : {
          enabled: false,
          maxSteps: input.maxUnwindSteps,
          slippageBps: input.slippageBps,
          totalActivePositions: enrichedPositions.length,
          previewedCount: 0,
          truncated: false,
          composer: {
            programId: composerProgramId,
            feeBps: Number(FEE_BPS),
            custody: 'none' as const,
          },
          wrappedSol: null,
          estimatedTotalReceiveLamports: null,
          estimatedTotalReceiveSol: null,
          positions: [] as UnwindPositionPreview[],
        }

    const hotTokens = nativeLamports > BUY_MIN_LAMPORTS ? catalog.hot(15) : []
    const actions: HoldingAction[] = rankActions({
      lamports: nativeLamports.toString(),
      tokens: holdingTokensForRanking,
      positions: enrichedPositions,
      hot: hotTokens,
    })

    const dasByMintObj: Record<string, XrayTokenMeta> = {}
    for (const [mint, meta] of dasResult.byMint.entries()) {
      if (mint !== SOL_MINT) dasByMintObj[mint] = meta
    }

    const totalSolLamports = nativeLamports + wrappedSolLamports
    const finishedAt = now()

    return {
      status: 200,
      body: {
        owner: input.owner,
        sol: {
          lamports: nativeLamports.toString(),
          ui: uiText(nativeLamports, 9),
          wrappedLamports: wrappedSolLamports.toString(),
          wrappedUi: uiText(wrappedSolLamports, 9),
          totalLamports: totalSolLamports.toString(),
          totalUi: uiText(totalSolLamports, 9),
        },
        tokens: enrichedTokens,
        positions: {
          activeCount: activeRawPositions.length,
          totalScannedCount: matchingPositions.length,
          emptyFilteredCount,
          status: positionStatus,
          positions: enrichedPositions,
          errors: sanitizedVenueErrors,
          ...('error' in parsedPositions && parsedPositions.error ? { error: parsedPositions.error } : {}),
        },
        dexCoverage: {
          indexedDexCount: solanaProgramIds.length,
          indexedVenues: INDEXED_VENUES,
          activePositionVenues: [...new Set(enrichedPositions.map(p => p.venue))],
          composerProgramId,
          composerFeeBps: Number(FEE_BPS),
        },
        das: {
          enabled: input.includeDas,
          status: dasResult.status,
          queriedMints: dasResult.queriedMints,
          resolvedCount: Object.keys(dasByMintObj).length,
          byMint: dasByMintObj,
          ...(dasResult.error ? { error: dasResult.error } : {}),
        },
        unwindPreview,
        actions,
        meta: {
          slot,
          generatedAt: finishedAt,
          latencyMs: Math.max(0, finishedAt - startedAt),
          priceUsdcMicro: 300,
        },
      },
    }
  } catch (err: unknown) {
    if (err instanceof ValidationError) {
      return {
        status: err.status,
        body: { error: err.message, code: err.code },
      }
    }
    if (err instanceof UpstreamError) {
      return {
        status: err.status,
        body: { error: err.message, code: err.code },
      }
    }
    return {
      status: 503,
      body: {
        error: 'Holdings X-ray is temporarily unavailable; retry shortly',
        code: 'HOLDINGS_XRAY_UNAVAILABLE',
      },
    }
  }
}

export const holdingsXrayEndpoint: X402EndpointSpec = {
  id: 'holdings-xray',
  path: '/api/x402/holdings/xray',
  method: 'POST',
  priceUsdcMicro: 300,
  summary: 'Inspect Solana wallet holdings, LP positions, and unwind',
  description:
    'Instant Solana wallet X-ray returning native SOL and SPL/Token-2022 balances, active LP positions across 37 FTL-indexed Solana DEXs, DAS token metadata enrichment, and a bounded unwind preview (remove-liquidity intents, optional live quotes, and 1 bp lp-zap v4 atomic composer eligibility).',
  tags: ['solana', 'holdings', 'lp-positions', 'das', 'unwind', 'x402'],
  inputExample: {
    owner: 'DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy',
    includeDas: true,
    includeUnwindPreview: true,
    quoteUnwind: true,
    maxUnwindSteps: 8,
    slippageBps: 100,
  },
  outputExample: {
    owner: 'DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy',
    sol: {
      lamports: '1500000000',
      ui: '1.5',
      wrappedLamports: '300000000',
      wrappedUi: '0.3',
      totalLamports: '1800000000',
      totalUi: '1.8',
    },
    tokens: [
      {
        account: 'GhFJh9xhWQULf6W1WJLNTViiTWEs4wAj3FevZ616wxL2',
        mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        amount: '25000000',
        uiAmount: '25',
        decimals: 6,
        program: 'token',
        wrappedSol: false,
        metadata: {
          mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
          symbol: 'USDC',
          name: 'USD Coin',
          image: null,
          decimals: 6,
          tokenProgram: 'token',
          source: 'das',
        },
        poolsCount: 2,
        fundedPoolsCount: 2,
        venues: ['orca', 'raydium-cpmm'],
        pools: [],
      },
    ],
    positions: {
      activeCount: 1,
      totalScannedCount: 1,
      emptyFilteredCount: 0,
      status: 'ok',
      positions: [
        {
          venue: 'orca',
          venueLabel: 'Orca',
          pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
          position: '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP',
          mintA: 'So11111111111111111111111111111111111111112',
          mintB: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
          liquidity: '5000',
          poolKind: 'concentrated',
          indexedDex: true,
          tokenA: {
            mint: 'So11111111111111111111111111111111111111112',
            symbol: 'SOL',
            name: 'Solana',
            image: null,
            decimals: 9,
            tokenProgram: 'token',
            source: 'native',
          },
          tokenB: {
            mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
            symbol: 'USDC',
            name: 'USD Coin',
            image: null,
            decimals: 6,
            tokenProgram: 'token',
            source: 'das',
          },
        },
      ],
      errors: [],
    },
    dexCoverage: {
      indexedDexCount: 37,
      indexedVenues: ['meteora-dlmm', 'orca', 'pumpswap', 'raydium-clmm', 'raydium-cpmm'],
      activePositionVenues: ['orca'],
      composerProgramId: 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ',
      composerFeeBps: 1,
    },
    das: {
      enabled: true,
      status: 'ok',
      queriedMints: 1,
      resolvedCount: 1,
      byMint: {},
    },
    unwindPreview: {
      enabled: true,
      maxSteps: 8,
      slippageBps: 100,
      totalActivePositions: 1,
      previewedCount: 1,
      truncated: false,
      composer: {
        programId: 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ',
        feeBps: 1,
        custody: 'none',
      },
      wrappedSol: {
        hasWrappedSol: true,
        lamports: '300000000',
        ui: '0.3',
        recommendedEndpoint: '/api/solana/wrap/unwrap',
      },
      estimatedTotalReceiveLamports: '1050000000',
      estimatedTotalReceiveSol: '1.05',
      positions: [],
    },
    actions: [],
    meta: {
      slot: 320000000,
      generatedAt: 1765606000000,
      latencyMs: 42,
      priceUsdcMicro: 300,
    },
  },
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['owner'],
    properties: {
      owner: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Solana wallet public key (base58, 32 bytes decoded).',
      },
      includeDas: {
        type: 'boolean',
        default: true,
        description: 'Enrich held and LP token mints via DAS getAssetBatch/getAsset.',
      },
      includeUnwindPreview: {
        type: 'boolean',
        default: true,
        description: 'Compute bounded LP unwind plans and lp-zap v4 atomic composer preview.',
      },
      quoteUnwind: {
        type: 'boolean',
        default: true,
        description: 'Request live router remove+swap quotes for unwind preview when available.',
      },
      mints: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional filter restricting X-ray output to up to 8 Solana token mints.',
      },
      venues: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string', minLength: 2, maxLength: 48 },
        description: 'Optional filter restricting LP positions to up to 8 Solana DEX venue slugs.',
      },
      maxUnwindSteps: {
        type: 'integer',
        minimum: 1,
        maximum: 8,
        default: 8,
        description: 'Maximum number of active LP positions included in unwindPreview (1..8).',
      },
      slippageBps: {
        type: 'integer',
        minimum: 1,
        maximum: 5000,
        default: 100,
        description: 'Slippage tolerance in basis points for unwind intents and quotes (1..5000).',
      },
      maxTokens: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 50,
        description: 'Maximum number of non-zero token accounts returned (1..50).',
      },
      maxPositions: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        default: 20,
        description: 'Maximum number of active LP positions returned (1..20).',
      },
    },
  },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: ['owner', 'sol', 'tokens', 'positions', 'dexCoverage', 'das', 'unwindPreview', 'actions', 'meta'],
    properties: {
      owner: { type: 'string' },
      sol: {
        type: 'object',
        required: ['lamports', 'ui', 'wrappedLamports', 'wrappedUi', 'totalLamports', 'totalUi'],
        properties: {
          lamports: { type: 'string' },
          ui: { type: 'string' },
          wrappedLamports: { type: 'string' },
          wrappedUi: { type: 'string' },
          totalLamports: { type: 'string' },
          totalUi: { type: 'string' },
        },
      },
      tokens: { type: 'array' },
      positions: {
        type: 'object',
        required: ['activeCount', 'totalScannedCount', 'emptyFilteredCount', 'status', 'positions', 'errors'],
        properties: {
          activeCount: { type: 'integer' },
          totalScannedCount: { type: 'integer' },
          emptyFilteredCount: { type: 'integer' },
          status: { type: 'string', enum: ['ok', 'partial', 'unavailable'] },
          positions: { type: 'array' },
          errors: { type: 'array' },
          error: { type: 'string' },
        },
      },
      dexCoverage: {
        type: 'object',
        required: ['indexedDexCount', 'indexedVenues', 'activePositionVenues', 'composerProgramId', 'composerFeeBps'],
        properties: {
          indexedDexCount: { type: 'integer' },
          indexedVenues: { type: 'array', items: { type: 'string' } },
          activePositionVenues: { type: 'array', items: { type: 'string' } },
          composerProgramId: { type: 'string' },
          composerFeeBps: { type: 'integer' },
        },
      },
      das: {
        type: 'object',
        required: ['enabled', 'status', 'queriedMints', 'resolvedCount', 'byMint'],
        properties: {
          enabled: { type: 'boolean' },
          status: { type: 'string', enum: ['ok', 'partial', 'skipped', 'unavailable'] },
          queriedMints: { type: 'integer' },
          resolvedCount: { type: 'integer' },
          byMint: { type: 'object' },
          error: { type: 'string' },
        },
      },
      unwindPreview: {
        type: 'object',
        required: [
          'enabled',
          'maxSteps',
          'slippageBps',
          'totalActivePositions',
          'previewedCount',
          'truncated',
          'composer',
          'wrappedSol',
          'estimatedTotalReceiveLamports',
          'estimatedTotalReceiveSol',
          'positions',
        ],
        properties: {
          enabled: { type: 'boolean' },
          maxSteps: { type: 'integer' },
          slippageBps: { type: 'integer' },
          totalActivePositions: { type: 'integer' },
          previewedCount: { type: 'integer' },
          truncated: { type: 'boolean' },
          composer: { type: 'object' },
          wrappedSol: { type: ['object', 'null'] },
          estimatedTotalReceiveLamports: { type: ['string', 'null'] },
          estimatedTotalReceiveSol: { type: ['string', 'null'] },
          positions: { type: 'array' },
        },
      },
      actions: { type: 'array' },
      meta: {
        type: 'object',
        required: ['slot', 'generatedAt', 'latencyMs', 'priceUsdcMicro'],
        properties: {
          slot: { type: ['integer', 'null'] },
          generatedAt: { type: 'integer' },
          latencyMs: { type: 'integer' },
          priceUsdcMicro: { type: 'integer' },
        },
      },
    },
  },
  handler: handleHoldingsXray,
}

export const endpoint = holdingsXrayEndpoint
export default holdingsXrayEndpoint
