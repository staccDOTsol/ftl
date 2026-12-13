// Specialized x402 v2 endpoint: POST /api/x402/lp-zap/rebalance ($0.0008 / 800 micro-USDC)
// Atomic CLMM / DLMM concentrated liquidity range rebalance plan & composed
// lp-zap (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp on swap output)
// transaction: withdraw old range + re-ratio swap + open new range + simulation.
// Every builder returns unsigned transactions for the requested owner; zero custody.

import { ComputeBudgetProgram, PublicKey } from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import { config, redact } from '../../config.ts'
import {
  ComposeError,
  FEE_BPS,
  FEE_RECIPIENT,
  LIMITS,
  LP_ZAP_DECLARED_PROGRAM_ID,
  afterComposerFee,
  buildComposedTransaction,
  composeZap,
  composerFee,
  decodeCompose,
  type ComposeCheckInput,
  type PatchMode,
  type RawComposeInstruction,
  type ZapComposeStep,
} from '../../solana/compose.ts'
import { locateU64 } from '../../solana/direct-adapter.ts'
import { parsePositions, type HoldingPosition } from '../../solana/holdings.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { fetchPoolStats, type PoolStats, type PoolStatsVenue } from '../../solana/pool-stats.ts'
import { validPublicKey } from '../../solana/router.ts'
import {
  SOL_MINT,
  instructionsOf,
  removeIntent,
  resolvePosition,
  routingVenue,
  type RawInstruction,
} from '../../solana/zap.ts'
import {
  mintTokenProgram,
  proveVenueSwap,
  u32Ratio,
  type AddPatch,
} from '../../solana/zap-compose.ts'

export const LP_ZAP_PROGRAM_ID = LP_ZAP_DECLARED_PROGRAM_ID
export const REBALANCE_VENUES = ['raydium-clmm', 'orca', 'meteora-dlmm'] as const
export type RebalanceVenue = typeof REBALANCE_VENUES[number]

export const VENUE_PROGRAM_IDS: Record<RebalanceVenue, string> = {
  'raydium-clmm': 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
  orca: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  'meteora-dlmm': 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
}

const REBALANCE_VENUE_SET: ReadonlySet<string> = new Set(REBALANCE_VENUES)
const DLMM_STRATEGIES = new Set(['spot', 'curve', 'bid-ask'])
const TOKEN_PROGRAMS = new Set([TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()])
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const UINT_RE = /^(0|[1-9][0-9]{0,38})$/
const POS_UINT_RE = /^[1-9][0-9]{0,38}$/
const U64_MAX = (1n << 64n) - 1n
const I64_MIN = -(1n << 63n)
const I64_MAX = (1n << 63n) - 1n
const U32_MAX = 0xffff_ffff
const MIN_TICK = -443_636
const MAX_TICK = 443_636
const MAX_DLMM_BINS = 70
const MAX_SETUP_CLEANUP = 8
const SWAP_FEE_BUFFER_BPS = 35n

export interface X402RouterBridge {
  quote?: (q: URLSearchParams) => Promise<any>
  buildSwap?: (body: any) => Promise<any>
  liquidityQuote?: (intent: unknown) => Promise<any>
  liquidityBuild?: (intent: unknown) => Promise<any>
  liquidityPositions?: (params: { owner: string; venue?: string; pool?: string }) => Promise<unknown>
}

export interface X402HandlerContext {
  rpcUrl?: string
  composerProgramId?: string
  fetch?: typeof fetch
  rpc?: (method: string, params: unknown[]) => Promise<any>
  router?: X402RouterBridge
  poolStats?: (venue: PoolStatsVenue, pool: string) => Promise<PoolStats>
  now?: () => number
  services?: {
    rpcUrl?: string
    composerProgramId?: string
    fetch?: typeof fetch
    rpc?: (method: string, params: unknown[]) => Promise<any>
    router?: X402RouterBridge
    poolStats?: (venue: PoolStatsVenue, pool: string) => Promise<PoolStats>
    now?: () => number
    [key: string]: unknown
  }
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

export interface RebalanceRangeSpec {
  rangeWidthPct?: number
  lowerPrice?: number
  upperPrice?: number
  currentPrice?: number
  tickLower?: number
  tickUpper?: number
  binCount?: number
  minBinId?: number
  maxBinId?: number
  activeBinId?: number
  strategy?: 'spot' | 'curve' | 'bid-ask'
  targetRatioBpsA?: number
  wrapSol?: boolean
}

export interface RebalanceBalancesInput {
  amountARaw: string
  amountBRaw: string
  decimalsA: number
  decimalsB: number
  spotPrice?: number
}

export interface RebalanceRatioPlan {
  targetShareA: number
  targetShareB: number
  currentShareA: number
  currentShareB: number
  driftBps: number
  direction: 'A_TO_B' | 'B_TO_A' | 'none'
  swapInputMint: string | null
  swapOutputMint: string | null
  swapAmountRaw: string
  expectedOutputGrossRaw: string
  composerFeeRaw: string
  expectedOutputNetRaw: string
  postSwapAmountARaw: string
  postSwapAmountBRaw: string
  spotPriceUsed: number | null
}

export interface CustomRebalanceStepInput extends ZapComposeStep {
  phase?: 'remove' | 'swap' | 'add'
}

export interface ValidatedRebalanceInput {
  owner: string
  venue: RebalanceVenue
  targetVenue: RebalanceVenue
  pool: string
  targetPool: string
  position?: string
  mintA?: string
  mintB?: string
  tokenProgramA?: string
  tokenProgramB?: string
  removeBps: number
  liquidity?: string
  slippageBps: number
  rebalanceToleranceBps: number
  transactionVersion: '0' | '1'
  mode: 'atomic' | 'plan'
  simulate: boolean
  requireAtomic: boolean
  computeUnitLimit: number
  recentBlockhash?: string
  newRange: RebalanceRangeSpec
  currentBalances?: RebalanceBalancesInput
  customSteps?: CustomRebalanceStepInput[]
  checks: { account: string; kind: 'min' | 'max'; bound: bigint }[]
}

export class RebalanceValidationError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isUintStr = (v: unknown): v is string => typeof v === 'string' && UINT_RE.test(v)
const isPosUintStr = (v: unknown): v is string => typeof v === 'string' && POS_UINT_RE.test(v)

function fail(code: string, message: string, status = 400): never {
  throw new RebalanceValidationError(status, code, message)
}

function sanitizeErrorMessage(raw: string): string {
  return redact(raw)
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[upstream]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[host]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300) || 'Rebalance request failed'
}

function isComposerProgram(pubkey: string, composerProgramId: string): boolean {
  return pubkey === LP_ZAP_DECLARED_PROGRAM_ID || pubkey === composerProgramId
}

function assertNotComposer(pubkey: string, composerProgramId: string, contextLabel: string): void {
  if (isComposerProgram(pubkey, composerProgramId)) {
    fail('SELF_COMPOSE_DISALLOWED', `Self-composition of lp-zap program is disallowed (${contextLabel})`, 400)
  }
}

function assertPubkey(value: unknown, field: string, composerProgramId?: string): string {
  if (typeof value !== 'string') fail('INVALID_PUBKEY', `${field} must be a valid base58 Solana public key`)
  const trimmed = value.trim()
  if (!validPublicKey(trimmed)) fail('INVALID_PUBKEY', `${field} is not a valid base58 Solana public key`)
  if (composerProgramId) assertNotComposer(trimmed, composerProgramId, field)
  return trimmed
}

function assertVenue(value: unknown, field: string): RebalanceVenue {
  if (typeof value !== 'string' || !REBALANCE_VENUE_SET.has(value)) {
    fail('INVALID_VENUE', `${field} must be one of: ${REBALANCE_VENUES.join(', ')}`)
  }
  return value as RebalanceVenue
}

function validateRawInstruction(
  raw: unknown,
  label: string,
  owner: string,
  composerProgramId: string,
  allowExtraSigners = false,
): RawComposeInstruction {
  if (!isRecord(raw)) fail('INVALID_INSTRUCTION', `${label} must be an object`)
  const programId = assertPubkey(raw.programId, `${label}.programId`, composerProgramId)
  if (!Array.isArray(raw.keys)) fail('INVALID_INSTRUCTION', `${label}.keys must be an array`)
  if (raw.keys.length > LIMITS.stepAccounts) {
    fail('TOO_MANY_ACCOUNTS', `${label}.keys exceeds maximum of ${LIMITS.stepAccounts} accounts`)
  }
  const keys = raw.keys.map((k, idx) => {
    if (!isRecord(k)) fail('INVALID_INSTRUCTION', `${label}.keys[${idx}] must be an object`)
    const pubkey = assertPubkey(k.pubkey, `${label}.keys[${idx}].pubkey`, composerProgramId)
    if (typeof k.isSigner !== 'boolean' || typeof k.isWritable !== 'boolean') {
      fail('INVALID_INSTRUCTION', `${label}.keys[${idx}] requires boolean isSigner and isWritable`)
    }
    if (!allowExtraSigners && k.isSigner && pubkey !== owner) {
      fail('UNEXPECTED_SIGNER', `${label}.keys[${idx}] requires a non-owner signer; composed steps may only be signed by owner`)
    }
    return { pubkey, isSigner: k.isSigner, isWritable: k.isWritable }
  })
  if (typeof raw.data !== 'string' || !B64_RE.test(raw.data)) {
    fail('INVALID_INSTRUCTION_DATA', `${label}.data must be valid base64`)
  }
  const bytes = Buffer.from(raw.data, 'base64')
  if (bytes.length > LIMITS.stepData) {
    fail('STEP_DATA_TOO_LARGE', `${label}.data exceeds maximum of ${LIMITS.stepData} bytes`)
  }
  return { programId, keys, data: bytes.toString('base64') }
}

function validateRangeSpec(raw: unknown, targetVenue: RebalanceVenue): RebalanceRangeSpec {
  if (raw === undefined) {
    return targetVenue === 'meteora-dlmm'
      ? { binCount: 40, strategy: 'spot' }
      : { rangeWidthPct: 20, wrapSol: true }
  }
  if (!isRecord(raw)) fail('INVALID_RANGE', 'newRange must be an object')
  const spec: RebalanceRangeSpec = {}

  if (raw.rangeWidthPct !== undefined) {
    if (typeof raw.rangeWidthPct !== 'number' || !Number.isFinite(raw.rangeWidthPct) || raw.rangeWidthPct < 0.1 || raw.rangeWidthPct > 500) {
      fail('INVALID_RANGE', 'newRange.rangeWidthPct must be a finite number between 0.1 and 500')
    }
    spec.rangeWidthPct = raw.rangeWidthPct
  }
  if (raw.lowerPrice !== undefined) {
    if (typeof raw.lowerPrice !== 'number' || !Number.isFinite(raw.lowerPrice) || raw.lowerPrice <= 0) {
      fail('INVALID_RANGE', 'newRange.lowerPrice must be a positive finite number')
    }
    spec.lowerPrice = raw.lowerPrice
  }
  if (raw.upperPrice !== undefined) {
    if (typeof raw.upperPrice !== 'number' || !Number.isFinite(raw.upperPrice) || raw.upperPrice <= 0) {
      fail('INVALID_RANGE', 'newRange.upperPrice must be a positive finite number')
    }
    spec.upperPrice = raw.upperPrice
  }
  if (spec.lowerPrice !== undefined && spec.upperPrice !== undefined && spec.lowerPrice >= spec.upperPrice) {
    fail('INVALID_RANGE', 'newRange.lowerPrice must be strictly less than newRange.upperPrice')
  }
  if (raw.currentPrice !== undefined) {
    if (typeof raw.currentPrice !== 'number' || !Number.isFinite(raw.currentPrice) || raw.currentPrice <= 0) {
      fail('INVALID_RANGE', 'newRange.currentPrice must be a positive finite number')
    }
    spec.currentPrice = raw.currentPrice
  }
  if (raw.tickLower !== undefined) {
    if (!Number.isSafeInteger(raw.tickLower) || raw.tickLower < MIN_TICK || raw.tickLower > MAX_TICK) {
      fail('INVALID_RANGE', `newRange.tickLower must be an integer within [${MIN_TICK}, ${MAX_TICK}]`)
    }
    spec.tickLower = raw.tickLower
  }
  if (raw.tickUpper !== undefined) {
    if (!Number.isSafeInteger(raw.tickUpper) || raw.tickUpper < MIN_TICK || raw.tickUpper > MAX_TICK) {
      fail('INVALID_RANGE', `newRange.tickUpper must be an integer within [${MIN_TICK}, ${MAX_TICK}]`)
    }
    spec.tickUpper = raw.tickUpper
  }
  if (spec.tickLower !== undefined && spec.tickUpper !== undefined && spec.tickLower >= spec.tickUpper) {
    fail('INVALID_RANGE', 'newRange.tickLower must be strictly less than newRange.tickUpper')
  }
  if (raw.binCount !== undefined) {
    if (!Number.isInteger(raw.binCount) || raw.binCount < 1 || raw.binCount > MAX_DLMM_BINS) {
      fail('INVALID_RANGE', `newRange.binCount must be an integer between 1 and ${MAX_DLMM_BINS}`)
    }
    spec.binCount = raw.binCount
  }
  if (raw.minBinId !== undefined) {
    if (!Number.isSafeInteger(raw.minBinId) || raw.minBinId < MIN_TICK || raw.minBinId > MAX_TICK) {
      fail('INVALID_RANGE', `newRange.minBinId must be an integer within [${MIN_TICK}, ${MAX_TICK}]`)
    }
    spec.minBinId = raw.minBinId
  }
  if (raw.maxBinId !== undefined) {
    if (!Number.isSafeInteger(raw.maxBinId) || raw.maxBinId < MIN_TICK || raw.maxBinId > MAX_TICK) {
      fail('INVALID_RANGE', `newRange.maxBinId must be an integer within [${MIN_TICK}, ${MAX_TICK}]`)
    }
    spec.maxBinId = raw.maxBinId
  }
  if (spec.minBinId !== undefined && spec.maxBinId !== undefined) {
    if (spec.minBinId > spec.maxBinId) fail('INVALID_RANGE', 'newRange.minBinId must be <= newRange.maxBinId')
    if (spec.maxBinId - spec.minBinId + 1 > MAX_DLMM_BINS) {
      fail('INVALID_RANGE', `DLMM bin span cannot exceed ${MAX_DLMM_BINS} bins in a single transaction`)
    }
  }
  if (raw.activeBinId !== undefined) {
    if (!Number.isSafeInteger(raw.activeBinId) || raw.activeBinId < MIN_TICK || raw.activeBinId > MAX_TICK) {
      fail('INVALID_RANGE', `newRange.activeBinId must be an integer within [${MIN_TICK}, ${MAX_TICK}]`)
    }
    spec.activeBinId = raw.activeBinId
  }
  if (raw.strategy !== undefined) {
    if (typeof raw.strategy !== 'string' || !DLMM_STRATEGIES.has(raw.strategy)) {
      fail('INVALID_RANGE', 'newRange.strategy must be spot, curve, or bid-ask')
    }
    spec.strategy = raw.strategy as 'spot' | 'curve' | 'bid-ask'
  }
  if (raw.targetRatioBpsA !== undefined) {
    if (!Number.isInteger(raw.targetRatioBpsA) || raw.targetRatioBpsA < 0 || raw.targetRatioBpsA > 10_000) {
      fail('INVALID_RANGE', 'newRange.targetRatioBpsA must be an integer between 0 and 10000')
    }
    spec.targetRatioBpsA = raw.targetRatioBpsA
  }
  if (raw.wrapSol !== undefined) {
    if (typeof raw.wrapSol !== 'boolean') fail('INVALID_RANGE', 'newRange.wrapSol must be a boolean')
    spec.wrapSol = raw.wrapSol
  }
  if (
    targetVenue === 'meteora-dlmm' &&
    spec.binCount === undefined &&
    spec.minBinId === undefined &&
    spec.maxBinId === undefined
  ) {
    spec.binCount = 40
    spec.strategy ??= 'spot'
  } else if (
    targetVenue !== 'meteora-dlmm' &&
    spec.rangeWidthPct === undefined &&
    spec.lowerPrice === undefined &&
    spec.upperPrice === undefined &&
    spec.tickLower === undefined &&
    spec.tickUpper === undefined
  ) {
    spec.rangeWidthPct = 20
  }
  return spec
}

export function validateRebalanceInput(
  body: unknown,
  composerProgramId: string = LP_ZAP_DECLARED_PROGRAM_ID,
): ValidatedRebalanceInput {
  if (!isRecord(body)) fail('INVALID_BODY', 'Request body must be a JSON object')

  const ownerRaw = body.owner !== undefined ? body.owner : body.wallet
  const owner = assertPubkey(ownerRaw, body.owner !== undefined ? 'owner' : 'wallet', composerProgramId)
  const venue = body.venue === undefined ? 'raydium-clmm' : assertVenue(body.venue, 'venue')
  const targetVenue = body.targetVenue === undefined ? venue : assertVenue(body.targetVenue, 'targetVenue')
  const pool = assertPubkey(body.pool, 'pool', composerProgramId)
  const targetPool = body.targetPool === undefined ? pool : assertPubkey(body.targetPool, 'targetPool', composerProgramId)
  const position = body.position === undefined ? undefined : assertPubkey(body.position, 'position', composerProgramId)
  const mintA = body.mintA === undefined ? undefined : assertPubkey(body.mintA, 'mintA', composerProgramId)
  const mintB = body.mintB === undefined ? undefined : assertPubkey(body.mintB, 'mintB', composerProgramId)
  if (mintA && mintB && mintA === mintB) fail('DUPLICATE_MINT', 'mintA and mintB must be different tokens')

  let tokenProgramA: string | undefined
  if (body.tokenProgramA !== undefined) {
    tokenProgramA = assertPubkey(body.tokenProgramA, 'tokenProgramA', composerProgramId)
    if (!TOKEN_PROGRAMS.has(tokenProgramA)) fail('INVALID_TOKEN_PROGRAM', 'tokenProgramA must be SPL Token or Token-2022')
  }
  let tokenProgramB: string | undefined
  if (body.tokenProgramB !== undefined) {
    tokenProgramB = assertPubkey(body.tokenProgramB, 'tokenProgramB', composerProgramId)
    if (!TOKEN_PROGRAMS.has(tokenProgramB)) fail('INVALID_TOKEN_PROGRAM', 'tokenProgramB must be SPL Token or Token-2022')
  }

  const removeBps = body.removeBps === undefined ? 10_000 : body.removeBps
  if (typeof removeBps !== 'number' || !Number.isInteger(removeBps) || removeBps < 1 || removeBps > 10_000) {
    fail('INVALID_REMOVE_BPS', 'removeBps must be an integer between 1 and 10000')
  }

  let liquidity: string | undefined
  if (body.liquidity !== undefined) {
    if (!isPosUintStr(body.liquidity) || BigInt(body.liquidity) >= (1n << 128n)) {
      fail('INVALID_LIQUIDITY', 'liquidity must be a positive u128 integer string')
    }
    liquidity = body.liquidity
  }

  const slippageBps = body.slippageBps === undefined ? 100 : body.slippageBps
  if (typeof slippageBps !== 'number' || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 1000) {
    fail('INVALID_SLIPPAGE', 'slippageBps must be an integer between 0 and 1000')
  }

  const rebalanceToleranceBps = body.rebalanceToleranceBps === undefined ? 50 : body.rebalanceToleranceBps
  if (
    typeof rebalanceToleranceBps !== 'number' ||
    !Number.isInteger(rebalanceToleranceBps) ||
    rebalanceToleranceBps < 0 ||
    rebalanceToleranceBps > 5000
  ) {
    fail('INVALID_TOLERANCE', 'rebalanceToleranceBps must be an integer between 0 and 5000')
  }

  const rawVersion = body.transactionVersion === undefined ? '0' : body.transactionVersion
  if (rawVersion !== '0' && rawVersion !== '1') {
    fail('INVALID_TX_VERSION', 'transactionVersion must be "0" or "1"')
  }
  const transactionVersion = rawVersion

  const rawMode = body.mode === undefined ? 'atomic' : body.mode
  if (rawMode !== 'atomic' && rawMode !== 'plan') {
    fail('INVALID_MODE', 'mode must be "atomic" or "plan"')
  }
  const mode = rawMode

  const simulate = body.simulate === undefined ? true : body.simulate
  if (typeof simulate !== 'boolean') fail('INVALID_OPTION', 'simulate must be a boolean')

  const requireAtomic = body.requireAtomic === undefined ? false : body.requireAtomic
  if (typeof requireAtomic !== 'boolean') fail('INVALID_OPTION', 'requireAtomic must be a boolean')

  const computeUnitLimit = body.computeUnitLimit === undefined ? 1_200_000 : body.computeUnitLimit
  if (
    typeof computeUnitLimit !== 'number' ||
    !Number.isInteger(computeUnitLimit) ||
    computeUnitLimit < 100_000 ||
    computeUnitLimit > 1_400_000
  ) {
    fail('INVALID_COMPUTE_LIMIT', 'computeUnitLimit must be an integer between 100000 and 1400000')
  }

  let recentBlockhash: string | undefined
  if (body.recentBlockhash !== undefined) {
    recentBlockhash = assertPubkey(body.recentBlockhash, 'recentBlockhash')
  }

  let rawRange: unknown = body.newRange
  if (
    body.rangeWidthBps !== undefined ||
    body.lowerTick !== undefined ||
    body.upperTick !== undefined
  ) {
    if (rawRange !== undefined && !isRecord(rawRange)) fail('INVALID_RANGE', 'newRange must be an object')
    const merged: Record<string, unknown> = isRecord(rawRange) ? { ...rawRange } : {}
    if (body.rangeWidthBps !== undefined) {
      if (
        typeof body.rangeWidthBps !== 'number' ||
        !Number.isInteger(body.rangeWidthBps) ||
        body.rangeWidthBps < 10 ||
        body.rangeWidthBps > 50_000
      ) {
        fail('INVALID_RANGE', 'rangeWidthBps must be an integer between 10 and 50000')
      }
      if (merged.rangeWidthPct === undefined) merged.rangeWidthPct = body.rangeWidthBps / 100
    }
    if (body.lowerTick !== undefined && merged.tickLower === undefined) merged.tickLower = body.lowerTick
    if (body.upperTick !== undefined && merged.tickUpper === undefined) merged.tickUpper = body.upperTick
    rawRange = merged
  }
  const newRange = validateRangeSpec(rawRange, targetVenue)

  let currentBalances: RebalanceBalancesInput | undefined
  if (body.currentBalances !== undefined) {
    if (!isRecord(body.currentBalances)) fail('INVALID_BALANCES', 'currentBalances must be an object')
    const rawA = body.currentBalances.amountARaw
    const rawB = body.currentBalances.amountBRaw
    if (!isUintStr(rawA) || BigInt(rawA) > U64_MAX) fail('INVALID_BALANCES', 'currentBalances.amountARaw must be a u64 integer string')
    if (!isUintStr(rawB) || BigInt(rawB) > U64_MAX) fail('INVALID_BALANCES', 'currentBalances.amountBRaw must be a u64 integer string')
    if (BigInt(rawA) === 0n && BigInt(rawB) === 0n) fail('INVALID_BALANCES', 'At least one of amountARaw or amountBRaw must be positive')
    const decA = body.currentBalances.decimalsA === undefined ? (mintA === SOL_MINT ? 9 : 6) : body.currentBalances.decimalsA
    const decB = body.currentBalances.decimalsB === undefined ? (mintB === SOL_MINT ? 9 : 6) : body.currentBalances.decimalsB
    if (typeof decA !== 'number' || !Number.isInteger(decA) || decA < 0 || decA > 18) {
      fail('INVALID_BALANCES', 'currentBalances.decimalsA must be an integer between 0 and 18')
    }
    if (typeof decB !== 'number' || !Number.isInteger(decB) || decB < 0 || decB > 18) {
      fail('INVALID_BALANCES', 'currentBalances.decimalsB must be an integer between 0 and 18')
    }
    let spotPrice: number | undefined
    if (body.currentBalances.spotPrice !== undefined) {
      if (typeof body.currentBalances.spotPrice !== 'number' || !Number.isFinite(body.currentBalances.spotPrice) || body.currentBalances.spotPrice <= 0) {
        fail('INVALID_BALANCES', 'currentBalances.spotPrice must be a positive finite number')
      }
      spotPrice = body.currentBalances.spotPrice
    }
    currentBalances = { amountARaw: rawA, amountBRaw: rawB, decimalsA: decA, decimalsB: decB, spotPrice }
  }

  let customSteps: CustomRebalanceStepInput[] | undefined
  if (body.customSteps !== undefined) {
    if (!Array.isArray(body.customSteps) || body.customSteps.length === 0) {
      fail('INVALID_STEPS', 'customSteps must be a non-empty array of 1 to 8 steps')
    }
    if (body.customSteps.length > LIMITS.steps) {
      fail('TOO_MANY_STEPS', `customSteps exceeds the maximum of ${LIMITS.steps} composed steps`)
    }
    customSteps = body.customSteps.map((step, i) => {
      if (!isRecord(step)) fail('INVALID_STEPS', `customSteps[${i}] must be an object`)
      let phase: 'remove' | 'swap' | 'add' | undefined
      if (step.phase !== undefined) {
        if (step.phase !== 'remove' && step.phase !== 'swap' && step.phase !== 'add') {
          fail('INVALID_STEPS', `customSteps[${i}].phase must be remove, swap, or add`)
        }
        phase = step.phase
      }
      const action = validateRawInstruction(step.action, `customSteps[${i}].action`, owner, composerProgramId)
      const actionBytesLen = Buffer.from(action.data, 'base64').length

      let setup: RawComposeInstruction[] | undefined
      if (step.setup !== undefined) {
        if (!Array.isArray(step.setup) || step.setup.length > MAX_SETUP_CLEANUP) {
          fail('INVALID_STEPS', `customSteps[${i}].setup must list at most ${MAX_SETUP_CLEANUP} instructions`)
        }
        setup = step.setup.map((ix, j) => validateRawInstruction(ix, `customSteps[${i}].setup[${j}]`, owner, composerProgramId))
      }

      let cleanup: RawComposeInstruction[] | undefined
      if (step.cleanup !== undefined) {
        if (!Array.isArray(step.cleanup) || step.cleanup.length > MAX_SETUP_CLEANUP) {
          fail('INVALID_STEPS', `customSteps[${i}].cleanup must list at most ${MAX_SETUP_CLEANUP} instructions`)
        }
        cleanup = step.cleanup.map((ix, j) => validateRawInstruction(ix, `customSteps[${i}].cleanup[${j}]`, owner, composerProgramId))
      }

      let amountFrom: ZapComposeStep['amountFrom']
      if (step.amountFrom !== undefined) {
        if (!Array.isArray(step.amountFrom) || step.amountFrom.length > LIMITS.patches) {
          fail('TOO_MANY_PATCHES', `customSteps[${i}].amountFrom exceeds maximum of ${LIMITS.patches} patches`)
        }
        amountFrom = step.amountFrom.map((p, j) => {
          if (!isRecord(p)) fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}] must be an object`)
          const account = assertPubkey(p.account, `customSteps[${i}].amountFrom[${j}].account`, composerProgramId)
          if (typeof p.dataOffset !== 'number' || !Number.isInteger(p.dataOffset) || p.dataOffset < 0 || p.dataOffset + 8 > actionBytesLen) {
            fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].dataOffset lies outside step action data`)
          }
          if (typeof p.step !== 'number' || !Number.isInteger(p.step) || p.step < 0 || p.step >= i) {
            fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].step must reference an earlier step (< ${i})`)
          }
          const modeVal = p.mode === undefined ? 0 : p.mode
          if (modeVal !== 0 && modeVal !== 1 && modeVal !== 2 && modeVal !== 3) {
            fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].mode must be 0, 1, 2, or 3`)
          }
          const numVal = p.num === undefined ? 0 : p.num
          const denVal = p.den === undefined ? 0 : p.den
          if (typeof numVal !== 'number' || !Number.isInteger(numVal) || numVal < 0 || numVal > U32_MAX) {
            fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].num must be a u32 integer`)
          }
          if (typeof denVal !== 'number' || !Number.isInteger(denVal) || denVal < 0 || denVal > U32_MAX) {
            fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].den must be a u32 integer`)
          }
          if ((modeVal === 1 || modeVal === 2) && denVal === 0) {
            fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].den must be non-zero for scaled patch modes`)
          }
          let subVal = 0n
          if (p.sub !== undefined) {
            if (!isUintStr(String(p.sub)) || BigInt(String(p.sub)) > U64_MAX) {
              fail('INVALID_PATCH', `customSteps[${i}].amountFrom[${j}].sub must be a u64 integer`)
            }
            subVal = BigInt(String(p.sub))
          }
          return { dataOffset: p.dataOffset, account, step: p.step, mode: modeVal as PatchMode, num: numVal, den: denVal, sub: subVal }
        })
      }

      let output: ZapComposeStep['output'] = null
      if (step.output !== undefined && step.output !== null) {
        if (!isRecord(step.output)) fail('INVALID_OUTPUT', `customSteps[${i}].output must be an object or null`)
        const account = assertPubkey(step.output.account, `customSteps[${i}].output.account`, composerProgramId)
        const mint = assertPubkey(step.output.mint, `customSteps[${i}].output.mint`, composerProgramId)
        let tokenProgram: string | undefined
        if (step.output.tokenProgram !== undefined) {
          tokenProgram = assertPubkey(step.output.tokenProgram, `customSteps[${i}].output.tokenProgram`, composerProgramId)
          if (!TOKEN_PROGRAMS.has(tokenProgram)) {
            fail('INVALID_TOKEN_PROGRAM', `customSteps[${i}].output.tokenProgram must be SPL Token or Token-2022`)
          }
        }
        output = { account, mint, ...(tokenProgram ? { tokenProgram } : {}) }
      }

      return { phase, action, ...(setup ? { setup } : {}), ...(cleanup ? { cleanup } : {}), ...(amountFrom ? { amountFrom } : {}), output }
    })
  }

  const checks: { account: string; kind: 'min' | 'max'; bound: bigint }[] = []
  if (body.checks !== undefined) {
    if (!Array.isArray(body.checks) || body.checks.length > LIMITS.checks) {
      fail('TOO_MANY_CHECKS', `checks must be an array of at most ${LIMITS.checks} entries`)
    }
    for (let i = 0; i < body.checks.length; i++) {
      const c = body.checks[i]
      if (!isRecord(c)) fail('INVALID_CHECK', `checks[${i}] must be an object`)
      const account = assertPubkey(c.account, `checks[${i}].account`, composerProgramId)
      if (c.kind !== 'min' && c.kind !== 'max') fail('INVALID_CHECK', `checks[${i}].kind must be "min" or "max"`)
      if (typeof c.bound !== 'string' || !/^-?(0|[1-9][0-9]{0,18})$/.test(c.bound)) {
        fail('INVALID_CHECK', `checks[${i}].bound must be a signed i64 integer string`)
      }
      const bound = BigInt(c.bound)
      if (bound < I64_MIN || bound > I64_MAX) fail('INVALID_CHECK', `checks[${i}].bound must fit in i64`)
      checks.push({ account, kind: c.kind, bound })
    }
  }

  return {
    owner,
    venue,
    targetVenue,
    pool,
    targetPool,
    position,
    mintA,
    mintB,
    tokenProgramA,
    tokenProgramB,
    removeBps,
    liquidity,
    slippageBps,
    rebalanceToleranceBps,
    transactionVersion,
    mode,
    simulate,
    requireAtomic,
    computeUnitLimit,
    recentBlockhash,
    newRange,
    currentBalances,
    customSteps,
    checks,
  }
}

// ---- CLMM / DLMM target ratio & re-ratio swap math --------------------------

/** Compute target Token A value share in [0, 1] for a concentrated range.
 * - Explicit targetRatioBpsA takes precedence.
 * - CLMM price bounds (lowerPrice < upperPrice) + currentPrice use exact
 *   sqrt-price concentrated liquidity math: dx = 1/sqrt(P) - 1/sqrt(Pb), dy = sqrt(P) - sqrt(Pa).
 * - DLMM bin bounds (minBinId <= maxBinId) + activeBinId split bins above/below active.
 * - Symmetric rangeWidthPct / binCount defaults to 0.50 (50/50 around active price). */
export function computeTargetShareA(range: RebalanceRangeSpec, fallbackSpotPrice?: number | null): number {
  if (range.targetRatioBpsA !== undefined) return range.targetRatioBpsA / 10_000
  const spot = range.currentPrice ?? fallbackSpotPrice ?? null
  if (range.lowerPrice !== undefined && range.upperPrice !== undefined && spot !== null && spot > 0) {
    if (spot <= range.lowerPrice) return 1
    if (spot >= range.upperPrice) return 0
    const sqrtP = Math.sqrt(spot)
    const sqrtPa = Math.sqrt(range.lowerPrice)
    const sqrtPb = Math.sqrt(range.upperPrice)
    const dx = 1 / sqrtP - 1 / sqrtPb
    const dy = sqrtP - sqrtPa
    const valueAInB = dx * spot
    const total = valueAInB + dy
    if (total > 0 && Number.isFinite(total)) return Math.min(1, Math.max(0, valueAInB / total))
  }
  if (range.minBinId !== undefined && range.maxBinId !== undefined && range.activeBinId !== undefined) {
    if (range.activeBinId < range.minBinId) return 1
    if (range.activeBinId > range.maxBinId) return 0
    const above = range.maxBinId - range.activeBinId + 0.5
    const below = range.activeBinId - range.minBinId + 0.5
    return Math.min(1, Math.max(0, above / (above + below)))
  }
  return 0.5
}

/** Deterministic re-ratio swap planner between withdrawn (amountARaw, amountBRaw)
 * and target concentrated range allocation, accounting for lp-zap's 1 bp fee. */
export function computeRebalanceRatio(params: {
  mintA: string
  mintB: string
  amountARaw: bigint
  amountBRaw: bigint
  decimalsA: number
  decimalsB: number
  spotPrice: number | null // UI units of B per 1 UI unit of A
  range: RebalanceRangeSpec
  toleranceBps: number
}): RebalanceRatioPlan {
  const { mintA, mintB, amountARaw, amountBRaw, decimalsA, decimalsB, range, toleranceBps } = params
  const spotPrice = params.spotPrice ?? range.currentPrice ?? null
  const targetShareA = computeTargetShareA(range, spotPrice)
  const targetShareB = 1 - targetShareA

  const uiA = Number(amountARaw) / 10 ** decimalsA
  const uiB = Number(amountBRaw) / 10 ** decimalsB

  if (spotPrice === null || !Number.isFinite(spotPrice) || spotPrice <= 0) {
    // Without spot price, only single-sided extreme ranges can be inferred cleanly;
    // otherwise assume withdrawn pair is balanced or wait for live quote.
    const curA = amountARaw === 0n && amountBRaw === 0n ? 0.5 : amountBRaw === 0n ? 1 : amountARaw === 0n ? 0 : 0.5
    const driftBps = Math.round(Math.abs(curA - targetShareA) * 10_000)
    if (driftBps <= toleranceBps || (amountARaw > 0n && amountBRaw > 0n)) {
      return {
        targetShareA: Number(targetShareA.toFixed(6)),
        targetShareB: Number(targetShareB.toFixed(6)),
        currentShareA: Number(curA.toFixed(6)),
        currentShareB: Number((1 - curA).toFixed(6)),
        driftBps,
        direction: 'none',
        swapInputMint: null,
        swapOutputMint: null,
        swapAmountRaw: '0',
        expectedOutputGrossRaw: '0',
        composerFeeRaw: '0',
        expectedOutputNetRaw: '0',
        postSwapAmountARaw: amountARaw.toString(),
        postSwapAmountBRaw: amountBRaw.toString(),
        spotPriceUsed: null,
      }
    }
    // Single-sided position rebalancing into a two-sided range: swap (1 - targetShare) of the held side
    if (amountARaw > 0n && amountBRaw === 0n) {
      const swapBps = BigInt(Math.round(targetShareB * 10_000))
      const buffered = (amountARaw * swapBps / 10_000n) * (10_000n - SWAP_FEE_BUFFER_BPS) / 10_000n
      return {
        targetShareA: Number(targetShareA.toFixed(6)),
        targetShareB: Number(targetShareB.toFixed(6)),
        currentShareA: 1,
        currentShareB: 0,
        driftBps,
        direction: buffered > 0n ? 'A_TO_B' : 'none',
        swapInputMint: buffered > 0n ? mintA : null,
        swapOutputMint: buffered > 0n ? mintB : null,
        swapAmountRaw: buffered.toString(),
        expectedOutputGrossRaw: '0',
        composerFeeRaw: '0',
        expectedOutputNetRaw: '0',
        postSwapAmountARaw: (amountARaw - buffered).toString(),
        postSwapAmountBRaw: '0',
        spotPriceUsed: null,
      }
    }
    const swapBps = BigInt(Math.round(targetShareA * 10_000))
    const buffered = (amountBRaw * swapBps / 10_000n) * (10_000n - SWAP_FEE_BUFFER_BPS) / 10_000n
    return {
      targetShareA: Number(targetShareA.toFixed(6)),
      targetShareB: Number(targetShareB.toFixed(6)),
      currentShareA: 0,
      currentShareB: 1,
      driftBps,
      direction: buffered > 0n ? 'B_TO_A' : 'none',
      swapInputMint: buffered > 0n ? mintB : null,
      swapOutputMint: buffered > 0n ? mintA : null,
      swapAmountRaw: buffered.toString(),
      expectedOutputGrossRaw: '0',
      composerFeeRaw: '0',
      expectedOutputNetRaw: '0',
      postSwapAmountARaw: '0',
      postSwapAmountBRaw: (amountBRaw - buffered).toString(),
      spotPriceUsed: null,
    }
  }

  const valueAInB = uiA * spotPrice
  const valueBInB = uiB
  const totalValueInB = valueAInB + valueBInB
  if (totalValueInB <= 0 || !Number.isFinite(totalValueInB)) {
    return {
      targetShareA: Number(targetShareA.toFixed(6)),
      targetShareB: Number(targetShareB.toFixed(6)),
      currentShareA: 0,
      currentShareB: 0,
      driftBps: 0,
      direction: 'none',
      swapInputMint: null,
      swapOutputMint: null,
      swapAmountRaw: '0',
      expectedOutputGrossRaw: '0',
      composerFeeRaw: '0',
      expectedOutputNetRaw: '0',
      postSwapAmountARaw: amountARaw.toString(),
      postSwapAmountBRaw: amountBRaw.toString(),
      spotPriceUsed: spotPrice,
    }
  }

  const currentShareA = valueAInB / totalValueInB
  const currentShareB = 1 - currentShareA
  const driftBps = Math.round(Math.abs(currentShareA - targetShareA) * 10_000)

  if (driftBps <= toleranceBps) {
    return {
      targetShareA: Number(targetShareA.toFixed(6)),
      targetShareB: Number(targetShareB.toFixed(6)),
      currentShareA: Number(currentShareA.toFixed(6)),
      currentShareB: Number(currentShareB.toFixed(6)),
      driftBps,
      direction: 'none',
      swapInputMint: null,
      swapOutputMint: null,
      swapAmountRaw: '0',
      expectedOutputGrossRaw: '0',
      composerFeeRaw: '0',
      expectedOutputNetRaw: '0',
      postSwapAmountARaw: amountARaw.toString(),
      postSwapAmountBRaw: amountBRaw.toString(),
      spotPriceUsed: spotPrice,
    }
  }

  const targetValueAInB = totalValueInB * targetShareA
  if (valueAInB > targetValueAInB) {
    const excessAInB = valueAInB - targetValueAInB
    const excessAUi = excessAInB / spotPrice
    let swapRaw = BigInt(Math.floor(excessAUi * 10 ** decimalsA))
    if (swapRaw > amountARaw) swapRaw = amountARaw
    if (swapRaw <= 0n) {
      return {
        targetShareA: Number(targetShareA.toFixed(6)),
        targetShareB: Number(targetShareB.toFixed(6)),
        currentShareA: Number(currentShareA.toFixed(6)),
        currentShareB: Number(currentShareB.toFixed(6)),
        driftBps,
        direction: 'none',
        swapInputMint: null,
        swapOutputMint: null,
        swapAmountRaw: '0',
        expectedOutputGrossRaw: '0',
        composerFeeRaw: '0',
        expectedOutputNetRaw: '0',
        postSwapAmountARaw: amountARaw.toString(),
        postSwapAmountBRaw: amountBRaw.toString(),
        spotPriceUsed: spotPrice,
      }
    }
    const estGrossB = BigInt(Math.floor((Number(swapRaw) / 10 ** decimalsA) * spotPrice * 10 ** decimalsB))
    const fee = composerFee(estGrossB)
    const netB = afterComposerFee(estGrossB)
    return {
      targetShareA: Number(targetShareA.toFixed(6)),
      targetShareB: Number(targetShareB.toFixed(6)),
      currentShareA: Number(currentShareA.toFixed(6)),
      currentShareB: Number(currentShareB.toFixed(6)),
      driftBps,
      direction: 'A_TO_B',
      swapInputMint: mintA,
      swapOutputMint: mintB,
      swapAmountRaw: swapRaw.toString(),
      expectedOutputGrossRaw: estGrossB.toString(),
      composerFeeRaw: fee.toString(),
      expectedOutputNetRaw: netB.toString(),
      postSwapAmountARaw: (amountARaw - swapRaw).toString(),
      postSwapAmountBRaw: (amountBRaw + netB).toString(),
      spotPriceUsed: spotPrice,
    }
  } else {
    const excessBUi = targetValueAInB - valueAInB
    let swapRaw = BigInt(Math.floor(excessBUi * 10 ** decimalsB))
    if (swapRaw > amountBRaw) swapRaw = amountBRaw
    if (swapRaw <= 0n) {
      return {
        targetShareA: Number(targetShareA.toFixed(6)),
        targetShareB: Number(targetShareB.toFixed(6)),
        currentShareA: Number(currentShareA.toFixed(6)),
        currentShareB: Number(currentShareB.toFixed(6)),
        driftBps,
        direction: 'none',
        swapInputMint: null,
        swapOutputMint: null,
        swapAmountRaw: '0',
        expectedOutputGrossRaw: '0',
        composerFeeRaw: '0',
        expectedOutputNetRaw: '0',
        postSwapAmountARaw: amountARaw.toString(),
        postSwapAmountBRaw: amountBRaw.toString(),
        spotPriceUsed: spotPrice,
      }
    }
    const estGrossA = BigInt(Math.floor((Number(swapRaw) / 10 ** decimalsB) / spotPrice * 10 ** decimalsA))
    const fee = composerFee(estGrossA)
    const netA = afterComposerFee(estGrossA)
    return {
      targetShareA: Number(targetShareA.toFixed(6)),
      targetShareB: Number(targetShareB.toFixed(6)),
      currentShareA: Number(currentShareA.toFixed(6)),
      currentShareB: Number(currentShareB.toFixed(6)),
      driftBps,
      direction: 'B_TO_A',
      swapInputMint: mintB,
      swapOutputMint: mintA,
      swapAmountRaw: swapRaw.toString(),
      expectedOutputGrossRaw: estGrossA.toString(),
      composerFeeRaw: fee.toString(),
      expectedOutputNetRaw: netA.toString(),
      postSwapAmountARaw: (amountARaw + netA).toString(),
      postSwapAmountBRaw: (amountBRaw - swapRaw).toString(),
      spotPriceUsed: spotPrice,
    }
  }
}

// ---- Generalized offset proof & 3-phase rebalance assembly ------------------

function deltaBound(data: Buffer, limitRaw: unknown): AddPatch | null {
  if (!isUintStr(limitRaw)) return null
  const dataOffset = locateU64(data, BigInt(limitRaw))
  return dataOffset === null ? null : { dataOffset, mode: 0 }
}

function ratioBound(data: Buffer, value: unknown, anchor: bigint): AddPatch | null {
  if (!isUintStr(value)) return null
  const dataOffset = locateU64(data, BigInt(value))
  const ratio = u32Ratio(BigInt(value), anchor)
  return dataOffset === null || !ratio ? null : { dataOffset, mode: 1, ...ratio }
}

/** Pair-agnostic venue add proof for CLMM / DLMM deposits (works for any
 * anchorMint/counterMint pair, not just WSOL pairs). */
export function proveRebalanceAdd(
  instructions: RawInstruction[],
  quote: any,
  anchorMint: string,
  counterMint: string,
): { index: number; patches: AddPatch[] } | null {
  const debitOf = (mint: string) =>
    (Array.isArray(quote?.amounts) ? quote.amounts : []).find(
      (a: any) => a && typeof a === 'object' && a.mint === mint && a.direction === 'debit' && isUintStr(a.expectedRaw),
    )
  const anchor = debitOf(anchorMint)
  const counter = debitOf(counterMint)
  if (!anchor || BigInt(anchor.expectedRaw) <= 0n) return null
  const expected = BigInt(anchor.expectedRaw)
  const liquidity = isPosUintStr(quote?.details?.liquidity) ? BigInt(quote.details.liquidity) : null
  const liquidityRatio = liquidity && liquidity > 0n ? u32Ratio(liquidity, expected) : null

  let found: { index: number; patches: AddPatch[] } | null = null
  for (let index = 0; index < instructions.length; index++) {
    const data = Buffer.from(instructions[index].data, 'base64')
    let patches: AddPatch[] | null = null
    if (liquidityRatio && liquidity !== null) {
      const liquidityOffset = locateU64(data, liquidity)
      if (liquidityOffset === null) continue
      patches = [{ dataOffset: liquidityOffset, mode: 1, ...liquidityRatio }]
      const bound = deltaBound(data, anchor.limitRaw)
      if (bound && bound.dataOffset !== liquidityOffset) patches.push(bound)
      const scaled = ratioBound(data, counter?.limitRaw, expected)
      if (scaled && scaled.dataOffset !== liquidityOffset && (!bound || scaled.dataOffset !== bound.dataOffset)) {
        patches.push(scaled)
      }
    } else {
      const anchorOffset = locateU64(data, expected)
      if (anchorOffset === null) continue
      patches = [{ dataOffset: anchorOffset, mode: 0 }]
      const scaled = ratioBound(data, counter?.expectedRaw, expected)
      if (scaled && scaled.dataOffset !== anchorOffset) patches.push(scaled)
    }
    if (found) return null
    found = { index, patches }
  }
  return found
}

const dropBudget = (instructions: RawInstruction[]) =>
  instructions.filter(ix => ix.programId !== ComputeBudgetProgram.programId.toBase58())

const deriveAta = (owner: string, mint: string, tokenProgram: string) =>
  getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    false,
    new PublicKey(tokenProgram),
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58()

export interface RebalanceAssemblyInput {
  owner: string
  composerProgramId: string
  remove: { instructions: RawInstruction[] }
  swap?: {
    instructions: RawInstruction[]
    amountIn: bigint
    minOut: bigint
    inputMint: string
    inputTokenProgram: string
    outputMint: string
    outputTokenProgram: string
    /** Ratio of swap input to withdrawn input delta (if patching swap from remove delta). */
    patchFromRemoveRatio?: { num: number; den: number } | null
  } | null
  add: {
    instructions: RawInstruction[]
    quote: any
    anchorMint: string
    anchorTokenProgram: string
    counterMint: string
  }
}

export interface RebalanceAssemblyResult {
  steps: ZapComposeStep[]
  phases: ('remove' | 'swap' | 'add')[]
  provenSwapPatches: number
  provenAddPatches: number
}

/** Assemble withdraw + optional re-ratio swap + open new range into one
 * lp-zap compose step sequence (<= 8 steps). Rejects self-composition and
 * refuses unprovable patches rather than guessing byte offsets. */
export function assembleRebalanceCompose(input: RebalanceAssemblyInput): RebalanceAssemblyResult | null {
  const removeIxs = dropBudget(input.remove.instructions)
  const addIxs = dropBudget(input.add.instructions)
  if (!removeIxs.length || !addIxs.length) return null

  const checkSelf = (ixs: RawInstruction[]) => {
    for (const ix of ixs) {
      if (isComposerProgram(ix.programId, input.composerProgramId)) return true
      if (ix.keys.some(k => isComposerProgram(k.pubkey, input.composerProgramId))) return true
    }
    return false
  }
  if (checkSelf(removeIxs) || checkSelf(addIxs)) return null
  if (input.swap && checkSelf(input.swap.instructions)) return null

  const steps: ZapComposeStep[] = []
  const phases: ('remove' | 'swap' | 'add')[] = []
  let provenSwapPatches = 0
  let provenAddPatches = 0

  for (const action of removeIxs) {
    steps.push({ action })
    phases.push('remove')
  }

  let anchorStepIndex = 0
  let anchorAta = deriveAta(input.owner, input.add.anchorMint, input.add.anchorTokenProgram)

  if (input.swap) {
    const swapIxs = dropBudget(input.swap.instructions)
    const swapProof = proveVenueSwap(swapIxs, input.swap.amountIn, input.swap.minOut)
    if (!swapProof) return null
    const swapOutAta = deriveAta(input.owner, input.swap.outputMint, input.swap.outputTokenProgram)
    const swapInAta = deriveAta(input.owner, input.swap.inputMint, input.swap.inputTokenProgram)
    const swapPatches: NonNullable<ZapComposeStep['amountFrom']> = []

    if (input.swap.patchFromRemoveRatio) {
      const minRatio = u32Ratio(input.swap.minOut, input.swap.amountIn)
      if (minRatio) {
        const { num, den } = input.swap.patchFromRemoveRatio
        swapPatches.push({
          dataOffset: swapProof.amountInOffset,
          account: swapInAta,
          step: 0,
          mode: num === den ? 0 : 1,
          ...(num === den ? {} : { num, den }),
        })
        // Scale minOut conservatively by (swapInRatio * minOutRatio) if exact/dyadic fits u32
        const combinedMin = u32Ratio(BigInt(num) * BigInt(minRatio.num), BigInt(den) * BigInt(minRatio.den))
        if (combinedMin) {
          swapPatches.push({
            dataOffset: swapProof.minOutOffset,
            account: swapInAta,
            step: 0,
            mode: 1,
            ...combinedMin,
          })
        }
        provenSwapPatches = swapPatches.length
      }
    }

    const swapStepIndex = steps.length
    steps.push({
      action: swapIxs[swapProof.index],
      setup: swapIxs.slice(0, swapProof.index),
      cleanup: swapIxs.slice(swapProof.index + 1),
      ...(swapPatches.length ? { amountFrom: swapPatches } : {}),
      output: {
        account: swapOutAta,
        mint: input.swap.outputMint,
        tokenProgram: input.swap.outputTokenProgram,
      },
    })
    phases.push('swap')
    if (input.add.anchorMint === input.swap.outputMint) {
      anchorStepIndex = swapStepIndex
      anchorAta = swapOutAta
    }
  }

  const addProof = proveRebalanceAdd(addIxs, input.add.quote, input.add.anchorMint, input.add.counterMint)
  if (!addProof) return null
  provenAddPatches = addProof.patches.length

  steps.push({
    action: addIxs[addProof.index],
    setup: addIxs.slice(0, addProof.index),
    cleanup: addIxs.slice(addProof.index + 1),
    amountFrom: addProof.patches.map(patch => ({
      ...patch,
      account: anchorAta,
      step: anchorStepIndex,
    })),
  })
  phases.push('add')

  if (steps.length > LIMITS.steps) return null
  return { steps, phases, provenSwapPatches, provenAddPatches }
}

// ---- RPC helpers ------------------------------------------------------------

function createRpcCaller(ctx: X402HandlerContext) {
  const svc = isRecord(ctx.services) ? ctx.services : undefined
  const rpcFn = ctx.rpc ?? (typeof svc?.rpc === 'function' ? (svc.rpc as X402HandlerContext['rpc']) : undefined)
  const fetcher = ctx.fetch ?? (typeof svc?.fetch === 'function' ? (svc.fetch as typeof fetch) : undefined) ?? solanaRpcFetch
  const rpcUrl = ctx.rpcUrl ?? (typeof svc?.rpcUrl === 'string' ? svc.rpcUrl : undefined) ?? config.solanaQuoteRpc ?? config.solanaRpc

  return async function rpc(method: string, params: unknown[]): Promise<any> {
    if (rpcFn) return rpcFn(method, params)
    if (!rpcUrl) fail('RPC_UNAVAILABLE', 'Solana RPC is not configured on this server', 503)
    let res: Response
    try {
      res = await fetcher(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      fail('RPC_UNAVAILABLE', 'Solana RPC is temporarily unavailable; retry shortly', 503)
    }
    if (!res.ok) {
      fail('RPC_UNAVAILABLE', res.status === 429 ? 'Solana RPC rate limited; retry shortly' : 'Solana RPC returned an upstream error', res.status === 429 ? 429 : 503)
    }
    let data: any
    try {
      data = await res.json()
    } catch {
      fail('RPC_INVALID', 'Solana RPC returned invalid JSON', 502)
    }
    if (!isRecord(data) || data.error) {
      fail('RPC_ERROR', 'Solana RPC request failed; retry shortly', 502)
    }
    return data.result
  }
}

async function fetchBlockhash(
  rpc: (method: string, params: unknown[]) => Promise<any>,
  fallbackBlockhash?: string,
): Promise<{ blockhash: string; lastValidBlockHeight: number; source: 'rpc' | 'supplied' }> {
  if (fallbackBlockhash) {
    return { blockhash: fallbackBlockhash, lastValidBlockHeight: 0, source: 'supplied' }
  }
  const res = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
  const val = isRecord(res?.value) ? res.value : res
  const blockhash = typeof val?.blockhash === 'string' ? val.blockhash : ''
  const height = Number(val?.lastValidBlockHeight ?? 0)
  if (!validPublicKey(blockhash) || !Number.isSafeInteger(height) || height < 0) {
    fail('BLOCKHASH_UNAVAILABLE', 'Could not obtain a valid recent blockhash', 502)
  }
  return { blockhash, lastValidBlockHeight: height, source: 'rpc' }
}

async function simulateEncodedTx(
  rpc: (method: string, params: unknown[]) => Promise<any>,
  txBase64: string,
): Promise<{ ok: boolean; err: unknown; logs: string[]; unitsConsumed: number | null; fee: number }> {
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
    const value = isRecord(res?.value) ? res.value : {}
    return {
      ok: value.err === null,
      err: value.err ?? null,
      logs: Array.isArray(value.logs) ? value.logs.slice(0, 64).map(l => sanitizeErrorMessage(String(l))) : [],
      unitsConsumed: typeof value.unitsConsumed === 'number' && Number.isFinite(value.unitsConsumed) ? value.unitsConsumed : null,
      fee: 5_000,
    }
  } catch (e) {
    return {
      ok: false,
      err: sanitizeErrorMessage(e instanceof Error ? e.message : 'Simulation unavailable'),
      logs: [],
      unitsConsumed: null,
      fee: 5_000,
    }
  }
}

function buildNewRangeParams(targetVenue: RebalanceVenue, range: RebalanceRangeSpec): Record<string, string | number | boolean> {
  const parameters: Record<string, string | number | boolean> = {}
  if (range.wrapSol !== undefined) parameters.wrapSol = range.wrapSol
  else if (targetVenue === 'raydium-clmm') parameters.wrapSol = true

  if (targetVenue === 'meteora-dlmm') {
    if (range.minBinId !== undefined) parameters.minBinId = range.minBinId
    if (range.maxBinId !== undefined) parameters.maxBinId = range.maxBinId
    if (range.binCount !== undefined) parameters.binCount = range.binCount
    if (range.strategy !== undefined) parameters.strategy = range.strategy
  } else {
    if (range.lowerPrice !== undefined) parameters.lowerPrice = range.lowerPrice
    if (range.upperPrice !== undefined) parameters.upperPrice = range.upperPrice
    if (range.tickLower !== undefined) parameters.tickLower = range.tickLower
    if (range.tickUpper !== undefined) parameters.tickUpper = range.tickUpper
    if (range.rangeWidthPct !== undefined) parameters.rangeWidthPct = range.rangeWidthPct
  }
  return parameters
}

// ---- Main Handler -----------------------------------------------------------

export async function handleLpRebalance(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const svc = isRecord(ctx.services) ? ctx.services : undefined
    const rawComposerId = ctx.composerProgramId ?? (typeof svc?.composerProgramId === 'string' ? svc.composerProgramId : undefined)
    const composerProgramId =
      typeof rawComposerId === 'string' && validPublicKey(rawComposerId)
        ? rawComposerId
        : (config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID)
    const composerPubkey = new PublicKey(composerProgramId)
    const input = validateRebalanceInput(body, composerProgramId)
    const now = ctx.now ?? (typeof svc?.now === 'function' ? (svc.now as () => number) : undefined) ?? Date.now
    const rpc = createRpcCaller(ctx)
    const warnings: string[] = []

    const poolStatsLoader =
      ctx.poolStats ??
      (typeof svc?.poolStats === 'function' ? (svc.poolStats as X402HandlerContext['poolStats']) : undefined) ??
      ((v: PoolStatsVenue, p: string) =>
        fetchPoolStats(v, p, (ctx.fetch ?? (typeof svc?.fetch === 'function' ? (svc.fetch as typeof fetch) : undefined) ?? fetch) as any, { now }).catch(() => null))

    // ---- Path 1: Custom / pre-built steps atomic composition ----------------
    if (input.customSteps) {
      const mintA = input.mintA ?? SOL_MINT
      const mintB = input.mintB ?? NATIVE_MINT.toBase58()
      const ratioPlan = input.currentBalances
        ? computeRebalanceRatio({
            mintA,
            mintB,
            amountARaw: BigInt(input.currentBalances.amountARaw),
            amountBRaw: BigInt(input.currentBalances.amountBRaw),
            decimalsA: input.currentBalances.decimalsA,
            decimalsB: input.currentBalances.decimalsB,
            spotPrice: input.currentBalances.spotPrice ?? input.newRange.currentPrice ?? null,
            range: input.newRange,
            toleranceBps: input.rebalanceToleranceBps,
          })
        : null

      const composeChecks: ComposeCheckInput[] = input.checks.map(c => ({
        watch: new PublicKey(c.account),
        kind: c.kind,
        bound: c.bound,
      }))

      let composed
      try {
        composed = composeZap(input.customSteps, {
          programId: composerPubkey,
          payer: new PublicKey(input.owner),
          checks: composeChecks,
        })
      } catch (err) {
        if (err instanceof ComposeError) {
          return { status: 400, body: { ok: false, code: 'COMPOSE_INVALID', error: sanitizeErrorMessage(err.message) } }
        }
        throw err
      }

      const decoded = decodeCompose(Buffer.from(composed.compose.data))
      const patchCount = decoded.steps.reduce((acc, s) => acc + s.patches.length, 0)
      const feeSteps = decoded.steps.filter(s => s.fee !== null).length

      if (input.mode === 'plan') {
        return {
          status: 200,
          body: {
            ok: true,
            mode: 'plan',
            composed: false,
            owner: input.owner,
            venue: input.venue,
            targetVenue: input.targetVenue,
            pool: input.pool,
            targetPool: input.targetPool,
            position: input.position ?? null,
            composerProgramId,
            programId: composerProgramId,
            composerFeeBps: Number(FEE_BPS),
            feeBps: Number(FEE_BPS),
            composerFeeRecipient: FEE_RECIPIENT.toBase58(),
            plan: {
              oldPosition: { venue: input.venue, pool: input.pool, position: input.position ?? null, removeBps: input.removeBps },
              newRange: { venue: input.targetVenue, pool: input.targetPool, ...input.newRange },
              ratioCalculation: ratioPlan,
              phases: input.customSteps.map((s, idx) => ({ index: idx, phase: s.phase ?? 'custom', programId: s.action.programId })),
            },
            rebalancePlan: {
              oldPosition: { venue: input.venue, pool: input.pool, position: input.position ?? null, removeBps: input.removeBps },
              newRange: { venue: input.targetVenue, pool: input.targetPool, ...input.newRange },
              ratioCalculation: ratioPlan,
              phases: input.customSteps.map((s, idx) => ({ index: idx, phase: s.phase ?? 'custom', programId: s.action.programId })),
            },
            stepCount: decoded.steps.length,
            watchCount: decoded.watch.length,
            patchCount,
            checkCount: decoded.checks.length,
            feeSteps,
            transaction: null,
            txBase64: null,
            transactions: [],
            transactionVersion: input.transactionVersion,
            signers: [input.owner],
            warnings,
          },
        }
      }

      const bh = await fetchBlockhash(rpc, input.recentBlockhash)
      let wire: string
      try {
        wire = buildComposedTransaction({
          payer: new PublicKey(input.owner),
          blockhash: bh.blockhash,
          version: input.transactionVersion,
          programId: composerPubkey,
          before: composed.before,
          compose: composed.compose,
          after: composed.after,
          computeUnitLimit: input.computeUnitLimit,
        })
      } catch (err) {
        return {
          status: 422,
          body: {
            ok: false,
            code: 'TX_ENCODING_FAILED',
            error: sanitizeErrorMessage(err instanceof Error ? err.message : 'Could not encode composed transaction'),
          },
        }
      }

      const simulation = input.simulate ? await simulateEncodedTx(rpc, wire) : undefined
      const builtAtMs = now()

      return {
        status: 200,
        body: {
          ok: true,
          mode: 'atomic',
          composed: true,
          owner: input.owner,
          venue: input.venue,
          targetVenue: input.targetVenue,
          pool: input.pool,
          targetPool: input.targetPool,
          position: input.position ?? null,
          composerProgramId,
          programId: composerProgramId,
          composerFeeBps: Number(FEE_BPS),
          feeBps: Number(FEE_BPS),
          composerFeeRecipient: FEE_RECIPIENT.toBase58(),
          plan: {
            oldPosition: { venue: input.venue, pool: input.pool, position: input.position ?? null, removeBps: input.removeBps },
            newRange: { venue: input.targetVenue, pool: input.targetPool, ...input.newRange },
            ratioCalculation: ratioPlan,
            phases: input.customSteps.map((s, idx) => ({ index: idx, phase: s.phase ?? 'custom', programId: s.action.programId })),
          },
          rebalancePlan: {
            oldPosition: { venue: input.venue, pool: input.pool, position: input.position ?? null, removeBps: input.removeBps },
            newRange: { venue: input.targetVenue, pool: input.targetPool, ...input.newRange },
            ratioCalculation: ratioPlan,
            phases: input.customSteps.map((s, idx) => ({ index: idx, phase: s.phase ?? 'custom', programId: s.action.programId })),
          },
          stepCount: decoded.steps.length,
          watchCount: decoded.watch.length,
          patchCount,
          checkCount: decoded.checks.length,
          feeSteps,
          transaction: wire,
          txBase64: wire,
          transactions: [
            {
              transaction: wire,
              transactionVersion: input.transactionVersion,
              lastValidBlockHeight: bh.lastValidBlockHeight,
              expectedSigners: [input.owner],
            },
          ],
          transactionVersion: input.transactionVersion,
          blockhash: bh.blockhash,
          lastValidBlockHeight: bh.lastValidBlockHeight,
          builtAtMs,
          expiresAtMs: builtAtMs + 60_000,
          bytes: Buffer.from(wire, 'base64').length,
          signers: [input.owner],
          ...(simulation ? { simulation } : {}),
          warnings,
        },
      }
    }

    // ---- Path 2: Deterministic plan-only without live router ----------------
    const router = (ctx.router ?? (isRecord(svc?.router) ? (svc.router as X402RouterBridge) : undefined))
    if (!router || !router.liquidityQuote) {
      if (input.mode === 'plan') {
        if (!input.mintA || !input.mintB) {
          fail('MISSING_MINTS', 'mintA and mintB are required for standalone plan mode')
        }
        const balances = input.currentBalances ?? {
          amountARaw: '0',
          amountBRaw: '0',
          decimalsA: input.mintA === SOL_MINT ? 9 : 6,
          decimalsB: input.mintB === SOL_MINT ? 9 : 6,
          spotPrice: input.newRange.currentPrice,
        }
        const ratioPlan = computeRebalanceRatio({
          mintA: input.mintA,
          mintB: input.mintB,
          amountARaw: BigInt(balances.amountARaw),
          amountBRaw: BigInt(balances.amountBRaw),
          decimalsA: balances.decimalsA,
          decimalsB: balances.decimalsB,
          spotPrice: balances.spotPrice ?? input.newRange.currentPrice ?? null,
          range: input.newRange,
          toleranceBps: input.rebalanceToleranceBps,
        })
        const stats = await poolStatsLoader(input.targetVenue, input.targetPool).catch(() => null)
        return {
          status: 200,
          body: {
            ok: true,
            mode: 'plan',
            composed: false,
            owner: input.owner,
            venue: input.venue,
            targetVenue: input.targetVenue,
            pool: input.pool,
            targetPool: input.targetPool,
            position: input.position ?? null,
            composerProgramId,
            programId: composerProgramId,
            composerFeeBps: Number(FEE_BPS),
            feeBps: Number(FEE_BPS),
            composerFeeRecipient: FEE_RECIPIENT.toBase58(),
            plan: {
              oldPosition: {
                venue: input.venue,
                pool: input.pool,
                position: input.position ?? null,
                mintA: input.mintA,
                mintB: input.mintB,
                removeBps: input.removeBps,
              },
              newRange: {
                venue: input.targetVenue,
                pool: input.targetPool,
                parameters: buildNewRangeParams(input.targetVenue, input.newRange),
                ...input.newRange,
              },
              poolStats: stats,
              ratioCalculation: ratioPlan,
            },
            rebalancePlan: {
              oldPosition: {
                venue: input.venue,
                pool: input.pool,
                position: input.position ?? null,
                mintA: input.mintA,
                mintB: input.mintB,
                removeBps: input.removeBps,
              },
              newRange: {
                venue: input.targetVenue,
                pool: input.targetPool,
                parameters: buildNewRangeParams(input.targetVenue, input.newRange),
                ...input.newRange,
              },
              poolStats: stats,
              ratioCalculation: ratioPlan,
              phases: [
                { index: 0, phase: 'remove', venue: input.venue, programId: VENUE_PROGRAM_IDS[input.venue] },
                ...(ratioPlan.direction !== 'none'
                  ? [{ index: 1, phase: 'swap', inputMint: ratioPlan.swapInputMint, outputMint: ratioPlan.swapOutputMint, amountRaw: ratioPlan.swapAmountRaw }]
                  : []),
                {
                  index: ratioPlan.direction !== 'none' ? 2 : 1,
                  phase: 'add',
                  venue: input.targetVenue,
                  programId: VENUE_PROGRAM_IDS[input.targetVenue],
                },
              ],
            },
            stepCount: ratioPlan.direction !== 'none' ? 3 : 2,
            watchCount: ratioPlan.direction !== 'none' ? 2 : 1,
            patchCount: 0,
            checkCount: input.checks.length,
            feeSteps: ratioPlan.direction !== 'none' ? 1 : 0,
            transaction: null,
            txBase64: null,
            transactions: [],
            transactionVersion: input.transactionVersion,
            signers: [input.owner],
            warnings,
          },
        }
      }
      fail('ROUTER_UNAVAILABLE', 'Liquidity router is not configured; provide customSteps or set mode to "plan"', 503)
    }

    // ---- Path 3: Live Router 3-Phase Atomic Rebalance -----------------------
    let resolvedPosition: HoldingPosition
    if (router.liquidityPositions && (!input.position || !input.mintA || !input.mintB)) {
      const listed = parsePositions(
        await router.liquidityPositions({ owner: input.owner, venue: input.venue, pool: input.pool }),
      )
      resolvedPosition = resolvePosition(
        listed.positions.map(p => ({ ...p, venue: routingVenue(p.venue) })),
        { venue: input.venue, pool: input.pool, position: input.position },
      )
    } else {
      if (!input.position || !input.mintA || !input.mintB) {
        fail('MISSING_POSITION', 'position, mintA, and mintB are required when position discovery is unavailable')
      }
      resolvedPosition = {
        venue: input.venue,
        pool: input.pool,
        position: input.position,
        mintA: input.mintA,
        mintB: input.mintB,
        ...(input.liquidity ? { liquidity: input.liquidity, removalMode: 'liquidity' as const } : { removalMode: 'percentage' as const }),
      }
    }

    const mintA = input.mintA ?? resolvedPosition.mintA
    const mintB = input.mintB ?? resolvedPosition.mintB
    assertNotComposer(mintA, composerProgramId, 'position.mintA')
    assertNotComposer(mintB, composerProgramId, 'position.mintB')
    assertNotComposer(resolvedPosition.position, composerProgramId, 'position')

    // Phase 1: Quote withdrawal of old range
    const rmIntent = removeIntent(resolvedPosition, input.owner, input.slippageBps, input.transactionVersion)
    if (input.removeBps < 10_000) {
      if (rmIntent.parameters && 'removeBps' in rmIntent.parameters) {
        rmIntent.parameters.removeBps = input.removeBps
      } else if (typeof rmIntent.liquidity === 'string' && isPosUintStr(rmIntent.liquidity)) {
        const partial = (BigInt(rmIntent.liquidity) * BigInt(input.removeBps)) / 10_000n
        if (partial <= 0n) fail('INVALID_REMOVE_BPS', 'Partial removeBps produces zero removable liquidity')
        rmIntent.liquidity = partial.toString()
      }
    }
    const removeQuote = await router.liquidityQuote(rmIntent)

    const creditOf = (q: any, mint: string) =>
      (Array.isArray(q?.amounts) ? q.amounts : []).find(
        (a: any) => isRecord(a) && a.mint === mint && a.direction === 'credit' && isUintStr(a.expectedRaw),
      )
    const creditA = creditOf(removeQuote, mintA)
    const creditB = creditOf(removeQuote, mintB)

    const withdrawnARaw = creditA
      ? BigInt(creditA.expectedRaw)
      : input.currentBalances
        ? BigInt(input.currentBalances.amountARaw)
        : 0n
    const withdrawnBRaw = creditB
      ? BigInt(creditB.expectedRaw)
      : input.currentBalances
        ? BigInt(input.currentBalances.amountBRaw)
        : 0n
    const decimalsA = Number.isInteger(creditA?.decimals) ? creditA.decimals : (input.currentBalances?.decimalsA ?? (mintA === SOL_MINT ? 9 : 6))
    const decimalsB = Number.isInteger(creditB?.decimals) ? creditB.decimals : (input.currentBalances?.decimalsB ?? (mintB === SOL_MINT ? 9 : 6))

    if (withdrawnARaw === 0n && withdrawnBRaw === 0n) {
      fail('EMPTY_WITHDRAWAL', 'Old position quote returned zero withdrawable token amounts', 409)
    }

    // Determine spot price for ratio calculation (from input, range, or quote probe)
    let spotPrice = input.currentBalances?.spotPrice ?? input.newRange.currentPrice ?? null
    if (spotPrice === null && router.quote && withdrawnARaw > 0n) {
      try {
        const probeRaw = (10n ** BigInt(Math.min(decimalsA, 6))).toString()
        const probe = await router.quote(
          new URLSearchParams({
            inputMint: mintA,
            outputMint: mintB,
            amount: probeRaw,
            slippageBps: String(input.slippageBps),
            swapMode: 'ExactIn',
            transactionVersion: input.transactionVersion,
          }),
        )
        if (isPosUintStr(probe?.outAmount)) {
          const outUi = Number(probe.outAmount) / 10 ** decimalsB
          const inUi = Number(probeRaw) / 10 ** decimalsA
          if (inUi > 0 && outUi > 0 && Number.isFinite(outUi / inUi)) spotPrice = outUi / inUi
        }
      } catch {
        // Proceed with fallback ratio calculation
      }
    }

    // Phase 2: Re-ratio swap calculation & quote
    const ratioPlan = computeRebalanceRatio({
      mintA,
      mintB,
      amountARaw: withdrawnARaw,
      amountBRaw: withdrawnBRaw,
      decimalsA,
      decimalsB,
      spotPrice,
      range: input.newRange,
      toleranceBps: input.rebalanceToleranceBps,
    })

    let swapQuoteRes: any = null
    let postSwapARaw = BigInt(ratioPlan.postSwapAmountARaw)
    let postSwapBRaw = BigInt(ratioPlan.postSwapAmountBRaw)

    if (ratioPlan.direction !== 'none' && BigInt(ratioPlan.swapAmountRaw) > 0n) {
      if (!router.quote) {
        fail('SWAP_ROUTER_UNAVAILABLE', 'Swap router is required for re-ratio swap', 503)
      }
      swapQuoteRes = await router.quote(
        new URLSearchParams({
          inputMint: ratioPlan.swapInputMint!,
          outputMint: ratioPlan.swapOutputMint!,
          amount: ratioPlan.swapAmountRaw,
          slippageBps: String(input.slippageBps),
          swapMode: 'ExactIn',
          transactionVersion: input.transactionVersion,
        }),
      )
      const quotedGrossOut = BigInt(swapQuoteRes.outAmount)
      const feeRaw = composerFee(quotedGrossOut)
      const quotedNetOut = afterComposerFee(quotedGrossOut)
      ratioPlan.expectedOutputGrossRaw = quotedGrossOut.toString()
      ratioPlan.composerFeeRaw = feeRaw.toString()
      ratioPlan.expectedOutputNetRaw = quotedNetOut.toString()
      if (ratioPlan.direction === 'A_TO_B') {
        postSwapARaw = withdrawnARaw - BigInt(ratioPlan.swapAmountRaw)
        postSwapBRaw = withdrawnBRaw + quotedNetOut
      } else {
        postSwapARaw = withdrawnARaw + quotedNetOut
        postSwapBRaw = withdrawnBRaw - BigInt(ratioPlan.swapAmountRaw)
      }
      ratioPlan.postSwapAmountARaw = postSwapARaw.toString()
      ratioPlan.postSwapAmountBRaw = postSwapBRaw.toString()
    }

    // Phase 3: Quote new range deposit
    const newRangeParams = buildNewRangeParams(input.targetVenue, input.newRange)
    const addIntent = {
      venue: input.targetVenue,
      operation: 'add',
      owner: input.owner,
      pool: input.targetPool,
      mintA,
      mintB,
      amountA: postSwapARaw.toString(),
      amountB: postSwapBRaw.toString(),
      slippageBps: input.slippageBps,
      parameters: newRangeParams,
      transactionVersion: input.transactionVersion,
    }
    const addQuote = await router.liquidityQuote(addIntent)

    const rebalancePlan = {
      oldPosition: {
        venue: input.venue,
        pool: input.pool,
        position: resolvedPosition.position,
        mintA,
        mintB,
        removeBps: input.removeBps,
        withdrawnARaw: withdrawnARaw.toString(),
        withdrawnBRaw: withdrawnBRaw.toString(),
      },
      withdraw: {
        quoteId: removeQuote.quoteId,
        amounts: removeQuote.amounts,
      },
      ratioCalculation: ratioPlan,
      swap: swapQuoteRes
        ? {
            inputMint: ratioPlan.swapInputMint,
            outputMint: ratioPlan.swapOutputMint,
            inAmount: swapQuoteRes.inAmount,
            outAmount: swapQuoteRes.outAmount,
            minOut: swapQuoteRes.otherAmountThreshold,
            composerFeeRaw: ratioPlan.composerFeeRaw,
            netOutAfterComposerFeeRaw: ratioPlan.expectedOutputNetRaw,
          }
        : null,
      newRange: {
        venue: input.targetVenue,
        pool: input.targetPool,
        quoteId: addQuote.quoteId,
        parameters: newRangeParams,
        amounts: addQuote.amounts,
        ...input.newRange,
      },
    }

    if (input.mode === 'plan') {
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'plan',
          composed: false,
          owner: input.owner,
          venue: input.venue,
          targetVenue: input.targetVenue,
          pool: input.pool,
          targetPool: input.targetPool,
          position: resolvedPosition.position,
          composerProgramId,
          programId: composerProgramId,
          composerFeeBps: Number(FEE_BPS),
          feeBps: Number(FEE_BPS),
          composerFeeRecipient: FEE_RECIPIENT.toBase58(),
          plan: rebalancePlan,
          rebalancePlan,
          stepCount: swapQuoteRes ? 3 : 2,
          watchCount: swapQuoteRes ? 2 : 1,
          patchCount: 0,
          checkCount: input.checks.length,
          feeSteps: swapQuoteRes ? 1 : 0,
          transaction: null,
          txBase64: null,
          transactions: [],
          transactionVersion: input.transactionVersion,
          signers: [input.owner],
          warnings,
        },
      }
    }

    // ---- Build all 3 phases & compose atomically through lp-zap -------------
    if (!router.liquidityBuild) {
      fail('ROUTER_UNAVAILABLE', 'Liquidity builder is not configured; set mode to "plan"', 503)
    }

    const builtRemove = await router.liquidityBuild({
      quoteId: removeQuote.quoteId,
      owner: input.owner,
      transactionVersion: input.transactionVersion,
    })
    let builtSwap: any = null
    if (swapQuoteRes) {
      if (!router.buildSwap) fail('SWAP_ROUTER_UNAVAILABLE', 'Swap builder is not configured', 503)
      builtSwap = await router.buildSwap({
        quoteResponse: swapQuoteRes,
        userPublicKey: input.owner,
        wrapAndUnwrapSol: true,
        transactionVersion: input.transactionVersion,
      })
      if (builtSwap?.composed === true) {
        fail('SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed (nested composed swap)', 400)
      }
    }
    const builtAdd = await router.liquidityBuild({
      quoteId: addQuote.quoteId,
      owner: input.owner,
      transactionVersion: input.transactionVersion,
    })

    const removeRawSets = (builtRemove.transactions ?? []).map((tx: any) => instructionsOf(tx.transaction))
    const addRawSets = (builtAdd.transactions ?? []).map((tx: any) => instructionsOf(tx.transaction))
    const swapRawIxs = builtSwap ? instructionsOf(builtSwap.swapTransaction) : null

    // Enforce zero self-composition even on router-built instructions
    const allBuiltIxs: RawInstruction[] = [
      ...removeRawSets.flatMap((x: RawInstruction[] | null) => x ?? []),
      ...(swapRawIxs ?? []),
      ...addRawSets.flatMap((x: RawInstruction[] | null) => x ?? []),
    ]
    for (const ix of allBuiltIxs) {
      assertNotComposer(ix.programId, composerProgramId, 'built instruction programId')
      for (const k of ix.keys) assertNotComposer(k.pubkey, composerProgramId, 'built instruction account')
    }

    const sequentialTxs = [
      ...(builtRemove.transactions ?? []).map((t: any) => ({ ...t, phase: 'remove' })),
      ...(builtSwap
        ? [{ transaction: builtSwap.swapTransaction, lastValidBlockHeight: builtSwap.lastValidBlockHeight, transactionVersion: input.transactionVersion, expectedSigners: [input.owner], phase: 'swap' }]
        : []),
      ...(builtAdd.transactions ?? []).map((t: any) => ({ ...t, phase: 'add' })),
    ]

    const fallbackToSequential = (reason: string) => {
      if (input.requireAtomic) {
        return { status: 422, body: { ok: false, code: 'ATOMIC_COMPOSE_UNAVAILABLE', error: sanitizeErrorMessage(reason) } }
      }
      warnings.push(sanitizeErrorMessage(reason))
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'sequential',
          composed: false,
          fallbackReason: sanitizeErrorMessage(reason),
          owner: input.owner,
          venue: input.venue,
          targetVenue: input.targetVenue,
          pool: input.pool,
          targetPool: input.targetPool,
          position: resolvedPosition.position,
          composerProgramId,
          programId: composerProgramId,
          composerFeeBps: Number(FEE_BPS),
          feeBps: Number(FEE_BPS),
          composerFeeRecipient: FEE_RECIPIENT.toBase58(),
          plan: rebalancePlan,
          rebalancePlan,
          stepCount: sequentialTxs.length,
          watchCount: 0,
          patchCount: 0,
          checkCount: 0,
          feeSteps: 0,
          transaction: null,
          txBase64: null,
          transactions: sequentialTxs,
          transactionVersion: input.transactionVersion,
          signers: [input.owner],
          warnings,
        },
      }
    }

    if (
      removeRawSets.some((x: RawInstruction[] | null) => x === null) ||
      addRawSets.some((x: RawInstruction[] | null) => x === null) ||
      (builtSwap && swapRawIxs === null)
    ) {
      return fallbackToSequential('One or more venue transactions depend on address lookup tables; serving sequential rebalance transactions')
    }

    const removeFlat: RawInstruction[] = removeRawSets.flat()
    const addFlat: RawInstruction[] = addRawSets.flat()
    const extraSignerFound = allBuiltIxs.some(ix => ix.keys.some(k => k.isSigner && k.pubkey !== input.owner))
    if (extraSignerFound) {
      return fallbackToSequential('Venue position instruction requires an additional ephemeral signer; serving sequential rebalance transactions')
    }

    // Resolve token programs for ATA derivation & composer fees
    const resolveTokenProg = async (mint: string, provided?: string): Promise<string> => {
      if (provided) return provided
      if (mint === SOL_MINT) return TOKEN_PROGRAM_ID.toBase58()
      try {
        return (await mintTokenProgram(rpc, mint)) ?? TOKEN_PROGRAM_ID.toBase58()
      } catch {
        return TOKEN_PROGRAM_ID.toBase58()
      }
    }
    const [tokenProgA, tokenProgB] = await Promise.all([
      resolveTokenProg(mintA, input.tokenProgramA),
      resolveTokenProg(mintB, input.tokenProgramB),
    ])

    const anchorMint = swapQuoteRes ? ratioPlan.swapOutputMint! : (withdrawnARaw > 0n ? mintA : mintB)
    const counterMint = anchorMint === mintA ? mintB : mintA
    const anchorTokenProgram = anchorMint === mintA ? tokenProgA : tokenProgB

    const swapInWithdrawn = swapQuoteRes
      ? (ratioPlan.swapInputMint === mintA ? withdrawnARaw : withdrawnBRaw)
      : 0n
    const patchFromRemoveRatio =
      swapQuoteRes && swapInWithdrawn > 0n
        ? u32Ratio(BigInt(builtSwap.quoteResponse.inAmount), swapInWithdrawn)
        : null

    const assembly = assembleRebalanceCompose({
      owner: input.owner,
      composerProgramId,
      remove: { instructions: removeFlat },
      swap: swapQuoteRes && swapRawIxs
        ? {
            instructions: swapRawIxs,
            amountIn: BigInt(builtSwap.quoteResponse.inAmount),
            minOut: BigInt(builtSwap.quoteResponse.otherAmountThreshold),
            inputMint: ratioPlan.swapInputMint!,
            inputTokenProgram: ratioPlan.swapInputMint === mintA ? tokenProgA : tokenProgB,
            outputMint: ratioPlan.swapOutputMint!,
            outputTokenProgram: ratioPlan.swapOutputMint === mintA ? tokenProgA : tokenProgB,
            patchFromRemoveRatio,
          }
        : null,
      add: {
        instructions: addFlat,
        quote: Array.isArray(builtAdd.quote?.amounts) ? builtAdd.quote : addQuote,
        anchorMint,
        anchorTokenProgram,
        counterMint,
      },
    })

    if (!assembly) {
      return fallbackToSequential('Could not prove all venue swap/deposit data offsets or step count exceeded 8; serving sequential rebalance transactions')
    }

    const composeChecks: ComposeCheckInput[] = input.checks.map(c => ({
      watch: new PublicKey(c.account),
      kind: c.kind,
      bound: c.bound,
    }))

    let composed
    try {
      composed = composeZap(assembly.steps, {
        programId: composerPubkey,
        payer: new PublicKey(input.owner),
        checks: composeChecks,
      })
    } catch (err) {
      return fallbackToSequential(err instanceof Error ? err.message : 'Compose layout limits exceeded')
    }

    const decoded = decodeCompose(Buffer.from(composed.compose.data))
    const bh = await fetchBlockhash(rpc, input.recentBlockhash)
    let wire: string
    try {
      wire = buildComposedTransaction({
        payer: new PublicKey(input.owner),
        blockhash: bh.blockhash,
        version: input.transactionVersion,
        programId: composerPubkey,
        before: composed.before,
        compose: composed.compose,
        after: composed.after,
        computeUnitLimit: input.computeUnitLimit,
      })
    } catch (err) {
      return fallbackToSequential(err instanceof Error ? err.message : 'Composed transaction exceeded version byte limit')
    }

    const simulation = input.simulate ? await simulateEncodedTx(rpc, wire) : undefined
    const builtAtMs = now()

    return {
      status: 200,
      body: {
        ok: true,
        mode: 'atomic',
        composed: true,
        owner: input.owner,
        venue: input.venue,
        targetVenue: input.targetVenue,
        pool: input.pool,
        targetPool: input.targetPool,
        position: resolvedPosition.position,
        newPosition: builtAdd.position ?? null,
        composerProgramId,
        programId: composerProgramId,
        composerFeeBps: Number(FEE_BPS),
        feeBps: Number(FEE_BPS),
        composerFeeRecipient: FEE_RECIPIENT.toBase58(),
        plan: rebalancePlan,
        rebalancePlan,
        phases: assembly.phases,
        stepCount: decoded.steps.length,
        watchCount: decoded.watch.length,
        patchCount: decoded.steps.reduce((acc, s) => acc + s.patches.length, 0),
        provenSwapPatches: assembly.provenSwapPatches,
        provenAddPatches: assembly.provenAddPatches,
        checkCount: decoded.checks.length,
        feeSteps: decoded.steps.filter(s => s.fee !== null).length,
        transaction: wire,
        txBase64: wire,
        transactions: [
          {
            transaction: wire,
            transactionVersion: input.transactionVersion,
            lastValidBlockHeight: bh.lastValidBlockHeight,
            expectedSigners: [input.owner],
          },
        ],
        transactionVersion: input.transactionVersion,
        blockhash: bh.blockhash,
        lastValidBlockHeight: bh.lastValidBlockHeight,
        builtAtMs,
        expiresAtMs: builtAtMs + 60_000,
        bytes: Buffer.from(wire, 'base64').length,
        signers: [input.owner],
        ...(simulation ? { simulation } : {}),
        warnings,
      },
    }
  } catch (err) {
    if (err instanceof RebalanceValidationError) {
      return {
        status: err.status,
        body: { ok: false, code: err.code, error: sanitizeErrorMessage(err.message) },
      }
    }
    if (err instanceof ComposeError) {
      return {
        status: 400,
        body: { ok: false, code: 'COMPOSE_ERROR', error: sanitizeErrorMessage(err.message) },
      }
    }
    const status =
      isRecord(err) && Number.isInteger(err.status) && Number(err.status) >= 400 && Number(err.status) < 600
        ? Number(err.status)
        : 503
    const msg =
      err instanceof Error && status < 500
        ? sanitizeErrorMessage(err.message)
        : 'Atomic LP rebalance service is temporarily unavailable; retry shortly'
    return {
      status,
      body: { ok: false, code: status >= 500 ? 'SERVICE_UNAVAILABLE' : 'REBALANCE_FAILED', error: msg },
    }
  }
}

// ---- x402 v2 Endpoint Descriptor --------------------------------------------

const SOL_USDC_EXAMPLE_OWNER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'
const EXAMPLE_POOL = '3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv'
const EXAMPLE_POSITION = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

export const lpRebalanceEndpoint: X402EndpointSpec = {
  id: 'lp-rebalance',
  path: '/api/x402/lp-zap/rebalance',
  method: 'POST',
  priceUsdcMicro: 800,
  summary: 'Rebalance Solana CLMM or DLMM LP range atomically',
  description:
    'Plans and compiles a single-transaction atomic CLMM/DLMM concentrated liquidity range rebalance through FTL lp-zap (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp on swap output): withdraws the old range, computes and executes the re-ratio swap with delta-patched amounts, opens the new range on Raydium CLMM, Orca Whirlpools, or Meteora DLMM, and simulates the unsigned transaction on live Solana state.',
  tags: ['solana', 'defi', 'lp-zap', 'clmm', 'dlmm', 'rebalance', 'composer', 'x402'],
  inputExample: {
    owner: SOL_USDC_EXAMPLE_OWNER,
    venue: 'raydium-clmm',
    pool: EXAMPLE_POOL,
    position: EXAMPLE_POSITION,
    mintA: SOL_MINT,
    mintB: USDC_MINT,
    removeBps: 10000,
    slippageBps: 75,
    newRange: {
      lowerPrice: 145,
      upperPrice: 175,
      currentPrice: 160,
      wrapSol: true,
    },
    transactionVersion: '0',
    mode: 'atomic',
    simulate: true,
  },
  outputExample: {
    ok: true,
    mode: 'atomic',
    composed: true,
    owner: SOL_USDC_EXAMPLE_OWNER,
    venue: 'raydium-clmm',
    targetVenue: 'raydium-clmm',
    pool: EXAMPLE_POOL,
    targetPool: EXAMPLE_POOL,
    position: EXAMPLE_POSITION,
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
    composerFeeBps: 1,
    composerFeeRecipient: FEE_RECIPIENT.toBase58(),
    stepCount: 3,
    watchCount: 2,
    patchCount: 4,
    feeSteps: 1,
    transaction: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
    transactionVersion: '0',
    blockhash: '11111111111111111111111111111111',
    lastValidBlockHeight: 330000000,
    signers: [SOL_USDC_EXAMPLE_OWNER],
    simulation: { ok: true, err: null, logs: [], unitsConsumed: 385000, fee: 5000 },
    warnings: [],
  },
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['owner', 'venue', 'pool'],
    properties: {
      owner: { type: 'string', minLength: 32, maxLength: 44, description: 'Wallet public key (sole signer; never custodial).' },
      venue: { type: 'string', enum: [...REBALANCE_VENUES], description: 'Source CLMM or DLMM venue.' },
      targetVenue: { type: 'string', enum: [...REBALANCE_VENUES], description: 'Optional destination CLMM/DLMM venue (defaults to venue).' },
      pool: { type: 'string', minLength: 32, maxLength: 44, description: 'Source CLMM/DLMM pool address.' },
      targetPool: { type: 'string', minLength: 32, maxLength: 44, description: 'Optional destination pool address (defaults to pool).' },
      position: { type: 'string', minLength: 32, maxLength: 44, description: 'Existing position pubkey/NFT mint (auto-resolved if omitted and single active position).' },
      mintA: { type: 'string', minLength: 32, maxLength: 44, description: 'Pool token A mint.' },
      mintB: { type: 'string', minLength: 32, maxLength: 44, description: 'Pool token B mint.' },
      tokenProgramA: { type: 'string', minLength: 32, maxLength: 44, description: 'Token or Token-2022 program ID for mintA.' },
      tokenProgramB: { type: 'string', minLength: 32, maxLength: 44, description: 'Token or Token-2022 program ID for mintB.' },
      removeBps: { type: 'integer', minimum: 1, maximum: 10000, default: 10000, description: 'Basis points of existing position liquidity to withdraw.' },
      liquidity: { type: 'string', pattern: '^[1-9][0-9]{0,38}$', description: 'Optional explicit u128 liquidity units to withdraw.' },
      slippageBps: { type: 'integer', minimum: 0, maximum: 1000, default: 100, description: 'Max slippage in basis points (0..1000).' },
      rebalanceToleranceBps: { type: 'integer', minimum: 0, maximum: 5000, default: 50, description: 'Skip re-ratio swap when allocation drift <= tolerance.' },
      transactionVersion: { type: 'string', enum: ['0', '1'], default: '0', description: 'Unsigned Solana transaction wire version.' },
      mode: { type: 'string', enum: ['atomic', 'plan'], default: 'atomic', description: 'Return full atomic composed tx or deterministic rebalance plan only.' },
      simulate: { type: 'boolean', default: true, description: 'Simulate composed transaction via RPC before returning.' },
      requireAtomic: { type: 'boolean', default: false, description: 'Return 422 instead of sequential fallback if atomic composition cannot prove all offsets.' },
      computeUnitLimit: { type: 'integer', minimum: 100000, maximum: 1400000, default: 1200000 },
      recentBlockhash: { type: 'string', minLength: 32, maxLength: 44, description: 'Optional blockhash override for deterministic offline assembly.' },
      newRange: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rangeWidthPct: { type: 'number', minimum: 0.1, maximum: 500 },
          lowerPrice: { type: 'number', exclusiveMinimum: 0 },
          upperPrice: { type: 'number', exclusiveMinimum: 0 },
          currentPrice: { type: 'number', exclusiveMinimum: 0 },
          tickLower: { type: 'integer', minimum: MIN_TICK, maximum: MAX_TICK },
          tickUpper: { type: 'integer', minimum: MIN_TICK, maximum: MAX_TICK },
          binCount: { type: 'integer', minimum: 1, maximum: MAX_DLMM_BINS },
          minBinId: { type: 'integer', minimum: MIN_TICK, maximum: MAX_TICK },
          maxBinId: { type: 'integer', minimum: MIN_TICK, maximum: MAX_TICK },
          activeBinId: { type: 'integer', minimum: MIN_TICK, maximum: MAX_TICK },
          strategy: { type: 'string', enum: ['spot', 'curve', 'bid-ask'] },
          targetRatioBpsA: { type: 'integer', minimum: 0, maximum: 10000 },
          wrapSol: { type: 'boolean' },
        },
      },
      currentBalances: {
        type: 'object',
        additionalProperties: false,
        required: ['amountARaw', 'amountBRaw'],
        properties: {
          amountARaw: { type: 'string', pattern: '^(0|[1-9][0-9]{0,19})$' },
          amountBRaw: { type: 'string', pattern: '^(0|[1-9][0-9]{0,19})$' },
          decimalsA: { type: 'integer', minimum: 0, maximum: 18 },
          decimalsB: { type: 'integer', minimum: 0, maximum: 18 },
          spotPrice: { type: 'number', exclusiveMinimum: 0 },
        },
      },
      customSteps: {
        type: 'array',
        minItems: 1,
        maxItems: LIMITS.steps,
        description: 'Optional 1..8 pre-built venue steps (withdraw/swap/add) to compose atomically through lp-zap.',
        items: { type: 'object' },
      },
      checks: {
        type: 'array',
        maxItems: LIMITS.checks,
        description: 'Optional final post-compose watch account balance delta checks.',
        items: {
          type: 'object',
          required: ['account', 'kind', 'bound'],
          properties: {
            account: { type: 'string', minLength: 32, maxLength: 44 },
            kind: { type: 'string', enum: ['min', 'max'] },
            bound: { type: 'string', pattern: '^-?(0|[1-9][0-9]{0,18})$' },
          },
        },
      },
    },
  },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: ['ok'],
    properties: {
      ok: { type: 'boolean' },
      mode: { type: 'string', enum: ['atomic', 'plan', 'sequential'] },
      composed: { type: 'boolean' },
      owner: { type: 'string' },
      venue: { type: 'string', enum: [...REBALANCE_VENUES] },
      targetVenue: { type: 'string', enum: [...REBALANCE_VENUES] },
      pool: { type: 'string' },
      targetPool: { type: 'string' },
      position: { type: ['string', 'null'] },
      composerProgramId: { type: 'string' },
      composerFeeBps: { type: 'integer' },
      composerFeeRecipient: { type: 'string' },
      rebalancePlan: { type: 'object' },
      stepCount: { type: 'integer', minimum: 0, maximum: 16 },
      watchCount: { type: 'integer', minimum: 0, maximum: LIMITS.watch },
      patchCount: { type: 'integer', minimum: 0 },
      checkCount: { type: 'integer', minimum: 0, maximum: LIMITS.checks },
      feeSteps: { type: 'integer', minimum: 0, maximum: LIMITS.steps },
      transaction: { type: ['string', 'null'] },
      transactions: { type: 'array', items: { type: 'object' } },
      transactionVersion: { type: 'string', enum: ['0', '1'] },
      blockhash: { type: 'string' },
      lastValidBlockHeight: { type: 'integer' },
      signers: { type: 'array', items: { type: 'string' } },
      simulation: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          err: {},
          logs: { type: 'array', items: { type: 'string' } },
          unitsConsumed: { type: ['integer', 'null'] },
          fee: { type: 'integer' },
        },
      },
      warnings: { type: 'array', items: { type: 'string' } },
      error: { type: 'string' },
      code: { type: 'string' },
    },
  },
  handler: handleLpRebalance,
}

export const endpoint: X402EndpointSpec = lpRebalanceEndpoint
export default lpRebalanceEndpoint
