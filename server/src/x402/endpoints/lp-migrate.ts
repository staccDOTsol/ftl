// Specialized x402 v2 endpoint: POST /api/x402/lp-zap/migrate ($0.0010 / 1000 micro-USDC)
// Cross-venue atomic Solana LP migration planner & composer across FTL's 37 indexed DEXs:
// pulls liquidity from Venue A, optionally swaps to match Venue B's token ratio, and deposits
// into Venue B in one atomic unsigned transaction through mainnet lp-zap v4 (ETZVHjJs..., 1 bp).

import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import {
  BPS_DENOMINATOR,
  ComposeError,
  FEE_BPS,
  FEE_RECIPIENT,
  LIMITS,
  LP_ZAP_DECLARED_PROGRAM_ID,
  buildComposedTransaction,
  composeInstructions,
  composeZap,
  composerFee,
  type ComposeCheckInput,
  type ComposeStepInput,
  type PatchMode,
  type ZapComposeStep,
} from '../../solana/compose.ts'
import { locateU64 } from '../../solana/direct-adapter.ts'
import { parsePositions, type HoldingPosition } from '../../solana/holdings.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import {
  POOL_STATS_VENUES,
  fetchPoolStats,
  isPoolStatsVenue,
  type PoolStats,
  type PoolStatsVenue,
} from '../../solana/pool-stats.ts'
import { specs as programSpecs, venueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'
import {
  SOL_MINT,
  addParameters,
  classifyPool,
  instructionsOf,
  removeIntent,
  resolvePosition,
  routingVenue,
  venueLabel,
  type PoolKind,
  type RawInstruction,
} from '../../solana/zap.ts'
import {
  WSOL_MINT,
  mintTokenProgram,
  proveVenueAdd,
  proveVenueSwap,
  u32Ratio,
  type AddPatch,
} from '../../solana/zap-compose.ts'
import { config } from '../../config.ts'

// ---- x402 endpoint descriptor types (self-contained, compatible with ../types.ts) ----

export interface X402RouterBridge {
  quote: (q: URLSearchParams) => Promise<any>
  buildSwap: (body: any) => Promise<any>
  liquidityQuote: (intent: unknown) => Promise<any>
  liquidityBuild: (intent: unknown) => Promise<any>
  liquidityPositions: (params: { owner: string; venue?: string; pool?: string }) => Promise<unknown>
}

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  payment?: Record<string, unknown>
  services?: Record<string, unknown>
  rpcUrl?: string
  fetch?: typeof fetch
  composerProgramId?: string
  router?: X402RouterBridge
  poolStats?: (venue: PoolStatsVenue, pool: string) => Promise<PoolStats>
  rpc?: (method: string, params: unknown[]) => Promise<any>
  now?: () => number
  payer?: string
  bypassTag?: string
  headers?: Record<string, string | string[] | undefined>
  [key: string]: unknown
}

function resolveService<T>(ctx: X402HandlerContext, key: string): T | undefined {
  const fromServices = ctx.services && typeof ctx.services === 'object' ? (ctx.services as Record<string, unknown>)[key] : undefined
  const direct = (ctx as Record<string, unknown>)[key]
  return (fromServices !== undefined ? fromServices : direct) as T | undefined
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

// ---- constants & venue registry (all 37 FTL Solana DEXs) ----

export const LP_MIGRATE_PRICE_USDC_MICRO = 1000
export const LP_MIGRATE_PATH = '/api/x402/lp-zap/migrate'
export const MAX_CUSTOM_STEPS = LIMITS.steps // 8
const MAX_TARGET_PARAMS = 12
const MAX_PARAM_STRING_LEN = 64
const MIN_CU_LIMIT = 100_000
const MAX_CU_LIMIT = 1_400_000
const DEFAULT_CU_LIMIT = 1_000_000
const MAX_RPC_RESPONSE_BYTES = 4_000_000
const U64_MAX = (1n << 64n) - 1n
const I64_MAX = (1n << 63n) - 1n
const U32_MAX = 0xffff_ffff
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const OUTER_AUX_PROGRAMS = new Set<string>([
  SystemProgram.programId.toBase58(),
  TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(),
  ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
])
const COMPUTE_BUDGET_PROGRAM_ID = ComputeBudgetProgram.programId.toBase58()

const VENUE_TO_PROGRAMS = new Map<string, string[]>()
for (const [programId, rawVenue] of venueOf.entries()) {
  const canonical = routingVenue(rawVenue)
  const list = VENUE_TO_PROGRAMS.get(canonical) ?? []
  if (!list.includes(programId)) list.push(programId)
  VENUE_TO_PROGRAMS.set(canonical, list)
  if (rawVenue !== canonical) {
    const aliasList = VENUE_TO_PROGRAMS.get(rawVenue) ?? []
    if (!aliasList.includes(programId)) aliasList.push(programId)
    VENUE_TO_PROGRAMS.set(rawVenue, aliasList)
  }
}

export const SUPPORTED_MIGRATION_VENUES: readonly string[] = Object.freeze(
  [...new Set([...Array.from(venueOf.values()).map(routingVenue), ...POOL_STATS_VENUES])].sort(),
)
export const NATIVE_LIQUIDITY_VENUES: readonly PoolStatsVenue[] = Object.freeze([...POOL_STATS_VENUES])
const SUPPORTED_VENUE_SET = new Set<string>(SUPPORTED_MIGRATION_VENUES)

// ---- structured validation & error hygiene ----

export class MigrateValidationError extends Error {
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

const isPlainObject = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype

const isNonNegIntegerString = (v: unknown): v is string =>
  typeof v === 'string' && /^(0|[1-9][0-9]{0,20})$/.test(v)

const isPosU64String = (v: unknown): v is string =>
  typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v) && BigInt(v) <= U64_MAX

export function sanitizeErrorMessage(raw: unknown, fallback = 'LP migration request failed'): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  const firstLine = raw.split(/\r?\n/)[0] ?? ''
  const cleaned = firstLine
    .replace(/https?:\/\/[^\s'"]+/gi, '[upstream]')
    .replace(/wss?:\/\/[^\s'"]+/gi, '[upstream]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[host]')
    .trim()
  if (!cleaned) return fallback
  return cleaned.slice(0, 240)
}

function forbiddenComposerSet(composerProgramId: string): Set<string> {
  return new Set<string>([LP_ZAP_DECLARED_PROGRAM_ID, composerProgramId])
}

function assertNotSelfCompose(pubkey: string, field: string, forbidden: Set<string>): void {
  if (forbidden.has(pubkey)) {
    throw new MigrateValidationError(
      400,
      'SELF_COMPOSE_FORBIDDEN',
      `Self-compose of lp-zap program (${LP_ZAP_DECLARED_PROGRAM_ID}) is forbidden in ${field}`,
      { field },
    )
  }
}

function assertPubkey(v: unknown, field: string, forbidden: Set<string>): string {
  if (!validPublicKey(v)) {
    throw new MigrateValidationError(400, 'INVALID_PUBKEY', `${field} must be a valid Solana base58 public key`, { field })
  }
  assertNotSelfCompose(v, field, forbidden)
  return v
}

function assertVenue(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim() || v.length > 48) {
    throw new MigrateValidationError(400, 'UNSUPPORTED_VENUE', `${field} must be one of FTL's ${SUPPORTED_MIGRATION_VENUES.length} supported Solana DEX venues`, {
      field,
      supportedVenueCount: SUPPORTED_MIGRATION_VENUES.length,
    })
  }
  const normalized = routingVenue(v.trim().toLowerCase())
  if (!SUPPORTED_VENUE_SET.has(normalized)) {
    throw new MigrateValidationError(400, 'UNSUPPORTED_VENUE', `Unsupported Solana DEX venue "${v.trim().slice(0, 32)}" in ${field}`, {
      field,
      supportedVenueCount: SUPPORTED_MIGRATION_VENUES.length,
      nativeLiquidityVenues: NATIVE_LIQUIDITY_VENUES,
    })
  }
  return normalized
}

function parseStrictBase64(v: unknown, field: string, maxBytes: number): Buffer {
  if (typeof v !== 'string') {
    throw new MigrateValidationError(400, 'INVALID_INSTRUCTION_DATA', `${field} must be a base64 string`, { field })
  }
  if (v.length === 0) return Buffer.alloc(0)
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4 + 4
  if (v.length > maxEncodedLen || !BASE64_RE.test(v)) {
    throw new MigrateValidationError(400, 'INVALID_INSTRUCTION_DATA', `${field} must be valid base64 within ${maxBytes} bytes`, { field })
  }
  const buf = Buffer.from(v, 'base64')
  if (buf.length > maxBytes || buf.toString('base64') !== v) {
    throw new MigrateValidationError(400, 'INVALID_INSTRUCTION_DATA', `${field} must be canonical base64 within ${maxBytes} bytes`, { field })
  }
  return buf
}

// ---- validated request types ----

export interface CustomMigratePatch {
  dataOffset: number
  watch: string
  fromStep: number
  mode: PatchMode
  num: number
  den: number
  sub: bigint
}

export interface CustomMigrateFee {
  watch: string
  mint: string
  tokenProgram: string
}

export interface CustomMigrateStep {
  stage: 'withdraw' | 'rebalance' | 'deposit'
  programId: string
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]
  data: Buffer
  patches: CustomMigratePatch[]
  fee: CustomMigrateFee | null
}

export interface ValidatedMigrateRequest {
  owner: string
  mintA: string
  mintB: string
  source: {
    venue: string
    pool: string
    position?: string
    liquidity?: string
    removeBps: number
  }
  target: {
    venue: string
    pool: string
    rangeWidthPct?: number
    binCount?: number
    parameters: Record<string, string | number | boolean>
  }
  slippageBps: number
  rebalanceSwap: boolean
  transactionVersion: '0' | '1'
  computeUnitLimit: number
  simulate: boolean
  minOutA?: bigint
  minOutB?: bigint
  steps?: CustomMigrateStep[]
}

export function validateMigrateRequest(body: unknown, composerProgramId: string = LP_ZAP_DECLARED_PROGRAM_ID): ValidatedMigrateRequest {
  if (!isPlainObject(body)) {
    throw new MigrateValidationError(400, 'INVALID_REQUEST', 'Request body must be a JSON object')
  }
  const forbidden = forbiddenComposerSet(composerProgramId)

  const owner = assertPubkey(body.owner, 'owner', forbidden)
  const mintA = assertPubkey(body.mintA, 'mintA', forbidden)
  const mintB = body.mintB === undefined ? SOL_MINT : assertPubkey(body.mintB, 'mintB', forbidden)
  if (mintA === mintB) {
    throw new MigrateValidationError(400, 'INVALID_PAIR', 'mintA and mintB must be distinct Solana mints')
  }

  if (!isPlainObject(body.source)) {
    throw new MigrateValidationError(400, 'INVALID_SOURCE', 'source must be an object with venue and pool')
  }
  const sourceVenue = assertVenue(body.source.venue, 'source.venue')
  const sourcePool = assertPubkey(body.source.pool, 'source.pool', forbidden)
  const sourcePosition = body.source.position === undefined
    ? undefined
    : assertPubkey(body.source.position, 'source.position', forbidden)
  let sourceLiquidity: string | undefined
  if (body.source.liquidity !== undefined) {
    if (!isPosU64String(body.source.liquidity)) {
      throw new MigrateValidationError(400, 'INVALID_LIQUIDITY', 'source.liquidity must be a positive u64 integer string')
    }
    sourceLiquidity = body.source.liquidity
  }
  const removeBps = body.source.removeBps === undefined ? 10_000 : body.source.removeBps
  if (!Number.isInteger(removeBps) || removeBps < 1 || removeBps > 10_000) {
    throw new MigrateValidationError(400, 'INVALID_REMOVE_BPS', 'source.removeBps must be an integer between 1 and 10000')
  }

  if (!isPlainObject(body.target)) {
    throw new MigrateValidationError(400, 'INVALID_TARGET', 'target must be an object with venue and pool')
  }
  const targetVenue = assertVenue(body.target.venue, 'target.venue')
  const targetPool = assertPubkey(body.target.pool, 'target.pool', forbidden)

  if (sourceVenue === targetVenue && sourcePool === targetPool) {
    throw new MigrateValidationError(
      400,
      'SAME_POOL_MIGRATION',
      'source and target refer to the same venue and pool; use /api/x402/lp-zap/rebalance for same-pool rebalancing',
    )
  }

  let rangeWidthPct: number | undefined
  if (body.target.rangeWidthPct !== undefined) {
    if (typeof body.target.rangeWidthPct !== 'number' || !Number.isFinite(body.target.rangeWidthPct) || body.target.rangeWidthPct < 1 || body.target.rangeWidthPct > 1000) {
      throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', 'target.rangeWidthPct must be a finite number between 1 and 1000')
    }
    rangeWidthPct = body.target.rangeWidthPct
  }

  let binCount: number | undefined
  if (body.target.binCount !== undefined) {
    if (!Number.isInteger(body.target.binCount) || body.target.binCount < 1 || body.target.binCount > 70) {
      throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', 'target.binCount must be an integer between 1 and 70')
    }
    binCount = body.target.binCount
  }

  const targetParameters: Record<string, string | number | boolean> = {}
  if (body.target.parameters !== undefined) {
    if (!isPlainObject(body.target.parameters)) {
      throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', 'target.parameters must be a plain object')
    }
    const keys = Object.keys(body.target.parameters)
    if (keys.length > MAX_TARGET_PARAMS) {
      throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', `target.parameters may contain at most ${MAX_TARGET_PARAMS} entries`)
    }
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k) || !/^[A-Za-z0-9_]{1,40}$/.test(k)) {
        throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', `Invalid parameter key in target.parameters`)
      }
      const val = body.target.parameters[k]
      if (typeof val === 'string') {
        if (val.length > MAX_PARAM_STRING_LEN) {
          throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', `target.parameters.${k} exceeds ${MAX_PARAM_STRING_LEN} chars`)
        }
        targetParameters[k] = val
      } else if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
          throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', `target.parameters.${k} must be finite`)
        }
        targetParameters[k] = val
      } else if (typeof val === 'boolean') {
        targetParameters[k] = val
      } else {
        throw new MigrateValidationError(400, 'INVALID_TARGET_PARAMS', `target.parameters.${k} must be string, number, or boolean`)
      }
    }
  }

  const slippageBps = body.slippageBps === undefined ? 100 : body.slippageBps
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 1000) {
    throw new MigrateValidationError(400, 'INVALID_SLIPPAGE', 'slippageBps must be an integer between 0 and 1000')
  }

  const rebalanceSwap = body.rebalanceSwap === undefined ? true : body.rebalanceSwap
  if (typeof rebalanceSwap !== 'boolean') {
    throw new MigrateValidationError(400, 'INVALID_REQUEST', 'rebalanceSwap must be a boolean')
  }

  const transactionVersion = body.transactionVersion === undefined ? '0' : String(body.transactionVersion)
  if (transactionVersion !== '0' && transactionVersion !== '1') {
    throw new MigrateValidationError(400, 'INVALID_TX_VERSION', 'transactionVersion must be "0" or "1"')
  }

  const computeUnitLimit = body.computeUnitLimit === undefined ? DEFAULT_CU_LIMIT : body.computeUnitLimit
  if (!Number.isInteger(computeUnitLimit) || computeUnitLimit < MIN_CU_LIMIT || computeUnitLimit > MAX_CU_LIMIT) {
    throw new MigrateValidationError(400, 'INVALID_CU_LIMIT', `computeUnitLimit must be an integer between ${MIN_CU_LIMIT} and ${MAX_CU_LIMIT}`)
  }

  const simulate = body.simulate === undefined ? true : body.simulate
  if (typeof simulate !== 'boolean') {
    throw new MigrateValidationError(400, 'INVALID_REQUEST', 'simulate must be a boolean')
  }

  const parseCheckBound = (val: unknown, field: string): bigint | undefined => {
    if (val === undefined) return undefined
    if (!isNonNegIntegerString(val)) {
      throw new MigrateValidationError(400, 'INVALID_CHECK_BOUND', `${field} must be a non-negative integer string`, { field })
    }
    const n = BigInt(val)
    if (n > I64_MAX) {
      throw new MigrateValidationError(400, 'INVALID_CHECK_BOUND', `${field} exceeds i64 max`, { field })
    }
    return n
  }
  const minOutA = parseCheckBound(body.minOutA, 'minOutA')
  const minOutB = parseCheckBound(body.minOutB, 'minOutB')

  let steps: CustomMigrateStep[] | undefined
  if (body.steps !== undefined) {
    if (!Array.isArray(body.steps)) {
      throw new MigrateValidationError(400, 'INVALID_STEPS', 'steps must be an array of 1 to 8 instructions')
    }
    if (body.steps.length === 0) {
      throw new MigrateValidationError(400, 'INVALID_STEPS', 'steps must contain at least 1 instruction')
    }
    if (body.steps.length > MAX_CUSTOM_STEPS) {
      throw new MigrateValidationError(
        400,
        'STEP_LIMIT_EXCEEDED',
        `steps exceeds the lp-zap composer maximum of ${MAX_CUSTOM_STEPS} steps`,
        { maxSteps: MAX_CUSTOM_STEPS, received: body.steps.length },
      )
    }
    steps = body.steps.map((rawStep, idx) => {
      if (!isPlainObject(rawStep)) {
        throw new MigrateValidationError(400, 'INVALID_STEPS', `steps[${idx}] must be an object`)
      }
      const stageRaw = rawStep.stage ?? (idx === 0 ? 'withdraw' : idx === body.steps.length - 1 ? 'deposit' : 'rebalance')
      if (stageRaw !== 'withdraw' && stageRaw !== 'rebalance' && stageRaw !== 'deposit') {
        throw new MigrateValidationError(400, 'INVALID_STEPS', `steps[${idx}].stage must be withdraw, rebalance, or deposit`)
      }
      const programId = assertPubkey(rawStep.programId, `steps[${idx}].programId`, forbidden)
      if (!Array.isArray(rawStep.keys)) {
        throw new MigrateValidationError(400, 'INVALID_STEPS', `steps[${idx}].keys must be an array`)
      }
      if (rawStep.keys.length > LIMITS.stepAccounts) {
        throw new MigrateValidationError(400, 'ACCOUNT_LIMIT_EXCEEDED', `steps[${idx}].keys exceeds maximum of ${LIMITS.stepAccounts} accounts`)
      }
      const keys = rawStep.keys.map((k: unknown, ki: number) => {
        if (!isPlainObject(k)) {
          throw new MigrateValidationError(400, 'INVALID_STEPS', `steps[${idx}].keys[${ki}] must be an object`)
        }
        const pubkey = assertPubkey(k.pubkey, `steps[${idx}].keys[${ki}].pubkey`, forbidden)
        const isSigner = Boolean(k.isSigner)
        const isWritable = Boolean(k.isWritable)
        if (isSigner && pubkey !== owner) {
          throw new MigrateValidationError(400, 'FOREIGN_SIGNER_FORBIDDEN', `steps[${idx}].keys[${ki}] requires a signer other than owner`)
        }
        return { pubkey, isSigner, isWritable }
      })
      const data = parseStrictBase64(rawStep.data, `steps[${idx}].data`, LIMITS.stepData)

      const patches: CustomMigratePatch[] = []
      if (rawStep.patches !== undefined) {
        if (!Array.isArray(rawStep.patches)) {
          throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches must be an array`)
        }
        if (rawStep.patches.length > LIMITS.patches) {
          throw new MigrateValidationError(400, 'PATCH_LIMIT_EXCEEDED', `steps[${idx}].patches exceeds maximum of ${LIMITS.patches}`)
        }
        for (let pi = 0; pi < rawStep.patches.length; pi++) {
          const p = rawStep.patches[pi]
          if (!isPlainObject(p)) {
            throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}] must be an object`)
          }
          const dataOffset = p.dataOffset
          if (!Number.isInteger(dataOffset) || dataOffset < 0 || dataOffset + 8 > data.length) {
            throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}].dataOffset lies outside step data`)
          }
          const watch = assertPubkey(p.watch, `steps[${idx}].patches[${pi}].watch`, forbidden)
          const fromStep = p.fromStep
          if (!Number.isInteger(fromStep) || fromStep < 0 || fromStep >= idx) {
            throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}].fromStep must reference an earlier step (< ${idx})`)
          }
          const mode = p.mode === undefined ? 0 : p.mode
          if (mode !== 0 && mode !== 1 && mode !== 2 && mode !== 3) {
            throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}].mode must be 0, 1, 2, or 3`)
          }
          const num = p.num === undefined ? 0 : p.num
          const den = p.den === undefined ? 0 : p.den
          if (!Number.isInteger(num) || num < 0 || num > U32_MAX || !Number.isInteger(den) || den < 0 || den > U32_MAX) {
            throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}].num/den must be u32 integers`)
          }
          if ((mode === 1 || mode === 2) && den === 0) {
            throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}].den must be non-zero for scaled patch modes`)
          }
          let sub = 0n
          if (p.sub !== undefined) {
            if (!isNonNegIntegerString(String(p.sub)) || BigInt(String(p.sub)) > U64_MAX) {
              throw new MigrateValidationError(400, 'INVALID_PATCH', `steps[${idx}].patches[${pi}].sub must be a u64 integer string`)
            }
            sub = BigInt(String(p.sub))
          }
          patches.push({ dataOffset, watch, fromStep, mode: mode as PatchMode, num, den, sub })
        }
      }

      let fee: CustomMigrateFee | null = null
      if (rawStep.fee !== undefined && rawStep.fee !== null) {
        if (!isPlainObject(rawStep.fee)) {
          throw new MigrateValidationError(400, 'INVALID_FEE', `steps[${idx}].fee must be an object or null`)
        }
        const watch = assertPubkey(rawStep.fee.watch, `steps[${idx}].fee.watch`, forbidden)
        const mint = assertPubkey(rawStep.fee.mint, `steps[${idx}].fee.mint`, forbidden)
        const tokenProgram = rawStep.fee.tokenProgram === undefined
          ? TOKEN_PROGRAM_ID.toBase58()
          : assertPubkey(rawStep.fee.tokenProgram, `steps[${idx}].fee.tokenProgram`, forbidden)
        if (tokenProgram !== TOKEN_PROGRAM_ID.toBase58() && tokenProgram !== TOKEN_2022_PROGRAM_ID.toBase58()) {
          throw new MigrateValidationError(400, 'INVALID_FEE', `steps[${idx}].fee.tokenProgram must be SPL Token or Token-2022`)
        }
        fee = { watch, mint, tokenProgram }
      }

      return { stage: stageRaw, programId, keys, data, patches, fee }
    })
  }

  return {
    owner,
    mintA,
    mintB,
    source: {
      venue: sourceVenue,
      pool: sourcePool,
      ...(sourcePosition ? { position: sourcePosition } : {}),
      ...(sourceLiquidity ? { liquidity: sourceLiquidity } : {}),
      removeBps,
    },
    target: {
      venue: targetVenue,
      pool: targetPool,
      ...(rangeWidthPct !== undefined ? { rangeWidthPct } : {}),
      ...(binCount !== undefined ? { binCount } : {}),
      parameters: targetParameters,
    },
    slippageBps,
    rebalanceSwap,
    transactionVersion: transactionVersion as '0' | '1',
    computeUnitLimit,
    simulate,
    ...(minOutA !== undefined ? { minOutA } : {}),
    ...(minOutB !== undefined ? { minOutB } : {}),
    ...(steps ? { steps } : {}),
  }
}

// ---- cross-pair deposit proof & migration composer assembly ----

const dropBudget = (ixs: RawInstruction[]) => ixs.filter(ix => ix.programId !== COMPUTE_BUDGET_PROGRAM_ID)

const deriveAta = (owner: string, mint: string, tokenProgram: string): string =>
  getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    false,
    new PublicKey(tokenProgram),
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58()

function assertNoSelfComposeInstructions(ixs: RawInstruction[], forbidden: Set<string>, label: string): void {
  for (const ix of ixs) {
    assertNotSelfCompose(ix.programId, `${label}.programId`, forbidden)
    for (const k of ix.keys) {
      assertNotSelfCompose(k.pubkey, `${label}.keys`, forbidden)
    }
  }
}

/** Proves deposit instruction patch offsets for any mintA/mintB pair.
 * Delegates to proveVenueAdd for standard SOL-paired pools, and runs the identical
 * deterministic byte-location proof for non-SOL pairs (e.g. USDC/token). */
export function proveCrossPairAdd(
  instructions: RawInstruction[],
  quote: any,
  mintA: string,
  mintB: string,
): { index: number; patches: AddPatch[] } | null {
  if (mintB === WSOL_MINT) return proveVenueAdd(instructions, quote, mintA)
  if (mintA === WSOL_MINT) return proveVenueAdd(instructions, quote, mintB)

  const debitOf = (mint: string) => (Array.isArray(quote?.amounts) ? quote.amounts : []).find(
    (a: any) => a && typeof a === 'object' && a.mint === mint && a.direction === 'debit' && isNonNegIntegerString(a.expectedRaw),
  )
  const primary = debitOf(mintA)
  const secondary = debitOf(mintB)
  if (!primary || BigInt(primary.expectedRaw) <= 0n) return null
  const expected = BigInt(primary.expectedRaw)
  const liquidity = isNonNegIntegerString(quote?.details?.liquidity) ? BigInt(quote.details.liquidity) : null
  const liquidityRatio = liquidity && liquidity > 0n ? u32Ratio(liquidity, expected) : null

  let found: { index: number; patches: AddPatch[] } | null = null
  for (let index = 0; index < instructions.length; index++) {
    const data = Buffer.from(instructions[index].data, 'base64')
    let patches: AddPatch[] | null = null
    if (liquidityRatio) {
      const liquidityOffset = locateU64(data, liquidity!)
      if (liquidityOffset === null) continue
      patches = [{ dataOffset: liquidityOffset, mode: 1, ...liquidityRatio }]
      if (isNonNegIntegerString(primary.limitRaw)) {
        const limitOffset = locateU64(data, BigInt(primary.limitRaw))
        if (limitOffset !== null && limitOffset !== liquidityOffset) {
          patches.push({ dataOffset: limitOffset, mode: 0 })
        }
      }
      if (secondary && isNonNegIntegerString(secondary.limitRaw)) {
        const secOffset = locateU64(data, BigInt(secondary.limitRaw))
        const ratio = u32Ratio(BigInt(secondary.limitRaw), expected)
        if (secOffset !== null && ratio && !patches.some(p => p.dataOffset === secOffset)) {
          patches.push({ dataOffset: secOffset, mode: 1, ...ratio })
        }
      }
    } else {
      const primaryOffset = locateU64(data, expected)
      if (primaryOffset === null) continue
      patches = [{ dataOffset: primaryOffset, mode: 0 }]
      if (secondary && isNonNegIntegerString(secondary.expectedRaw)) {
        const secOffset = locateU64(data, BigInt(secondary.expectedRaw))
        const ratio = u32Ratio(BigInt(secondary.expectedRaw), expected)
        if (secOffset !== null && ratio && secOffset !== primaryOffset) {
          patches.push({ dataOffset: secOffset, mode: 1, ...ratio })
        }
      }
    }
    if (found) return null
    found = { index, patches }
  }
  return found
}

export interface MigrationAssemblyInput {
  owner: string
  mintA: string
  mintB: string
  tokenProgramA: string
  tokenProgramB: string
  remove: { instructions: RawInstruction[] }
  rebalance?: {
    inputMint: string
    outputMint: string
    withdrawnInputAmount: bigint
    amountIn: bigint
    minOut: bigint
    instructions: RawInstruction[]
  } | null
  add: { instructions: RawInstruction[]; quote: any }
}

export interface AssembledMigration {
  steps: ZapComposeStep[]
  stages: ('withdraw' | 'rebalance' | 'deposit')[]
  feeMint: string
  anchorMint: string
}

/** Splits non-action instructions around an action into outer aux setup/cleanup
 * (only System/Token/Token-2022/ATA so unsignedV0/V1 allowlist stays airtight)
 * vs inner composed steps (e.g. CLMM open_position before increase_liquidity). */
function partitionAround(ixs: RawInstruction[], actionIdx: number): {
  outerSetup: RawInstruction[]
  innerPre: RawInstruction[]
  action: RawInstruction
  innerPost: RawInstruction[]
  outerCleanup: RawInstruction[]
} {
  const outerSetup: RawInstruction[] = []
  const innerPre: RawInstruction[] = []
  for (let i = 0; i < actionIdx; i++) {
    if (OUTER_AUX_PROGRAMS.has(ixs[i].programId)) outerSetup.push(ixs[i])
    else innerPre.push(ixs[i])
  }
  const innerPost: RawInstruction[] = []
  const outerCleanup: RawInstruction[] = []
  for (let i = actionIdx + 1; i < ixs.length; i++) {
    if (OUTER_AUX_PROGRAMS.has(ixs[i].programId)) outerCleanup.push(ixs[i])
    else innerPost.push(ixs[i])
  }
  return { outerSetup, innerPre, action: ixs[actionIdx], innerPost, outerCleanup }
}

/** Assemble a cross-venue LP migration (withdraw Venue A -> optional rebalance swap -> deposit Venue B)
 * into delta-patched lp-zap composer steps. Returns null if any offset cannot be proven or if total
 * composed steps exceed lp-zap's 8-step ceiling. */
export function assembleComposedMigration(input: MigrationAssemblyInput): AssembledMigration | null {
  const removeIxs = dropBudget(input.remove.instructions)
  const addIxs = dropBudget(input.add.instructions)
  if (!removeIxs.length || !addIxs.length) return null

  const anchorMint = input.mintA === WSOL_MINT ? input.mintB : input.mintA
  const anchorProgram = anchorMint === input.mintA ? input.tokenProgramA : input.tokenProgramB
  const anchorAta = deriveAta(input.owner, anchorMint, anchorProgram)

  const addProof = proveCrossPairAdd(addIxs, input.add.quote, input.mintA, input.mintB)
  if (!addProof) return null

  const removeOuterSetup: RawInstruction[] = []
  const removeInner: RawInstruction[] = []
  const removeOuterCleanup: RawInstruction[] = []
  let seenRemoveInner = false
  for (const ix of removeIxs) {
    if (OUTER_AUX_PROGRAMS.has(ix.programId)) {
      if (!seenRemoveInner) removeOuterSetup.push(ix)
      else removeOuterCleanup.push(ix)
    } else {
      seenRemoveInner = true
      removeInner.push(ix)
    }
  }
  if (!removeInner.length) {
    // Allow purely SPL/System test fixtures where remove has a single instruction
    removeInner.push(...removeIxs)
    removeOuterSetup.length = 0
    removeOuterCleanup.length = 0
  }

  const steps: ZapComposeStep[] = []
  const stages: ('withdraw' | 'rebalance' | 'deposit')[] = []
  let feeMint = anchorMint

  const hasRebalance = Boolean(input.rebalance)

  // Stage 1: Venue A withdraw steps
  removeInner.forEach((ix, idx) => {
    const isFirst = idx === 0
    const isLast = idx === removeInner.length - 1
    // When there is no rebalance swap and withdraw is a single inner action,
    // collect the standard 1 bp lp-zap composer fee on the anchor token delta.
    const chargeWithdrawFee = !hasRebalance && removeInner.length === 1
    steps.push({
      action: ix,
      ...(isFirst && removeOuterSetup.length ? { setup: removeOuterSetup } : {}),
      ...(isLast && removeOuterCleanup.length ? { cleanup: removeOuterCleanup } : {}),
      ...(chargeWithdrawFee ? { output: { account: anchorAta, mint: anchorMint, tokenProgram: anchorProgram } } : {}),
    })
    stages.push('withdraw')
  })

  // Stage 2: Optional rebalance swap step (patched from real withdrawal delta)
  if (input.rebalance) {
    const swapIxs = dropBudget(input.rebalance.instructions)
    const swapProof = proveVenueSwap(swapIxs, input.rebalance.amountIn, input.rebalance.minOut)
    if (!swapProof) return null
    const inRatio = u32Ratio(input.rebalance.amountIn, input.rebalance.withdrawnInputAmount)
    const minOutRatio = u32Ratio(input.rebalance.minOut, input.rebalance.withdrawnInputAmount)
    if (!inRatio || !minOutRatio) return null

    const inputProgram = input.rebalance.inputMint === input.mintA ? input.tokenProgramA : input.tokenProgramB
    const outputProgram = input.rebalance.outputMint === input.mintA ? input.tokenProgramA : input.tokenProgramB
    const inputAta = deriveAta(input.owner, input.rebalance.inputMint, inputProgram)
    const outputAta = deriveAta(input.owner, input.rebalance.outputMint, outputProgram)
    const part = partitionAround(swapIxs, swapProof.index)

    for (const pre of part.innerPre) {
      steps.push({ action: pre })
      stages.push('rebalance')
    }
    steps.push({
      action: part.action,
      ...(part.outerSetup.length ? { setup: part.outerSetup } : {}),
      ...(part.outerCleanup.length ? { cleanup: part.outerCleanup } : {}),
      amountFrom: [
        { dataOffset: swapProof.amountInOffset, account: inputAta, step: 0, mode: 1 as PatchMode, ...inRatio },
        { dataOffset: swapProof.minOutOffset, account: inputAta, step: 0, mode: 1 as PatchMode, ...minOutRatio },
      ],
      output: { account: outputAta, mint: input.rebalance.outputMint, tokenProgram: outputProgram },
    })
    stages.push('rebalance')
    for (const post of part.innerPost) {
      steps.push({ action: post })
      stages.push('rebalance')
    }
    feeMint = input.rebalance.outputMint
  }

  // Stage 3: Venue B deposit step (patched from cumulative delta since step 0)
  const addPart = partitionAround(addIxs, addProof.index)
  for (const pre of addPart.innerPre) {
    steps.push({ action: pre })
    stages.push('deposit')
  }
  steps.push({
    action: addPart.action,
    ...(addPart.outerSetup.length ? { setup: addPart.outerSetup } : {}),
    ...(addPart.outerCleanup.length ? { cleanup: addPart.outerCleanup } : {}),
    amountFrom: addProof.patches.map(patch => ({ ...patch, account: anchorAta, step: 0 })),
  })
  stages.push('deposit')
  for (const post of addPart.innerPost) {
    steps.push({ action: post })
    stages.push('deposit')
  }

  if (steps.length > LIMITS.steps) return null
  return { steps, stages, feeMint, anchorMint }
}

// ---- RPC & simulation helpers ----

function createRpcClient(ctx: X402HandlerContext) {
  const customRpc = resolveService<(method: string, params: unknown[]) => Promise<any>>(ctx, 'rpc')
  if (typeof customRpc === 'function') return customRpc
  const rpcUrl = resolveService<string>(ctx, 'rpcUrl') ?? config.solanaQuoteRpc
  const fetcher = resolveService<typeof fetch>(ctx, 'fetch') ?? solanaRpcFetch
  if (!rpcUrl) return null

  return async (method: string, params: unknown[]): Promise<any> => {
    const r = await fetcher(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!r.ok) throw new MigrateValidationError(503, 'RPC_UNAVAILABLE', `Solana RPC returned HTTP ${r.status}`)
    const reader = r.body?.getReader()
    if (!reader) throw new MigrateValidationError(502, 'RPC_INVALID', 'Solana RPC returned an empty response')
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_RPC_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new MigrateValidationError(502, 'RPC_INVALID', 'Solana RPC response exceeded size limit')
      }
      chunks.push(value)
    }
    let parsed: any
    try {
      parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
    } catch {
      throw new MigrateValidationError(502, 'RPC_INVALID', 'Solana RPC returned invalid JSON')
    }
    if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || parsed.error || !('result' in parsed)) {
      throw new MigrateValidationError(502, 'RPC_ERROR', 'Solana RPC request failed')
    }
    return parsed.result
  }
}

async function fetchBlockhash(
  rpc: ((method: string, params: unknown[]) => Promise<any>) | null,
  nowMs: () => number,
): Promise<{ blockhash: string; lastValidBlockHeight: number; builtAtMs: number; expiresAtMs: number }> {
  if (!rpc) {
    throw new MigrateValidationError(503, 'RPC_UNAVAILABLE', 'Solana RPC is not configured for transaction assembly')
  }
  const latest = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
  const value = latest?.value ?? latest
  const blockhash = value?.blockhash
  const height = Number(value?.lastValidBlockHeight ?? 0)
  if (typeof blockhash !== 'string' || !validPublicKey(blockhash) || !Number.isSafeInteger(height) || height < 1) {
    throw new MigrateValidationError(502, 'RPC_INVALID', 'Solana RPC returned an invalid recent blockhash')
  }
  const builtAtMs = nowMs()
  return { blockhash, lastValidBlockHeight: height, builtAtMs, expiresAtMs: builtAtMs + 60_000 }
}

async function simulateUnsignedTx(
  rpc: ((method: string, params: unknown[]) => Promise<any>) | null,
  txBase64: string,
): Promise<{
  attempted: boolean
  ok: boolean | null
  err: unknown
  unitsConsumed: number | null
  logsCount: number
  logs: string[]
}> {
  if (!rpc) {
    return { attempted: false, ok: null, err: null, unitsConsumed: null, logsCount: 0, logs: [] }
  }
  try {
    const res = await rpc('simulateTransaction', [
      txBase64,
      { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
    ])
    const value = res?.value ?? {}
    const logs = Array.isArray(value.logs)
      ? value.logs.slice(0, 32).map((l: unknown) => sanitizeErrorMessage(String(l), '').slice(0, 200))
      : []
    return {
      attempted: true,
      ok: value.err === null,
      err: value.err ?? null,
      unitsConsumed: typeof value.unitsConsumed === 'number' ? value.unitsConsumed : null,
      logsCount: Array.isArray(value.logs) ? value.logs.length : 0,
      logs,
    }
  } catch {
    return { attempted: true, ok: false, err: 'Simulation RPC temporarily unavailable', unitsConsumed: null, logsCount: 0, logs: [] }
  }
}

// ---- pool stats & venue metadata helpers ----

function venueProgramInfo(venue: string): { venue: string; label: string; programs: string[]; nativeLiquidityBuilder: boolean; knownInstructions: string[] } {
  const programs = VENUE_TO_PROGRAMS.get(venue) ?? []
  const knownInstructions: string[] = []
  for (const pid of programs) {
    const m = programSpecs.get(pid)
    if (!m) continue
    for (const spec of m.values()) {
      if ((spec.kind === 'liq_add' || spec.kind === 'liq_remove') && !knownInstructions.includes(spec.name)) {
        knownInstructions.push(spec.name)
      }
    }
  }
  return {
    venue,
    label: venueLabel(venue),
    programs,
    nativeLiquidityBuilder: isPoolStatsVenue(venue),
    knownInstructions: knownInstructions.slice(0, 12),
  }
}

async function fetchYieldComparison(
  req: ValidatedMigrateRequest,
  ctx: X402HandlerContext,
  nowMs: () => number,
): Promise<{
  sourceKind: PoolKind
  targetKind: PoolKind
  sourceStats: PoolStats | null
  targetStats: PoolStats | null
  aprDeltaPct: number | null
  feeRateDeltaBps: number | null
}> {
  const ctxPoolStats = resolveService<(venue: PoolStatsVenue, pool: string) => Promise<PoolStats>>(ctx, 'poolStats')
  const ctxFetch = resolveService<typeof fetch>(ctx, 'fetch')
  const statsFn = ctxPoolStats ?? (ctxFetch
    ? ((venue: PoolStatsVenue, pool: string) => fetchPoolStats(venue, pool, ctxFetch as any, { now: nowMs }))
    : null)

  const [srcRes, dstRes] = await Promise.allSettled([
    statsFn && isPoolStatsVenue(req.source.venue) ? statsFn(req.source.venue, req.source.pool) : Promise.resolve(null),
    statsFn && isPoolStatsVenue(req.target.venue) ? statsFn(req.target.venue, req.target.pool) : Promise.resolve(null),
  ])
  const sourceStats = srcRes.status === 'fulfilled' ? srcRes.value : null
  const targetStats = dstRes.status === 'fulfilled' ? dstRes.value : null
  const sourceKind = classifyPool(req.source.venue, sourceStats)
  const targetKind = classifyPool(req.target.venue, targetStats)
  const srcApr = sourceStats?.totalApr ?? sourceStats?.feeApr ?? null
  const dstApr = targetStats?.totalApr ?? targetStats?.feeApr ?? null
  const aprDeltaPct = srcApr !== null && dstApr !== null ? Number((dstApr - srcApr).toFixed(2)) : null
  const srcFee = sourceStats?.feeRateBps ?? null
  const dstFee = targetStats?.feeRateBps ?? null
  const feeRateDeltaBps = srcFee !== null && dstFee !== null ? Number((dstFee - srcFee).toFixed(2)) : null
  return { sourceKind, targetKind, sourceStats, targetStats, aprDeltaPct, feeRateDeltaBps }
}

function buildTargetAddParameters(req: ValidatedMigrateRequest): Record<string, string | number | boolean> {
  const base = addParameters(req.target.venue)
  const hasSol = req.mintA === SOL_MINT || req.mintB === SOL_MINT
  if (!hasSol) delete base.wrapSol
  const merged: Record<string, string | number | boolean> = { ...base, ...req.target.parameters }
  if (req.target.rangeWidthPct !== undefined) merged.rangeWidthPct = req.target.rangeWidthPct
  if (req.target.binCount !== undefined) merged.binCount = req.target.binCount
  return merged
}

function amountByMint(quote: any, mint: string, direction: 'credit' | 'debit'): bigint {
  const list = Array.isArray(quote?.amounts) ? quote.amounts : []
  const row = list.find((a: any) => a && typeof a === 'object' && a.mint === mint && a.direction === direction && isNonNegIntegerString(a.expectedRaw))
  return row ? BigInt(row.expectedRaw) : 0n
}

function buildChecks(
  owner: string,
  mintA: string,
  mintB: string,
  tokenProgramA: string,
  tokenProgramB: string,
  minOutA?: bigint,
  minOutB?: bigint,
): ComposeCheckInput[] {
  const checks: ComposeCheckInput[] = []
  if (minOutA !== undefined) {
    checks.push({ watch: new PublicKey(deriveAta(owner, mintA, tokenProgramA)), kind: 'min', bound: minOutA })
  }
  if (minOutB !== undefined) {
    checks.push({ watch: new PublicKey(deriveAta(owner, mintB, tokenProgramB)), kind: 'min', bound: minOutB })
  }
  return checks
}

// ---- main handler ----

export async function handleLpMigrate(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const nowMs = resolveService<() => number>(ctx, 'now') ?? Date.now
    const composerProgramId = resolveService<string>(ctx, 'composerProgramId') ?? config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
    const router = resolveService<X402RouterBridge>(ctx, 'router')
    if (!validPublicKey(composerProgramId)) {
      throw new MigrateValidationError(500, 'INVALID_COMPOSER_CONFIG', 'Invalid composer program configuration')
    }
    const req = validateMigrateRequest(body, composerProgramId)
    const forbidden = forbiddenComposerSet(composerProgramId)
    const composerPubkey = new PublicKey(composerProgramId)
    const payerPubkey = new PublicKey(req.owner)
    const rpc = createRpcClient(ctx)

    const sourceMeta = venueProgramInfo(req.source.venue)
    const targetMeta = venueProgramInfo(req.target.venue)
    const yieldInfo = await fetchYieldComparison(req, ctx, nowMs)

    const disclosure = {
      custody: 'non-custodial-unsigned-tx',
      composerProgramId,
      composerFeeBps: Number(FEE_BPS),
      composerFeeRecipient: FEE_RECIPIENT.toBase58(),
      slippageBps: req.slippageBps,
      removeBps: req.source.removeBps,
      computeUnitLimit: req.computeUnitLimit,
      transactionVersion: req.transactionVersion,
      expectedSigners: [req.owner],
      networkFeeLamportsApprox: 5000,
    }

    // ---- Path A: Caller-supplied custom steps (works across ALL 37 FTL Solana DEXs) ----
    if (req.steps) {
      const composeSteps: ComposeStepInput[] = req.steps.map(s => ({
        instruction: new TransactionInstruction({
          programId: new PublicKey(s.programId),
          keys: s.keys.map(k => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
          data: s.data,
        }),
        patches: s.patches.map(p => ({
          dataOffset: p.dataOffset,
          watch: new PublicKey(p.watch),
          fromStep: p.fromStep,
          mode: p.mode,
          num: p.num,
          den: p.den,
          sub: p.sub,
        })),
        fee: s.fee
          ? {
              watch: new PublicKey(s.fee.watch),
              mint: new PublicKey(s.fee.mint),
              tokenProgram: new PublicKey(s.fee.tokenProgram),
            }
          : null,
      }))

      const [progA, progB] = await Promise.all([
        req.minOutA !== undefined && rpc && req.mintA !== WSOL_MINT
          ? mintTokenProgram(rpc, req.mintA).catch(() => null)
          : Promise.resolve(TOKEN_PROGRAM_ID.toBase58()),
        req.minOutB !== undefined && rpc && req.mintB !== WSOL_MINT
          ? mintTokenProgram(rpc, req.mintB).catch(() => null)
          : Promise.resolve(TOKEN_PROGRAM_ID.toBase58()),
      ])

      const checks = buildChecks(
        req.owner,
        req.mintA,
        req.mintB,
        progA ?? TOKEN_PROGRAM_ID.toBase58(),
        progB ?? TOKEN_PROGRAM_ID.toBase58(),
        req.minOutA,
        req.minOutB,
      )

      const composeIx = composeInstructions({
        programId: composerPubkey,
        payer: payerPubkey,
        steps: composeSteps,
        checks,
      })

      const fresh = await fetchBlockhash(rpc, nowMs)
      const txBase64 = buildComposedTransaction({
        payer: payerPubkey,
        blockhash: fresh.blockhash,
        version: req.transactionVersion,
        programId: composerPubkey,
        compose: composeIx,
        computeUnitLimit: req.computeUnitLimit,
      })
      const simulation = req.simulate ? await simulateUnsignedTx(rpc, txBase64) : {
        attempted: false, ok: null, err: null, unitsConsumed: null, logsCount: 0, logs: [],
      }

      return {
        status: 200,
        body: {
          ok: true,
          mode: 'composed',
          path: LP_MIGRATE_PATH,
          owner: req.owner,
          pair: { mintA: req.mintA, mintB: req.mintB },
          source: { ...req.source, ...sourceMeta, kind: yieldInfo.sourceKind, stats: yieldInfo.sourceStats },
          target: { ...req.target, ...targetMeta, kind: yieldInfo.targetKind, stats: yieldInfo.targetStats },
          yieldComparison: {
            aprDeltaPct: yieldInfo.aprDeltaPct,
            feeRateDeltaBps: yieldInfo.feeRateDeltaBps,
          },
          plan: {
            stepCount: req.steps.length,
            stages: req.steps.map(s => s.stage),
            rebalanceIncluded: req.steps.some(s => s.stage === 'rebalance'),
            customSteps: true,
            supportedDexCount: SUPPORTED_MIGRATION_VENUES.length,
          },
          transaction: {
            encoding: 'base64',
            version: req.transactionVersion,
            base64: txBase64,
            bytes: Buffer.from(txBase64, 'base64').length,
            blockhash: fresh.blockhash,
            lastValidBlockHeight: fresh.lastValidBlockHeight,
            builtAtMs: fresh.builtAtMs,
            expiresAtMs: fresh.expiresAtMs,
            expectedSigners: [req.owner],
          },
          simulation,
          disclosure,
        },
      }
    }

    // ---- Path B: Managed cross-venue migration via FTL router + lp-zap composer ----
    if (!sourceMeta.nativeLiquidityBuilder || !targetMeta.nativeLiquidityBuilder) {
      return {
        status: 422,
        body: {
          ok: false,
          code: 'VENUE_REQUIRES_CUSTOM_STEPS',
          error: 'One or both DEX venues are indexed by FTL but require caller-supplied steps[] for liquidity instruction encoding',
          source: { ...sourceMeta, pool: req.source.pool, kind: yieldInfo.sourceKind, stats: yieldInfo.sourceStats },
          target: { ...targetMeta, pool: req.target.pool, kind: yieldInfo.targetKind, stats: yieldInfo.targetStats },
          nativeLiquidityVenues: NATIVE_LIQUIDITY_VENUES,
          supportedDexCount: SUPPORTED_MIGRATION_VENUES.length,
          hint: 'Supply up to 8 raw instructions in steps[] (withdraw -> optional rebalance -> deposit) to compose atomically via lp-zap v4, or migrate between native liquidity venues.',
        },
      }
    }

    if (!router) {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'ROUTER_UNAVAILABLE',
          error: 'Liquidity migration router is not configured on this instance',
        },
      }
    }

    // 1. Resolve source position and build Venue A withdrawal
    let resolvedPosition: HoldingPosition
    if (req.source.liquidity && req.source.position) {
      resolvedPosition = {
        venue: req.source.venue,
        pool: req.source.pool,
        position: req.source.position,
        mintA: req.mintA,
        mintB: req.mintB,
        liquidity: req.source.liquidity,
      }
    } else {
      const listed = parsePositions(
        await router.liquidityPositions({ owner: req.owner, venue: req.source.venue, pool: req.source.pool }),
      )
      resolvedPosition = resolvePosition(
        listed.positions.map(p => ({ ...p, venue: routingVenue(p.venue) })),
        { venue: req.source.venue, pool: req.source.pool, position: req.source.position },
      )
      if (
        (resolvedPosition.mintA !== req.mintA && resolvedPosition.mintB !== req.mintA) ||
        (resolvedPosition.mintA !== req.mintB && resolvedPosition.mintB !== req.mintB)
      ) {
        throw new MigrateValidationError(409, 'POSITION_PAIR_MISMATCH', 'Resolved source LP position does not match requested mintA/mintB pair')
      }
    }

    const baseRemoveIntent = removeIntent(resolvedPosition, req.owner, req.slippageBps, req.transactionVersion)
    if (req.source.removeBps < 10_000) {
      if (baseRemoveIntent.parameters?.removeBps !== undefined) {
        baseRemoveIntent.parameters.removeBps = req.source.removeBps
      } else if (isPosU64String(baseRemoveIntent.liquidity)) {
        const scaled = (BigInt(baseRemoveIntent.liquidity) * BigInt(req.source.removeBps)) / BPS_DENOMINATOR
        if (scaled <= 0n) {
          throw new MigrateValidationError(400, 'ZERO_MIGRATION_AMOUNT', 'Scaled withdrawal liquidity is zero at requested removeBps')
        }
        baseRemoveIntent.liquidity = scaled.toString()
      }
    }

    const removeQuote = await router.liquidityQuote(baseRemoveIntent)
    const builtRemove = await router.liquidityBuild({
      quoteId: removeQuote.quoteId,
      owner: req.owner,
      transactionVersion: req.transactionVersion,
    })

    const creditA = amountByMint(removeQuote, req.mintA, 'credit')
    const creditB = amountByMint(removeQuote, req.mintB, 'credit')
    if (creditA <= 0n && creditB <= 0n) {
      throw new MigrateValidationError(409, 'ZERO_WITHDRAW_QUOTE', 'Source venue withdrawal quote returned zero removable token credits')
    }

    // 2. Determine whether a re-ratio swap is needed for Venue B
    const targetParams = buildTargetAddParameters(req)
    let swapInMint: string | null = null
    let swapOutMint: string | null = null
    let swapAmountIn = 0n
    let withdrawnForSwap = 0n
    let postSwapA = creditA
    let postSwapB = creditB
    let builtSwap: any = null
    let swapQuote: any = null

    if (req.rebalanceSwap) {
      if (creditA > 0n && creditB === 0n) {
        swapInMint = req.mintA
        swapOutMint = req.mintB
        withdrawnForSwap = creditA
        swapAmountIn = creditA / 2n
      } else if (creditB > 0n && creditA === 0n) {
        swapInMint = req.mintB
        swapOutMint = req.mintA
        withdrawnForSwap = creditB
        swapAmountIn = creditB / 2n
      } else {
        // Probe Venue B deposit ratio with raw withdrawn amounts
        const probeAdd = await router.liquidityQuote({
          venue: req.target.venue,
          operation: 'add',
          owner: req.owner,
          pool: req.target.pool,
          mintA: req.mintA,
          mintB: req.mintB,
          amountA: creditA.toString(),
          amountB: creditB.toString(),
          slippageBps: req.slippageBps,
          parameters: targetParams,
          transactionVersion: req.transactionVersion,
        })
        const probeDebitA = amountByMint(probeAdd, req.mintA, 'debit')
        const probeDebitB = amountByMint(probeAdd, req.mintB, 'debit')
        const excessA = creditA > probeDebitA ? creditA - probeDebitA : 0n
        const excessB = creditB > probeDebitB ? creditB - probeDebitB : 0n
        if (excessA > 0n && excessA * 100n >= creditA * 2n) {
          swapInMint = req.mintA
          swapOutMint = req.mintB
          withdrawnForSwap = creditA
          swapAmountIn = excessA / 2n
        } else if (excessB > 0n && excessB * 100n >= creditB * 2n) {
          swapInMint = req.mintB
          swapOutMint = req.mintA
          withdrawnForSwap = creditB
          swapAmountIn = excessB / 2n
        }
      }

      if (swapInMint && swapOutMint && swapAmountIn > 0n) {
        swapQuote = await router.quote(new URLSearchParams({
          inputMint: swapInMint,
          outputMint: swapOutMint,
          amount: swapAmountIn.toString(),
          slippageBps: String(req.slippageBps),
          swapMode: 'ExactIn',
          transactionVersion: req.transactionVersion,
        }))
        builtSwap = await router.buildSwap({
          quoteResponse: swapQuote,
          userPublicKey: req.owner,
          wrapAndUnwrapSol: true,
          transactionVersion: req.transactionVersion,
        })
        const expectedOut = isPosU64String(builtSwap?.quoteResponse?.outAmount)
          ? BigInt(builtSwap.quoteResponse.outAmount)
          : isPosU64String(swapQuote?.outAmount)
            ? BigInt(swapQuote.outAmount)
            : 0n
        const netSwapOut = expectedOut - composerFee(expectedOut)
        if (swapInMint === req.mintA) {
          postSwapA = creditA - swapAmountIn
          postSwapB = creditB + netSwapOut
        } else {
          postSwapB = creditB - swapAmountIn
          postSwapA = creditA + netSwapOut
        }
      }
    }

    // 3. Quote and build Venue B deposit
    const addQuote = await router.liquidityQuote({
      venue: req.target.venue,
      operation: 'add',
      owner: req.owner,
      pool: req.target.pool,
      mintA: req.mintA,
      mintB: req.mintB,
      amountA: postSwapA.toString(),
      amountB: postSwapB.toString(),
      slippageBps: req.slippageBps,
      parameters: targetParams,
      transactionVersion: req.transactionVersion,
    })
    const builtAdd = await router.liquidityBuild({
      quoteId: addQuote.quoteId,
      owner: req.owner,
      transactionVersion: req.transactionVersion,
    })

    // 4. Decode instructions and attempt byte-exact atomic composition through lp-zap v4
    const removeTxs: any[] = Array.isArray(builtRemove?.transactions) ? builtRemove.transactions : []
    const addTxs: any[] = Array.isArray(builtAdd?.transactions) ? builtAdd.transactions : []
    const decodedRemove = removeTxs.map(tx => instructionsOf(tx.transaction))
    const decodedAdd = addTxs.map(tx => instructionsOf(tx.transaction))
    const decodedSwap = builtSwap ? instructionsOf(builtSwap.swapTransaction) : null

    // Enforce self-compose prohibition on all decoded upstream instructions
    for (const ixs of decodedRemove) {
      if (ixs) assertNoSelfComposeInstructions(ixs, forbidden, 'withdraw')
    }
    if (decodedSwap) assertNoSelfComposeInstructions(decodedSwap, forbidden, 'rebalance')
    for (const ixs of decodedAdd) {
      if (ixs) assertNoSelfComposeInstructions(ixs, forbidden, 'deposit')
    }

    let composeFallbackReason: string | null = null
    let assembled: AssembledMigration | null = null

    if (builtSwap?.composed === true) {
      composeFallbackReason = 'Rebalance swap is already composer-routed and cannot nest inside lp-zap'
    } else if (decodedRemove.some(x => x === null) || decodedAdd.some(x => x === null) || (builtSwap && decodedSwap === null)) {
      composeFallbackReason = 'One or more venue transactions rely on address lookup tables or opaque messages'
    } else if (!rpc) {
      composeFallbackReason = 'Solana RPC is unavailable to resolve mint token programs and blockhash'
    } else {
      const [progA, progB] = await Promise.all([
        req.mintA === WSOL_MINT ? Promise.resolve(TOKEN_PROGRAM_ID.toBase58()) : mintTokenProgram(rpc, req.mintA),
        req.mintB === WSOL_MINT ? Promise.resolve(TOKEN_PROGRAM_ID.toBase58()) : mintTokenProgram(rpc, req.mintB),
      ])
      if (!progA || !progB) {
        composeFallbackReason = 'Could not verify SPL Token / Token-2022 owner for one of the pair mints'
      } else {
        assembled = assembleComposedMigration({
          owner: req.owner,
          mintA: req.mintA,
          mintB: req.mintB,
          tokenProgramA: progA,
          tokenProgramB: progB,
          remove: { instructions: (decodedRemove as RawInstruction[][]).flat() },
          rebalance: builtSwap && decodedSwap && swapInMint && swapOutMint
            ? {
                inputMint: swapInMint,
                outputMint: swapOutMint,
                withdrawnInputAmount: withdrawnForSwap,
                amountIn: BigInt(builtSwap.quoteResponse.inAmount),
                minOut: BigInt(builtSwap.quoteResponse.otherAmountThreshold),
                instructions: decodedSwap,
              }
            : null,
          add: { instructions: (decodedAdd as RawInstruction[][]).flat(), quote: builtAdd.quote ?? addQuote },
        })
        if (!assembled) {
          composeFallbackReason = 'Venue deposit/swap amount offsets could not be proven byte-exact or exceeded 8 composed steps'
        } else {
          try {
            const checks = buildChecks(req.owner, req.mintA, req.mintB, progA, progB, req.minOutA, req.minOutB)
            const composed = composeZap(assembled.steps, { programId: composerPubkey, payer: payerPubkey, checks })
            const fresh = await fetchBlockhash(rpc, nowMs)
            const txBase64 = buildComposedTransaction({
              payer: payerPubkey,
              blockhash: fresh.blockhash,
              version: req.transactionVersion,
              programId: composerPubkey,
              before: composed.before,
              compose: composed.compose,
              after: composed.after,
              computeUnitLimit: req.computeUnitLimit,
            })
            const simulation = req.simulate ? await simulateUnsignedTx(rpc, txBase64) : {
              attempted: false, ok: null, err: null, unitsConsumed: null, logsCount: 0, logs: [],
            }

            const feeBasisAmount = builtSwap
              ? BigInt(builtSwap.quoteResponse.outAmount)
              : assembled.anchorMint === req.mintA ? creditA : creditB
            const estimatedComposerFeeRaw = composerFee(feeBasisAmount).toString()

            return {
              status: 200,
              body: {
                ok: true,
                mode: 'composed',
                path: LP_MIGRATE_PATH,
                owner: req.owner,
                pair: { mintA: req.mintA, mintB: req.mintB },
                source: {
                  ...req.source,
                  position: resolvedPosition.position,
                  ...sourceMeta,
                  kind: yieldInfo.sourceKind,
                  stats: yieldInfo.sourceStats,
                  expectedWithdrawA: creditA.toString(),
                  expectedWithdrawB: creditB.toString(),
                },
                target: {
                  ...req.target,
                  ...targetMeta,
                  kind: yieldInfo.targetKind,
                  stats: yieldInfo.targetStats,
                  expectedDepositA: amountByMint(addQuote, req.mintA, 'debit').toString() || postSwapA.toString(),
                  expectedDepositB: amountByMint(addQuote, req.mintB, 'debit').toString() || postSwapB.toString(),
                },
                yieldComparison: {
                  aprDeltaPct: yieldInfo.aprDeltaPct,
                  feeRateDeltaBps: yieldInfo.feeRateDeltaBps,
                },
                plan: {
                  stepCount: assembled.steps.length,
                  stages: assembled.stages,
                  rebalanceIncluded: Boolean(builtSwap),
                  ...(builtSwap && swapInMint && swapOutMint ? {
                    rebalance: {
                      inputMint: swapInMint,
                      outputMint: swapOutMint,
                      amountIn: builtSwap.quoteResponse.inAmount,
                      expectedOut: builtSwap.quoteResponse.outAmount,
                      minOut: builtSwap.quoteResponse.otherAmountThreshold,
                    },
                  } : {}),
                  composerFeeMint: assembled.feeMint,
                  estimatedComposerFeeRaw,
                  supportedDexCount: SUPPORTED_MIGRATION_VENUES.length,
                },
                transaction: {
                  encoding: 'base64',
                  version: req.transactionVersion,
                  base64: txBase64,
                  bytes: Buffer.from(txBase64, 'base64').length,
                  blockhash: fresh.blockhash,
                  lastValidBlockHeight: fresh.lastValidBlockHeight,
                  builtAtMs: fresh.builtAtMs,
                  expiresAtMs: fresh.expiresAtMs,
                  expectedSigners: [req.owner],
                },
                simulation,
                disclosure,
              },
            }
          } catch (composeErr) {
            composeFallbackReason = sanitizeErrorMessage(
              composeErr instanceof Error ? composeErr.message : '',
              'Atomic composition exceeded transaction byte or account limits',
            )
          }
        }
      }
    }

    // Honest sequential fallback when offsets cannot be proven or transaction exceeds V0 1232B limit
    const sequentialTxs: { stage: 'withdraw' | 'rebalance' | 'deposit'; transaction: string; lastValidBlockHeight?: number; expectedSigners: string[] }[] = [
      ...removeTxs.map(tx => ({
        stage: 'withdraw' as const,
        transaction: String(tx.transaction),
        lastValidBlockHeight: tx.lastValidBlockHeight,
        expectedSigners: [req.owner],
      })),
      ...(builtSwap ? [{
        stage: 'rebalance' as const,
        transaction: String(builtSwap.swapTransaction),
        lastValidBlockHeight: builtSwap.lastValidBlockHeight,
        expectedSigners: [req.owner],
      }] : []),
      ...addTxs.map(tx => ({
        stage: 'deposit' as const,
        transaction: String(tx.transaction),
        lastValidBlockHeight: tx.lastValidBlockHeight,
        expectedSigners: [req.owner],
      })),
    ]

    return {
      status: 200,
      body: {
        ok: true,
        mode: 'sequential',
        composeFallbackReason,
        path: LP_MIGRATE_PATH,
        owner: req.owner,
        pair: { mintA: req.mintA, mintB: req.mintB },
        source: {
          ...req.source,
          position: resolvedPosition.position,
          ...sourceMeta,
          kind: yieldInfo.sourceKind,
          stats: yieldInfo.sourceStats,
          expectedWithdrawA: creditA.toString(),
          expectedWithdrawB: creditB.toString(),
        },
        target: {
          ...req.target,
          ...targetMeta,
          kind: yieldInfo.targetKind,
          stats: yieldInfo.targetStats,
          expectedDepositA: amountByMint(addQuote, req.mintA, 'debit').toString() || postSwapA.toString(),
          expectedDepositB: amountByMint(addQuote, req.mintB, 'debit').toString() || postSwapB.toString(),
        },
        yieldComparison: {
          aprDeltaPct: yieldInfo.aprDeltaPct,
          feeRateDeltaBps: yieldInfo.feeRateDeltaBps,
        },
        plan: {
          stepCount: sequentialTxs.length,
          stages: sequentialTxs.map(t => t.stage),
          rebalanceIncluded: Boolean(builtSwap),
          supportedDexCount: SUPPORTED_MIGRATION_VENUES.length,
        },
        transactions: sequentialTxs,
        simulation: { attempted: false, ok: null, err: null, unitsConsumed: null, logsCount: 0, logs: [] },
        disclosure: {
          ...disclosure,
          networkFeeLamportsApprox: sequentialTxs.length * 5000,
        },
      },
    }
  } catch (err) {
    if (err instanceof MigrateValidationError) {
      return {
        status: err.status,
        body: {
          ok: false,
          code: err.code,
          error: sanitizeErrorMessage(err.message),
          ...(err.details ? { details: err.details } : {}),
        },
      }
    }
    if (err instanceof ComposeError) {
      const selfCompose = /cannot compose itself/i.test(err.message)
      return {
        status: 400,
        body: {
          ok: false,
          code: selfCompose ? 'SELF_COMPOSE_FORBIDDEN' : 'COMPOSE_ERROR',
          error: sanitizeErrorMessage(err.message, 'Invalid composer instruction layout'),
        },
      }
    }
    const status = isPlainObject(err) && Number.isInteger(err.status) && err.status >= 400 && err.status < 600
      ? Number(err.status)
      : 503
    const msg = err instanceof Error
      ? sanitizeErrorMessage(err.message, 'LP migration service is temporarily unavailable')
      : 'LP migration service is temporarily unavailable'
    return {
      status,
      body: {
        ok: false,
        code: status === 409 ? 'MIGRATION_CONFLICT' : status === 400 ? 'INVALID_REQUEST' : 'MIGRATION_UNAVAILABLE',
        error: msg,
      },
    }
  }
}

// ---- x402 endpoint descriptor ----

const EXAMPLE_OWNER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const EXAMPLE_TOKEN = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
const EXAMPLE_SRC_POOL = '4xp7kN4nVt19caq4kM629vL8vJEqpSFVdZAh27wvYPh8'
const EXAMPLE_DST_POOL = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'

export const lpMigrateEndpoint: X402EndpointSpec = {
  id: 'lp-migrate',
  path: LP_MIGRATE_PATH,
  method: 'POST',
  priceUsdcMicro: LP_MIGRATE_PRICE_USDC_MICRO,
  summary: 'Migrate Solana LP atomically across 37 DEX venues',
  description:
    'Plan and build an atomic cross-venue Solana LP migration transaction via mainnet lp-zap v4 (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp composer fee): withdraws liquidity from Venue A, optionally executes a ratio-matching rebalance swap, deposits into Venue B across FTL 37 indexed Solana DEXs, and simulates the unsigned V0/V1 transaction.',
  tags: ['lp-zap', 'lp-migrate', 'solana', 'defi', 'composer', 'x402'],
  inputExample: {
    owner: EXAMPLE_OWNER,
    mintA: EXAMPLE_TOKEN,
    mintB: SOL_MINT,
    source: {
      venue: 'pumpswap',
      pool: EXAMPLE_SRC_POOL,
      removeBps: 10000,
    },
    target: {
      venue: 'meteora-damm-v2',
      pool: EXAMPLE_DST_POOL,
    },
    slippageBps: 100,
    rebalanceSwap: true,
    transactionVersion: '0',
    simulate: true,
  },
  outputExample: {
    ok: true,
    mode: 'composed',
    path: LP_MIGRATE_PATH,
    owner: EXAMPLE_OWNER,
    pair: { mintA: EXAMPLE_TOKEN, mintB: SOL_MINT },
    source: {
      venue: 'pumpswap',
      pool: EXAMPLE_SRC_POOL,
      kind: 'constant',
      expectedWithdrawA: '995000000',
      expectedWithdrawB: '450000000',
    },
    target: {
      venue: 'meteora-damm-v2',
      pool: EXAMPLE_DST_POOL,
      kind: 'constant',
      expectedDepositA: '994900500',
      expectedDepositB: '449955000',
    },
    yieldComparison: {
      aprDeltaPct: 18.4,
      feeRateDeltaBps: 5,
    },
    plan: {
      stepCount: 2,
      stages: ['withdraw', 'deposit'],
      rebalanceIncluded: false,
      composerFeeMint: EXAMPLE_TOKEN,
      estimatedComposerFeeRaw: '99500',
      supportedDexCount: 37,
    },
    transaction: {
      encoding: 'base64',
      version: '0',
      base64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      bytes: 612,
      blockhash: '11111111111111111111111111111111',
      lastValidBlockHeight: 330000000,
      builtAtMs: 1797142131000,
      expiresAtMs: 1797142191000,
      expectedSigners: [EXAMPLE_OWNER],
    },
    simulation: {
      attempted: true,
      ok: true,
      err: null,
      unitsConsumed: 285000,
      logsCount: 14,
      logs: [],
    },
    disclosure: {
      custody: 'non-custodial-unsigned-tx',
      composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
      composerFeeBps: 1,
      composerFeeRecipient: FEE_RECIPIENT.toBase58(),
      slippageBps: 100,
      removeBps: 10000,
      computeUnitLimit: DEFAULT_CU_LIMIT,
      transactionVersion: '0',
      expectedSigners: [EXAMPLE_OWNER],
      networkFeeLamportsApprox: 5000,
    },
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['owner', 'mintA', 'source', 'target'],
    properties: {
      owner: { type: 'string', description: 'Wallet public key (base58) paying fees and signing the unsigned tx' },
      mintA: { type: 'string', description: 'Base token mint public key (base58)' },
      mintB: { type: 'string', default: SOL_MINT, description: 'Quote token mint public key (defaults to WSOL)' },
      source: {
        type: 'object',
        required: ['venue', 'pool'],
        properties: {
          venue: { type: 'string', description: 'Source Solana DEX venue slug (any of FTL 37 indexed DEXs)' },
          pool: { type: 'string', description: 'Source pool address (base58)' },
          position: { type: 'string', description: 'Optional position NFT/account pubkey for concentrated pools' },
          liquidity: { type: 'string', description: 'Optional explicit positive u64 liquidity amount to withdraw' },
          removeBps: { type: 'integer', minimum: 1, maximum: 10000, default: 10000, description: 'Basis points of position to migrate' },
        },
      },
      target: {
        type: 'object',
        required: ['venue', 'pool'],
        properties: {
          venue: { type: 'string', description: 'Target Solana DEX venue slug (any of FTL 37 indexed DEXs)' },
          pool: { type: 'string', description: 'Target pool address (base58)' },
          rangeWidthPct: { type: 'number', minimum: 1, maximum: 1000, description: 'Optional CLMM/Whirlpool range width percent' },
          binCount: { type: 'integer', minimum: 1, maximum: 70, description: 'Optional Meteora DLMM bin count' },
          parameters: { type: 'object', maxProperties: MAX_TARGET_PARAMS, description: 'Optional venue-specific deposit parameters' },
        },
      },
      slippageBps: { type: 'integer', minimum: 0, maximum: 1000, default: 100 },
      rebalanceSwap: { type: 'boolean', default: true, description: 'Include atomic intermediate swap when Venue A/B token ratios diverge' },
      transactionVersion: { type: 'string', enum: ['0', '1'], default: '0' },
      computeUnitLimit: { type: 'integer', minimum: MIN_CU_LIMIT, maximum: MAX_CU_LIMIT, default: DEFAULT_CU_LIMIT },
      simulate: { type: 'boolean', default: true },
      minOutA: { type: 'string', description: 'Optional final delta floor for mintA (non-negative i64 string)' },
      minOutB: { type: 'string', description: 'Optional final delta floor for mintB (non-negative i64 string)' },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CUSTOM_STEPS,
        description: 'Optional custom instructions (<= 8 steps) for universal atomic composition across any of the 37 indexed DEXs',
        items: {
          type: 'object',
          required: ['programId', 'keys', 'data'],
          properties: {
            stage: { type: 'string', enum: ['withdraw', 'rebalance', 'deposit'] },
            programId: { type: 'string' },
            keys: {
              type: 'array',
              maxItems: LIMITS.stepAccounts,
              items: {
                type: 'object',
                required: ['pubkey', 'isSigner', 'isWritable'],
                properties: {
                  pubkey: { type: 'string' },
                  isSigner: { type: 'boolean' },
                  isWritable: { type: 'boolean' },
                },
              },
            },
            data: { type: 'string', description: 'Base64 instruction payload (<= 1024 bytes)' },
            patches: { type: 'array', maxItems: LIMITS.patches },
            fee: { type: ['object', 'null'] },
          },
        },
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'mode', 'path', 'owner', 'pair', 'source', 'target', 'plan', 'disclosure'],
    properties: {
      ok: { type: 'boolean' },
      mode: { type: 'string', enum: ['composed', 'sequential'] },
      composeFallbackReason: { type: ['string', 'null'] },
      path: { type: 'string' },
      owner: { type: 'string' },
      pair: {
        type: 'object',
        required: ['mintA', 'mintB'],
        properties: { mintA: { type: 'string' }, mintB: { type: 'string' } },
      },
      source: { type: 'object' },
      target: { type: 'object' },
      yieldComparison: {
        type: 'object',
        properties: {
          aprDeltaPct: { type: ['number', 'null'] },
          feeRateDeltaBps: { type: ['number', 'null'] },
        },
      },
      plan: {
        type: 'object',
        required: ['stepCount', 'stages', 'rebalanceIncluded', 'supportedDexCount'],
        properties: {
          stepCount: { type: 'integer', minimum: 1, maximum: 8 },
          stages: { type: 'array', items: { type: 'string', enum: ['withdraw', 'rebalance', 'deposit'] } },
          rebalanceIncluded: { type: 'boolean' },
          supportedDexCount: { type: 'integer' },
        },
      },
      transaction: {
        type: 'object',
        properties: {
          encoding: { type: 'string', enum: ['base64'] },
          version: { type: 'string', enum: ['0', '1'] },
          base64: { type: 'string' },
          bytes: { type: 'integer' },
          blockhash: { type: 'string' },
          lastValidBlockHeight: { type: 'integer' },
          builtAtMs: { type: 'integer' },
          expiresAtMs: { type: 'integer' },
          expectedSigners: { type: 'array', items: { type: 'string' } },
        },
      },
      transactions: { type: 'array' },
      simulation: {
        type: 'object',
        properties: {
          attempted: { type: 'boolean' },
          ok: { type: ['boolean', 'null'] },
          err: {},
          unitsConsumed: { type: ['integer', 'null'] },
          logsCount: { type: 'integer' },
          logs: { type: 'array', items: { type: 'string' } },
        },
      },
      disclosure: {
        type: 'object',
        required: ['custody', 'composerProgramId', 'composerFeeBps', 'composerFeeRecipient'],
        properties: {
          custody: { type: 'string' },
          composerProgramId: { type: 'string' },
          composerFeeBps: { type: 'integer' },
          composerFeeRecipient: { type: 'string' },
          slippageBps: { type: 'integer' },
          removeBps: { type: 'integer' },
          computeUnitLimit: { type: 'integer' },
          transactionVersion: { type: 'string' },
          expectedSigners: { type: 'array', items: { type: 'string' } },
          networkFeeLamportsApprox: { type: 'integer' },
        },
      },
    },
  },
  handler: handleLpMigrate,
}

export const endpoint: X402EndpointSpec = lpMigrateEndpoint
export default lpMigrateEndpoint
