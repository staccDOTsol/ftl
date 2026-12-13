// Specialized x402 v2 micro-API: POST /api/x402/lp-zap/out ($0.0005 / 500 micro-USDC).
// Builds a 1-tx atomic Solana LP Zap-Out (withdraw position + swap output leg(s)
// back to SOL or USDC atomically via mainnet lp-zap ETZVHjJs... at 1 bp fee)
// with live mainnet simulateTransaction verification and compact fee/slippage disclosures.
// Non-custodial: returns unsigned V0/V1 transactions for the owner wallet to sign.

import { ComputeBudgetProgram, PublicKey } from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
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
  type PatchMode,
  type ZapComposeStep,
} from '../../solana/compose.ts'
import {
  WSOL_MINT,
  assembleComposedZap,
  mintTokenProgram,
  proveVenueSwap,
  u32Ratio,
} from '../../solana/zap-compose.ts'
import {
  RequestError,
  SOL_MINT,
  instructionsOf,
  removeIntent,
  resolvePosition,
  routingVenue,
  uiText,
  venueLabel,
  type RawInstruction,
  type ZapRouter,
} from '../../solana/zap.ts'
import { parsePositions } from '../../solana/holdings.ts'
import { POOL_STATS_VENUES, isPoolStatsVenue } from '../../solana/pool-stats.ts'
import { validPublicKey } from '../../solana/router.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const LP_ZAP_OUT_PRICE_USDC_MICRO = 500
export const MAX_COMPOSED_STEPS = LIMITS.steps // 8
export const MAX_STEP_ACCOUNTS = LIMITS.stepAccounts // 48
export const MAX_STEP_DATA_BYTES = LIMITS.stepData // 1024
export const MAX_SWAP_LEGS = 2
export const MAX_SLIPPAGE_BPS = 1000
export const MIN_CU_LIMIT = 100_000
export const MAX_CU_LIMIT = 1_400_000
export const DEFAULT_CU_LIMIT = 1_400_000

const U64_MAX = (1n << 64n) - 1n
const MAX_RPC_RESPONSE_BYTES = 4_000_000
const STRICT_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const POS_INT = /^[1-9][0-9]{0,19}$/
const NON_NEG_INT = /^(0|[1-9][0-9]{0,38})$/
const COMPUTE_BUDGET_ID = ComputeBudgetProgram.programId.toBase58()
const TOKEN_PROGRAM_STR = TOKEN_PROGRAM_ID.toBase58()
const TOKEN_2022_PROGRAM_STR = TOKEN_2022_PROGRAM_ID.toBase58()

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  headers?: Record<string, string | string[] | undefined>
  payment?: Record<string, unknown>
  services?: Record<string, unknown>
  rpcUrl?: string
  fetch?: typeof fetch
  composerProgramId?: string
  router?: ZapRouter
  now?: () => number
  payer?: string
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

export interface DirectSwapLegInput {
  inputMint: string
  inputTokenProgram: string
  amountIn: bigint
  minOut: bigint
  instructions: RawInstruction[]
}

export type ValidatedLpZapOutRequest =
  | {
      mode: 'position'
      owner: string
      venue: string
      pool: string
      position?: string
      mint?: string
      outputMint: string
      outputSymbol: 'SOL' | 'USDC'
      outputDecimals: number
      removeBps: number
      slippageBps: number
      transactionVersion: '0' | '1'
      computeUnitLimit: number
      simulate: boolean
    }
  | {
      mode: 'direct'
      owner: string
      venue: string
      pool?: string
      position?: string
      outputMint: string
      outputSymbol: 'SOL' | 'USDC'
      outputDecimals: number
      removeBps: number
      slippageBps: number
      transactionVersion: '0' | '1'
      computeUnitLimit: number
      simulate: boolean
      removeInstructions: RawInstruction[]
      swapLegs: DirectSwapLegInput[]
    }

export interface SimulationOutcome {
  ok: boolean
  err: unknown
  logs: string[]
  unitsConsumed: number | null
  fee: number
}

export class ValidationError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const own = <T = unknown>(obj: Record<string, unknown>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(obj, key) ? (obj[key] as T) : undefined

const dropBudget = (instructions: RawInstruction[]): RawInstruction[] =>
  instructions.filter(ix => ix.programId !== COMPUTE_BUDGET_ID)

const deriveAta = (owner: string, mint: string, tokenProgram: string): string =>
  getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    false,
    new PublicKey(tokenProgram),
    ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58()

function sanitizeMessage(raw: string): string {
  return redact(raw)
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[upstream]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 400)
}

function isComposerProgramId(pubkey: string, composerProgramId: string): boolean {
  return pubkey === LP_ZAP_DECLARED_PROGRAM_ID || pubkey === composerProgramId
}

function assertNotSelfCompose(pubkey: string, composerProgramId: string): void {
  if (isComposerProgramId(pubkey, composerProgramId)) {
    throw new ValidationError(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed')
  }
}

function assertValidPubkey(v: unknown, field: string, composerProgramId: string): string {
  if (typeof v !== 'string') {
    throw new ValidationError(400, 'INVALID_PUBKEY', `${field} must be a valid base58 Solana public key`)
  }
  const trimmed = v.trim()
  if (!validPublicKey(trimmed)) {
    throw new ValidationError(400, 'INVALID_PUBKEY', `${field} must be a valid base58 Solana public key`)
  }
  assertNotSelfCompose(trimmed, composerProgramId)
  return trimmed
}

export function resolveOutputMint(
  raw: unknown,
  composerProgramId = LP_ZAP_DECLARED_PROGRAM_ID,
): { outputMint: string; outputSymbol: 'SOL' | 'USDC'; outputDecimals: number } {
  if (raw === undefined || raw === null || raw === '') {
    return { outputMint: SOL_MINT, outputSymbol: 'SOL', outputDecimals: 9 }
  }
  if (typeof raw !== 'string') {
    throw new ValidationError(400, 'INVALID_OUTPUT_MINT', 'outputMint must be SOL, USDC, or their Solana mint address')
  }
  const trimmed = raw.trim()
  const upper = trimmed.toUpperCase()
  if (upper === 'SOL' || upper === 'WSOL' || trimmed === SOL_MINT) {
    return { outputMint: SOL_MINT, outputSymbol: 'SOL', outputDecimals: 9 }
  }
  if (upper === 'USDC' || trimmed === USDC_MINT) {
    return { outputMint: USDC_MINT, outputSymbol: 'USDC', outputDecimals: 6 }
  }
  if (validPublicKey(trimmed)) {
    assertNotSelfCompose(trimmed, composerProgramId)
  } else {
    throw new ValidationError(400, 'INVALID_PUBKEY', 'outputMint must be SOL, USDC, or a valid base58 mint address')
  }
  throw new ValidationError(
    400,
    'UNSUPPORTED_OUTPUT_MINT',
    `Unsupported outputMint: lp-zap/out swaps legs back to SOL (${SOL_MINT}) or USDC (${USDC_MINT})`,
  )
}

function parsePositiveU64(v: unknown, field: string): bigint {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v <= 0) {
      throw new ValidationError(400, 'INVALID_AMOUNT', `${field} must be a positive u64 integer`)
    }
    return BigInt(v)
  }
  if (typeof v === 'string' && POS_INT.test(v)) {
    const n = BigInt(v)
    if (n > 0n && n <= U64_MAX) return n
  }
  throw new ValidationError(400, 'INVALID_AMOUNT', `${field} must be a positive u64 integer`)
}

function validateRawInstruction(
  raw: unknown,
  label: string,
  owner: string,
  composerProgramId: string,
): RawInstruction {
  if (!isPlainObject(raw)) {
    throw new ValidationError(400, 'INVALID_INSTRUCTION', `${label} must be an instruction object`)
  }
  const programIdRaw = own(raw, 'programId')
  if (typeof programIdRaw !== 'string' || !validPublicKey(programIdRaw.trim())) {
    throw new ValidationError(400, 'INVALID_PUBKEY', `${label}.programId must be a valid base58 public key`)
  }
  const programId = programIdRaw.trim()
  assertNotSelfCompose(programId, composerProgramId)

  const keysRaw = own(raw, 'keys')
  if (!Array.isArray(keysRaw)) {
    throw new ValidationError(400, 'INVALID_INSTRUCTION', `${label}.keys must be an array`)
  }
  if (keysRaw.length > MAX_STEP_ACCOUNTS) {
    throw new ValidationError(400, 'TOO_MANY_ACCOUNTS', `${label}.keys exceeds maximum of ${MAX_STEP_ACCOUNTS} accounts`)
  }
  const keys = keysRaw.map((k, idx) => {
    if (!isPlainObject(k)) {
      throw new ValidationError(400, 'INVALID_INSTRUCTION', `${label}.keys[${idx}] must be an object`)
    }
    const pubkeyRaw = own(k, 'pubkey')
    if (typeof pubkeyRaw !== 'string' || !validPublicKey(pubkeyRaw.trim())) {
      throw new ValidationError(400, 'INVALID_PUBKEY', `${label}.keys[${idx}].pubkey must be a valid base58 public key`)
    }
    const pubkey = pubkeyRaw.trim()
    assertNotSelfCompose(pubkey, composerProgramId)
    const isSigner = Boolean(own(k, 'isSigner'))
    const isWritable = Boolean(own(k, 'isWritable'))
    if (isSigner && pubkey !== owner) {
      throw new ValidationError(400, 'UNEXPECTED_SIGNER', `${label}.keys[${idx}] unexpectedly requires another signer`)
    }
    return { pubkey, isSigner, isWritable }
  })

  const dataRaw = own(raw, 'data')
  if (typeof dataRaw !== 'string' || dataRaw.length > 2048 || !STRICT_B64.test(dataRaw)) {
    throw new ValidationError(400, 'INVALID_DATA', `${label}.data must be valid base64 instruction bytes`)
  }
  const decoded = Buffer.from(dataRaw, 'base64')
  if (decoded.length > MAX_STEP_DATA_BYTES) {
    throw new ValidationError(400, 'STEP_DATA_TOO_LONG', `${label}.data exceeds ${MAX_STEP_DATA_BYTES} bytes`)
  }
  return { programId, keys, data: dataRaw }
}

function checkNoSelfComposeInInstructions(instructions: RawInstruction[], composerProgramId: string): void {
  for (const ix of instructions) {
    assertNotSelfCompose(ix.programId, composerProgramId)
    for (const k of ix.keys) {
      assertNotSelfCompose(k.pubkey, composerProgramId)
    }
  }
}

function inspectAdversarialStepArrays(body: Record<string, unknown>, composerProgramId: string): void {
  const rawProgramId = own(body, 'programId')
  if (rawProgramId !== undefined) {
    if (typeof rawProgramId !== 'string' || !validPublicKey(rawProgramId.trim())) {
      throw new ValidationError(400, 'INVALID_PUBKEY', 'programId must be a valid base58 public key')
    }
    assertNotSelfCompose(rawProgramId.trim(), composerProgramId)
  }
  for (const arrayField of ['instructions', 'steps'] as const) {
    const arr = own(body, arrayField)
    if (arr === undefined) continue
    if (!Array.isArray(arr)) {
      throw new ValidationError(400, 'INVALID_STEPS', `${arrayField} must be an array`)
    }
    if (arr.length > MAX_COMPOSED_STEPS) {
      throw new ValidationError(400, 'TOO_MANY_STEPS', `${arrayField} exceeds maximum of ${MAX_COMPOSED_STEPS} steps`)
    }
    for (const item of arr) {
      if (!isPlainObject(item)) continue
      const pid = own(item, 'programId')
      if (typeof pid === 'string') assertNotSelfCompose(pid.trim(), composerProgramId)
      const action = own(item, 'action')
      if (isPlainObject(action) && typeof own(action, 'programId') === 'string') {
        assertNotSelfCompose(String(own(action, 'programId')).trim(), composerProgramId)
      }
    }
  }
}

export function validateLpZapOutRequest(
  body: unknown,
  composerProgramId = LP_ZAP_DECLARED_PROGRAM_ID,
): ValidatedLpZapOutRequest {
  if (!isPlainObject(body)) {
    throw new ValidationError(400, 'INVALID_BODY', 'Request body must be a JSON object')
  }

  // Catch generic self-compose / oversized step array probes early.
  inspectAdversarialStepArrays(body, composerProgramId)

  const owner = assertValidPubkey(own(body, 'owner'), 'owner', composerProgramId)
  const { outputMint, outputSymbol, outputDecimals } = resolveOutputMint(own(body, 'outputMint'), composerProgramId)

  const slippageRaw = own(body, 'slippageBps')
  const slippageBps = slippageRaw === undefined ? 100 : slippageRaw
  if (typeof slippageBps !== 'number' || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > MAX_SLIPPAGE_BPS) {
    throw new ValidationError(400, 'INVALID_SLIPPAGE', `slippageBps must be an integer between 0 and ${MAX_SLIPPAGE_BPS}`)
  }

  const removeBpsRaw = own(body, 'removeBps')
  const removeBps = removeBpsRaw === undefined ? 10_000 : removeBpsRaw
  if (typeof removeBps !== 'number' || !Number.isInteger(removeBps) || removeBps < 1 || removeBps > 10_000) {
    throw new ValidationError(400, 'INVALID_REMOVE_BPS', 'removeBps must be an integer between 1 and 10000')
  }

  const txVerRaw = own(body, 'transactionVersion')
  const txVerStr = txVerRaw === undefined ? '0' : (typeof txVerRaw === 'string' || typeof txVerRaw === 'number' ? String(txVerRaw) : '')
  if (txVerStr !== '0' && txVerStr !== '1') {
    throw new ValidationError(400, 'INVALID_TX_VERSION', 'transactionVersion must be "0" or "1"')
  }
  const transactionVersion = txVerStr as '0' | '1'

  const cuRaw = own(body, 'computeUnitLimit')
  const computeUnitLimit = cuRaw === undefined ? DEFAULT_CU_LIMIT : cuRaw
  if (
    typeof computeUnitLimit !== 'number' ||
    !Number.isInteger(computeUnitLimit) ||
    computeUnitLimit < MIN_CU_LIMIT ||
    computeUnitLimit > MAX_CU_LIMIT
  ) {
    throw new ValidationError(
      400,
      'INVALID_CU_LIMIT',
      `computeUnitLimit must be an integer between ${MIN_CU_LIMIT} and ${MAX_CU_LIMIT}`,
    )
  }

  const simulateRaw = own(body, 'simulate')
  if (simulateRaw !== undefined && typeof simulateRaw !== 'boolean') {
    throw new ValidationError(400, 'INVALID_SIMULATE', 'simulate must be a boolean')
  }
  const simulate = simulateRaw ?? true

  // Mode B: Direct pre-built instruction composition mode
  const removeIxsRaw = own(body, 'removeInstructions')
  if (removeIxsRaw !== undefined) {
    if (!Array.isArray(removeIxsRaw) || removeIxsRaw.length === 0) {
      throw new ValidationError(400, 'INVALID_REMOVE_INSTRUCTIONS', 'removeInstructions must be a non-empty array')
    }
    if (removeIxsRaw.length > MAX_COMPOSED_STEPS) {
      throw new ValidationError(400, 'TOO_MANY_STEPS', `removeInstructions exceeds maximum of ${MAX_COMPOSED_STEPS} steps`)
    }
    const removeInstructions = removeIxsRaw.map((ix, i) =>
      validateRawInstruction(ix, `removeInstructions[${i}]`, owner, composerProgramId),
    )

    const swapLegsRaw = own(body, 'swapLegs')
    const swapLegs: DirectSwapLegInput[] = []
    if (swapLegsRaw !== undefined) {
      if (!Array.isArray(swapLegsRaw)) {
        throw new ValidationError(400, 'INVALID_SWAP_LEGS', 'swapLegs must be an array')
      }
      if (swapLegsRaw.length > MAX_SWAP_LEGS) {
        throw new ValidationError(400, 'TOO_MANY_SWAP_LEGS', `swapLegs supports at most ${MAX_SWAP_LEGS} swap legs`)
      }
      for (let i = 0; i < swapLegsRaw.length; i++) {
        const leg = swapLegsRaw[i]
        if (!isPlainObject(leg)) {
          throw new ValidationError(400, 'INVALID_SWAP_LEGS', `swapLegs[${i}] must be an object`)
        }
        const inputMint = assertValidPubkey(own(leg, 'inputMint'), `swapLegs[${i}].inputMint`, composerProgramId)
        if (inputMint === outputMint) {
          throw new ValidationError(400, 'REDUNDANT_SWAP_LEG', `swapLegs[${i}].inputMint cannot equal outputMint`)
        }
        const tpRaw = own(leg, 'inputTokenProgram')
        const inputTokenProgram = tpRaw === undefined ? TOKEN_PROGRAM_STR : String(tpRaw).trim()
        if (inputTokenProgram !== TOKEN_PROGRAM_STR && inputTokenProgram !== TOKEN_2022_PROGRAM_STR) {
          throw new ValidationError(
            400,
            'INVALID_TOKEN_PROGRAM',
            `swapLegs[${i}].inputTokenProgram must be SPL Token or Token-2022`,
          )
        }
        const amountIn = parsePositiveU64(own(leg, 'amountIn'), `swapLegs[${i}].amountIn`)
        const minOut = parsePositiveU64(own(leg, 'minOut'), `swapLegs[${i}].minOut`)
        const legIxsRaw = own(leg, 'instructions')
        if (!Array.isArray(legIxsRaw) || legIxsRaw.length === 0) {
          throw new ValidationError(400, 'INVALID_SWAP_LEGS', `swapLegs[${i}].instructions must be a non-empty array`)
        }
        if (legIxsRaw.length > MAX_COMPOSED_STEPS) {
          throw new ValidationError(
            400,
            'TOO_MANY_STEPS',
            `swapLegs[${i}].instructions exceeds maximum of ${MAX_COMPOSED_STEPS} instructions`,
          )
        }
        const instructions = legIxsRaw.map((ix, j) =>
          validateRawInstruction(ix, `swapLegs[${i}].instructions[${j}]`, owner, composerProgramId),
        )
        swapLegs.push({ inputMint, inputTokenProgram, amountIn, minOut, instructions })
      }
    }

    const coreRemoveCount = dropBudget(removeInstructions).length
    if (coreRemoveCount === 0) {
      throw new ValidationError(400, 'EMPTY_REMOVE_STEPS', 'removeInstructions must contain at least one non-ComputeBudget instruction')
    }
    if (coreRemoveCount + swapLegs.length > MAX_COMPOSED_STEPS) {
      throw new ValidationError(
        400,
        'TOO_MANY_STEPS',
        `Total composed steps (${coreRemoveCount + swapLegs.length}) exceeds maximum of ${MAX_COMPOSED_STEPS}`,
      )
    }

    const venueRaw = own(body, 'venue')
    const venue = typeof venueRaw === 'string' && venueRaw.trim() ? routingVenue(venueRaw.trim()) : 'custom'
    const poolRaw = own(body, 'pool')
    const pool = poolRaw !== undefined ? assertValidPubkey(poolRaw, 'pool', composerProgramId) : undefined
    const positionRaw = own(body, 'position')
    const position = positionRaw !== undefined ? assertValidPubkey(positionRaw, 'position', composerProgramId) : undefined

    return {
      mode: 'direct',
      owner,
      venue,
      pool,
      position,
      outputMint,
      outputSymbol,
      outputDecimals,
      removeBps,
      slippageBps,
      transactionVersion,
      computeUnitLimit,
      simulate,
      removeInstructions,
      swapLegs,
    }
  }

  // Mode A: Position-based zap-out via FTL router
  const venueRaw = own(body, 'venue')
  if (typeof venueRaw !== 'string' || !venueRaw.trim()) {
    throw new ValidationError(
      400,
      'INVALID_VENUE',
      `venue must be a supported liquidity venue (${POOL_STATS_VENUES.join(', ')})`,
    )
  }
  const venue = routingVenue(venueRaw.trim())
  if (!isPoolStatsVenue(venue)) {
    throw new ValidationError(
      400,
      'INVALID_VENUE',
      `venue must be a supported liquidity venue (${POOL_STATS_VENUES.join(', ')})`,
    )
  }

  const pool = assertValidPubkey(own(body, 'pool'), 'pool', composerProgramId)
  const positionRaw = own(body, 'position')
  const position = positionRaw !== undefined ? assertValidPubkey(positionRaw, 'position', composerProgramId) : undefined
  const mintRaw = own(body, 'mint')
  const mint = mintRaw !== undefined ? assertValidPubkey(mintRaw, 'mint', composerProgramId) : undefined

  return {
    mode: 'position',
    owner,
    venue,
    pool,
    position,
    mint,
    outputMint,
    outputSymbol,
    outputDecimals,
    removeBps,
    slippageBps,
    transactionVersion,
    computeUnitLimit,
    simulate,
  }
}

export interface AssembledZapOutResult {
  steps: ZapComposeStep[]
  patchedLegs: number
  watchedAccounts: string[]
}

/**
 * Assemble composed lp-zap steps for a 1-leg or 2-leg LP zap-out back to SOL or USDC.
 * Every swap offset is proven from exact encoded u64 bytes via proveVenueSwap and
 * every minimum output is scaled downwards via u32Ratio — never guessed.
 */
export function assembleMultiLegZapOut(input: {
  owner: string
  outputMint: string
  outputTokenProgram: string
  removeInstructions: RawInstruction[]
  swapLegs: DirectSwapLegInput[]
}): AssembledZapOutResult | null {
  const removeSteps = dropBudget(input.removeInstructions)
  if (removeSteps.length === 0 || removeSteps.length + input.swapLegs.length > MAX_COMPOSED_STEPS) {
    return null
  }

  // Fast-path parity with existing zap-compose.ts when 1-leg swap back to SOL.
  if (input.swapLegs.length === 1 && input.outputMint === WSOL_MINT) {
    const leg = input.swapLegs[0]
    const assembled = assembleComposedZap({
      direction: 'out',
      owner: input.owner,
      tokenMint: leg.inputMint,
      tokenProgram: leg.inputTokenProgram,
      remove: { instructions: removeSteps },
      swap: { instructions: leg.instructions, amountIn: leg.amountIn, minOut: leg.minOut },
    })
    if (!assembled) return null
    const inputAta = deriveAta(input.owner, leg.inputMint, leg.inputTokenProgram)
    const wsolAta = deriveAta(input.owner, WSOL_MINT, TOKEN_PROGRAM_STR)
    return {
      steps: assembled.steps,
      patchedLegs: 1,
      watchedAccounts: [inputAta, wsolAta],
    }
  }

  const steps: ZapComposeStep[] = removeSteps.map(action => ({ action }))
  const watchedSet = new Set<string>()
  const outputAta = deriveAta(input.owner, input.outputMint, input.outputTokenProgram)

  for (const leg of input.swapLegs) {
    const swapIxs = dropBudget(leg.instructions)
    const proof = proveVenueSwap(swapIxs, leg.amountIn, leg.minOut)
    if (!proof) return null
    const minimum = u32Ratio(leg.minOut, leg.amountIn)
    if (!minimum) return null
    const inputAta = deriveAta(input.owner, leg.inputMint, leg.inputTokenProgram)
    watchedSet.add(inputAta)
    watchedSet.add(outputAta)
    steps.push({
      action: swapIxs[proof.index],
      setup: swapIxs.slice(0, proof.index),
      cleanup: swapIxs.slice(proof.index + 1),
      amountFrom: [
        { dataOffset: proof.amountInOffset, account: inputAta, step: 0, mode: 0 as PatchMode },
        { dataOffset: proof.minOutOffset, account: inputAta, step: 0, mode: 1 as PatchMode, ...minimum },
      ],
      output: {
        account: outputAta,
        mint: input.outputMint,
        tokenProgram: input.outputTokenProgram,
      },
    })
  }

  if (steps.length > MAX_COMPOSED_STEPS || watchedSet.size > LIMITS.watch) {
    return null
  }
  return {
    steps,
    patchedLegs: input.swapLegs.length,
    watchedAccounts: [...watchedSet],
  }
}

async function rpcCall(
  rpcUrl: string | undefined,
  fetcher: typeof fetch,
  method: string,
  params: unknown[],
): Promise<any> {
  if (!rpcUrl) {
    throw new ValidationError(503, 'RPC_UNAVAILABLE', 'Solana RPC is not configured')
  }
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
    throw new ValidationError(503, 'RPC_UNAVAILABLE', 'Solana RPC is temporarily unavailable; retry shortly')
  }
  if (!res.ok) {
    throw new ValidationError(
      res.status === 429 ? 429 : 503,
      res.status === 429 ? 'RPC_RATE_LIMITED' : 'RPC_UPSTREAM_ERROR',
      'Solana RPC request failed; retry shortly',
    )
  }
  const reader = res.body?.getReader()
  if (!reader) {
    throw new ValidationError(502, 'RPC_EMPTY_RESPONSE', 'Solana RPC returned an empty response')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_RPC_RESPONSE_BYTES) {
        await reader.cancel()
        throw new Error('RPC response exceeded size cap')
      }
      chunks.push(value)
    }
  } catch {
    throw new ValidationError(502, 'RPC_INVALID_RESPONSE', 'Solana RPC returned an invalid response')
  }
  let data: any
  try {
    data = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
  } catch {
    throw new ValidationError(502, 'RPC_INVALID_JSON', 'Solana RPC returned invalid JSON')
  }
  if (!isPlainObject(data) || data.jsonrpc !== '2.0' || data.error || !('result' in data)) {
    throw new ValidationError(502, 'RPC_ERROR', 'Solana RPC rejected request; retry shortly')
  }
  return data.result
}

async function simulateTransactionRpc(
  rpc: (method: string, params: unknown[]) => Promise<any>,
  txBase64: string,
): Promise<SimulationOutcome> {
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
    const value = isPlainObject(res?.value) ? res.value : {}
    return {
      ok: value.err === null,
      err: value.err ?? null,
      logs: Array.isArray(value.logs) ? value.logs.slice(0, 64).map(l => sanitizeMessage(String(l))) : [],
      unitsConsumed: typeof value.unitsConsumed === 'number' ? value.unitsConsumed : null,
      fee: 5_000,
    }
  } catch (err) {
    return {
      ok: false,
      err: { simulationError: sanitizeMessage(err instanceof Error ? err.message : 'Simulation unavailable') },
      logs: [],
      unitsConsumed: null,
      fee: 5_000,
    }
  }
}

async function fetchFreshBlockhash(
  rpc: (method: string, params: unknown[]) => Promise<any>,
  nowFn: () => number,
): Promise<{ blockhash: string; lastValidBlockHeight: number; builtAtMs: number; expiresAtMs: number }> {
  const latest = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
  const value = isPlainObject(latest?.value) ? latest.value : latest
  const blockhash = value?.blockhash
  const lastValidBlockHeight = value?.lastValidBlockHeight
  if (
    typeof blockhash !== 'string' ||
    !validPublicKey(blockhash) ||
    !Number.isSafeInteger(lastValidBlockHeight) ||
    lastValidBlockHeight < 1
  ) {
    throw new ValidationError(502, 'INVALID_BLOCKHASH', 'Solana RPC returned an invalid recent blockhash')
  }
  const builtAtMs = nowFn()
  return {
    blockhash,
    lastValidBlockHeight,
    builtAtMs,
    expiresAtMs: builtAtMs + 60_000,
  }
}

function formatError(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof ValidationError) {
    return { status: err.status, body: { error: sanitizeMessage(err.message), code: err.code } }
  }
  if (err instanceof RequestError) {
    return { status: err.status, body: { error: sanitizeMessage(err.message), code: 'ZAP_REQUEST_ERROR' } }
  }
  if (err instanceof ComposeError) {
    const isSelf = err.message.toLowerCase().includes('compose itself')
    return {
      status: 400,
      body: {
        error: isSelf ? 'Self-composition of lp-zap program is disallowed' : sanitizeMessage(err.message),
        code: isSelf ? 'SELF_COMPOSE_DISALLOWED' : 'COMPOSE_ERROR',
      },
    }
  }
  if (isPlainObject(err)) {
    const status = own(err, 'status')
    const message = own(err, 'message')
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500 && typeof message === 'string') {
      return { status, body: { error: sanitizeMessage(message), code: 'UPSTREAM_REJECTED' } }
    }
  }
  return {
    status: 503,
    body: {
      error: 'LP zap-out builder is temporarily unavailable; retry shortly',
      code: 'LP_ZAP_OUT_UNAVAILABLE',
    },
  }
}

async function handleLpZapOut(
  body: Record<string, unknown>,
  ctx: X402HandlerContext,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const svc = isPlainObject(ctx?.services) ? ctx.services : {}
    const ctxComposerId = own(svc, 'composerProgramId') ?? ctx?.composerProgramId
    const composerProgramId =
      typeof ctxComposerId === 'string' && validPublicKey(ctxComposerId)
        ? ctxComposerId
        : (config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID)

    const req = validateLpZapOutRequest(body, composerProgramId)
    const ctxRpcUrl = own(svc, 'rpcUrl') ?? ctx?.rpcUrl
    const rpcUrl = typeof ctxRpcUrl === 'string' ? ctxRpcUrl : (config.solanaQuoteRpc ?? config.solanaRpc)
    const ctxFetch = own(svc, 'fetch') ?? ctx?.fetch
    const fetcher = typeof ctxFetch === 'function' ? (ctxFetch as typeof fetch) : solanaRpcFetch
    const ctxNow = own(svc, 'now') ?? ctx?.now
    const nowFn = typeof ctxNow === 'function' ? (ctxNow as () => number) : Date.now
    const rpc = (method: string, params: unknown[]) => rpcCall(rpcUrl, fetcher, method, params)
    const composerPubkey = new PublicKey(composerProgramId)
    const ownerPubkey = new PublicKey(req.owner)

    // ---- Mode B: Direct pre-built instruction atomic composition ----
    if (req.mode === 'direct') {
      const outputTokenProgram =
        req.outputMint === SOL_MINT
          ? TOKEN_PROGRAM_STR
          : ((await mintTokenProgram(rpc, req.outputMint)) ?? TOKEN_PROGRAM_STR)

      const assembled = assembleMultiLegZapOut({
        owner: req.owner,
        outputMint: req.outputMint,
        outputTokenProgram,
        removeInstructions: req.removeInstructions,
        swapLegs: req.swapLegs,
      })
      if (!assembled) {
        return {
          status: 422,
          body: {
            error: 'Could not prove swap amount/minOut offsets or scale ratio within u32 bounds',
            code: 'UNPROVABLE_ZAP_OUT',
          },
        }
      }

      const composed = composeZap(assembled.steps, { programId: composerPubkey, payer: ownerPubkey })
      const fresh = await fetchFreshBlockhash(rpc, nowFn)
      const txWire = buildComposedTransaction({
        payer: ownerPubkey,
        blockhash: fresh.blockhash,
        version: req.transactionVersion,
        programId: composerPubkey,
        before: composed.before,
        compose: composed.compose,
        after: composed.after,
        computeUnitLimit: req.computeUnitLimit,
      })
      const txBytes = Buffer.from(txWire, 'base64').length
      const simulation = req.simulate ? await simulateTransactionRpc(rpc, txWire) : undefined

      let totalMinOut = 0n
      let totalFeeEstimate = 0n
      const swapSummaries = req.swapLegs.map(leg => {
        const feeOnMin = composerFee(leg.minOut)
        const netMin = afterComposerFee(leg.minOut)
        totalMinOut += netMin
        totalFeeEstimate += feeOnMin
        return {
          inputMint: leg.inputMint,
          outputMint: req.outputMint,
          quotedAmountInRaw: leg.amountIn.toString(),
          quotedMinOutRaw: leg.minOut.toString(),
          composerFeeRaw: feeOnMin.toString(),
          netMinOutRaw: netMin.toString(),
          deltaPatched: true,
        }
      })

      return {
        status: 200,
        body: {
          mode: 'composed',
          direction: 'out',
          owner: req.owner,
          venue: req.venue,
          ...(req.pool ? { pool: req.pool } : {}),
          ...(req.position ? { position: req.position } : {}),
          outputMint: req.outputMint,
          outputSymbol: req.outputSymbol,
          transaction: txWire,
          transactions: [
            {
              transaction: txWire,
              lastValidBlockHeight: fresh.lastValidBlockHeight,
              transactionVersion: req.transactionVersion,
              expectedSigners: [req.owner],
              bytes: txBytes,
            },
          ],
          blockhash: fresh.blockhash,
          lastValidBlockHeight: fresh.lastValidBlockHeight,
          builtAtMs: fresh.builtAtMs,
          expiresAtMs: fresh.expiresAtMs,
          signers: [req.owner],
          composer: {
            programId: composerProgramId,
            feeBps: Number(FEE_BPS),
            feeRecipient: FEE_RECIPIENT.toBase58(),
            stepsCount: assembled.steps.length,
            watchedAccounts: assembled.watchedAccounts,
            patchedLegs: assembled.patchedLegs,
          },
          quote: {
            expectedOutputRaw: totalMinOut.toString(),
            expectedOutputUi: uiText(totalMinOut, req.outputDecimals),
            outputDecimals: req.outputDecimals,
            minOutputRaw: totalMinOut.toString(),
            composerFeeRaw: totalFeeEstimate.toString(),
            directOutputRaw: '0',
            swapLegs: swapSummaries,
          },
          disclosure: {
            feeBps: Number(FEE_BPS),
            feeRecipient: FEE_RECIPIENT.toBase58(),
            slippageBps: req.slippageBps,
            removeBps: req.removeBps,
            computeUnitLimit: req.computeUnitLimit,
            custody: 'non-custodial-unsigned',
            networkFeeLamportsApprox: 5_000,
          },
          ...(simulation ? { simulation } : {}),
          note: `1-tx atomic LP zap-out composed via lp-zap (${Number(FEE_BPS)} bp on swap output) into ${req.outputSymbol}.`,
        },
      }
    }

    // ---- Mode A: Live position resolution + venue withdraw + atomic swap legs ----
    const router = (own(svc, 'router') ?? ctx?.router) as ZapRouter | undefined
    if (!router) {
      return {
        status: 503,
        body: {
          error: 'Solana liquidity router is not configured',
          code: 'ROUTER_UNAVAILABLE',
        },
      }
    }

    const listed = parsePositions(await router.liquidityPositions({ owner: req.owner, venue: req.venue, pool: req.pool }))
    const position = resolvePosition(
      listed.positions.map(p => ({ ...p, venue: routingVenue(p.venue) })),
      { venue: req.venue, pool: req.pool, position: req.position },
    )

    if (req.mint && position.mintA !== req.mint && position.mintB !== req.mint) {
      return {
        status: 409,
        body: {
          error: 'Resolved LP position does not contain the requested mint',
          code: 'POSITION_MINT_MISMATCH',
        },
      }
    }

    const intent = removeIntent(position, req.owner, req.slippageBps, req.transactionVersion)
    if (req.removeBps < 10_000) {
      if (isPlainObject(intent.parameters) && intent.parameters.removeBps !== undefined) {
        intent.parameters.removeBps = req.removeBps
      } else if (typeof intent.liquidity === 'string' && NON_NEG_INT.test(intent.liquidity)) {
        const scaledLiquidity = (BigInt(intent.liquidity) * BigInt(req.removeBps)) / 10_000n
        if (scaledLiquidity <= 0n) {
          return {
            status: 400,
            body: {
              error: 'Scaled withdrawal liquidity is zero for the requested removeBps',
              code: 'ZERO_WITHDRAW_LIQUIDITY',
            },
          }
        }
        intent.liquidity = scaledLiquidity.toString()
      }
    }
    // Keep WSOL wrapped when swapping WSOL -> USDC inside the same composed tx.
    if (req.outputMint !== SOL_MINT && isPlainObject(intent.parameters) && intent.parameters.wrapSol === true) {
      intent.parameters.wrapSol = false
    }

    const removeQuote = await router.liquidityQuote(intent)
    const builtRemove = await router.liquidityBuild({
      quoteId: removeQuote.quoteId,
      owner: req.owner,
      transactionVersion: req.transactionVersion,
    })

    const rawRemoveTxs: any[] = Array.isArray(builtRemove?.transactions) ? builtRemove.transactions : []
    if (rawRemoveTxs.length === 0) {
      return {
        status: 502,
        body: { error: 'Venue withdrawal builder returned no transactions', code: 'EMPTY_REMOVE_BUILD' },
      }
    }

    const creditRows = (Array.isArray(removeQuote?.amounts) ? removeQuote.amounts : []).filter(
      (a: any) =>
        isPlainObject(a) &&
        a.direction === 'credit' &&
        typeof a.mint === 'string' &&
        validPublicKey(a.mint) &&
        typeof a.expectedRaw === 'string' &&
        NON_NEG_INT.test(a.expectedRaw) &&
        BigInt(a.expectedRaw) > 0n,
    )

    let directOutputRaw = 0n
    const swapTargets: { mint: string; expectedRaw: string }[] = []
    for (const row of creditRows) {
      if (row.mint === req.outputMint) {
        directOutputRaw += BigInt(row.expectedRaw)
      } else {
        swapTargets.push({ mint: row.mint, expectedRaw: row.expectedRaw })
      }
    }
    if (swapTargets.length > MAX_SWAP_LEGS) {
      return {
        status: 400,
        body: {
          error: `Position credits ${swapTargets.length} distinct non-target mints, exceeding limit of ${MAX_SWAP_LEGS}`,
          code: 'TOO_MANY_SWAP_LEGS',
        },
      }
    }

    // Quote and build each swap leg into outputMint (SOL or USDC)
    const builtSwapLegs: {
      mint: string
      expectedInRaw: string
      expectedOutRaw: string
      minOutRaw: string
      built: any
      instructions: RawInstruction[] | null
    }[] = []

    for (const leg of swapTargets) {
      const quoteResponse = await router.quote(
        new URLSearchParams({
          inputMint: leg.mint,
          outputMint: req.outputMint,
          amount: leg.expectedRaw,
          slippageBps: String(req.slippageBps),
          swapMode: 'ExactIn',
          transactionVersion: req.transactionVersion,
        }),
      )
      const builtSwap = await router.buildSwap({
        quoteResponse,
        userPublicKey: req.owner,
        wrapAndUnwrapSol: req.outputMint === SOL_MINT,
        transactionVersion: req.transactionVersion,
      })
      const swapIxs = typeof builtSwap?.swapTransaction === 'string' ? instructionsOf(builtSwap.swapTransaction) : null
      if (swapIxs) checkNoSelfComposeInInstructions(swapIxs, composerProgramId)
      const inAmt = String(builtSwap?.quoteResponse?.inAmount ?? leg.expectedRaw)
      const outAmt = String(builtSwap?.quoteResponse?.outAmount ?? quoteResponse?.outAmount ?? '0')
      const minOut = String(builtSwap?.quoteResponse?.otherAmountThreshold ?? quoteResponse?.otherAmountThreshold ?? '0')
      builtSwapLegs.push({
        mint: leg.mint,
        expectedInRaw: inAmt,
        expectedOutRaw: outAmt,
        minOutRaw: minOut,
        built: builtSwap,
        instructions: swapIxs,
      })
    }

    // Attempt 1-tx atomic composition via lp-zap (ETZVHjJs...)
    const decodedRemoveLists = rawRemoveTxs.map(tx =>
      typeof tx?.transaction === 'string' ? instructionsOf(tx.transaction) : null,
    )
    const canInspectAllRemove = decodedRemoveLists.every((ixs): ixs is RawInstruction[] => ixs !== null)
    if (canInspectAllRemove) {
      checkNoSelfComposeInInstructions(decodedRemoveLists.flat(), composerProgramId)
    }

    let fallbackReason: string | null = null
    let composedTxWire: string | null = null
    let assembledMeta: AssembledZapOutResult | null = null
    let freshBlockhash: { blockhash: string; lastValidBlockHeight: number; builtAtMs: number; expiresAtMs: number } | null = null

    if (!canInspectAllRemove) {
      fallbackReason = 'Withdrawal transaction relies on address lookup tables; serving sequential transactions'
    } else if (builtSwapLegs.some(l => l.built?.composed === true)) {
      fallbackReason = 'Swap leg is already composed; nesting lp-zap inside lp-zap is disallowed'
    } else if (builtSwapLegs.some(l => l.instructions === null)) {
      fallbackReason = 'Swap transaction relies on address lookup tables; serving sequential transactions'
    } else {
      const removeIxsFlat = decodedRemoveLists.flat()
      const coreRemoveCount = dropBudget(removeIxsFlat).length
      if (coreRemoveCount + builtSwapLegs.length > MAX_COMPOSED_STEPS) {
        fallbackReason = `Composed step count (${coreRemoveCount + builtSwapLegs.length}) exceeds lp-zap limit of ${MAX_COMPOSED_STEPS}`
      } else {
        const outputTokenProgram =
          req.outputMint === SOL_MINT
            ? TOKEN_PROGRAM_STR
            : ((await mintTokenProgram(rpc, req.outputMint)) ?? TOKEN_PROGRAM_STR)

        const directLegs: DirectSwapLegInput[] = []
        let missingTokenProgram = false
        for (const leg of builtSwapLegs) {
          const tp =
            leg.mint === SOL_MINT ? TOKEN_PROGRAM_STR : await mintTokenProgram(rpc, leg.mint)
          if (!tp) {
            missingTokenProgram = true
            break
          }
          directLegs.push({
            inputMint: leg.mint,
            inputTokenProgram: tp,
            amountIn: BigInt(leg.expectedInRaw),
            minOut: BigInt(leg.minOutRaw),
            instructions: leg.instructions!,
          })
        }

        if (missingTokenProgram) {
          fallbackReason = 'Could not resolve SPL token program for withdrawn mint'
        } else {
          assembledMeta = assembleMultiLegZapOut({
            owner: req.owner,
            outputMint: req.outputMint,
            outputTokenProgram,
            removeInstructions: removeIxsFlat,
            swapLegs: directLegs,
          })
          if (!assembledMeta) {
            fallbackReason = 'Swap instruction amount/minOut offsets could not be proven; serving sequential transactions'
          } else {
            const composed = composeZap(assembledMeta.steps, {
              programId: composerPubkey,
              payer: ownerPubkey,
            })
            freshBlockhash = await fetchFreshBlockhash(rpc, nowFn)
            composedTxWire = buildComposedTransaction({
              payer: ownerPubkey,
              blockhash: freshBlockhash.blockhash,
              version: req.transactionVersion,
              programId: composerPubkey,
              before: composed.before,
              compose: composed.compose,
              after: composed.after,
              computeUnitLimit: req.computeUnitLimit,
            })
          }
        }
      }
    }

    let totalSwapGrossOut = 0n
    let totalSwapFee = 0n
    let totalSwapNetOut = 0n
    let totalSwapMinNetOut = 0n
    const swapSummaries = builtSwapLegs.map(leg => {
      const gross = NON_NEG_INT.test(leg.expectedOutRaw) ? BigInt(leg.expectedOutRaw) : 0n
      const minGross = NON_NEG_INT.test(leg.minOutRaw) ? BigInt(leg.minOutRaw) : 0n
      const fee = composedTxWire ? composerFee(gross) : 0n
      const net = composedTxWire ? afterComposerFee(gross) : gross
      const minNet = composedTxWire ? afterComposerFee(minGross) : minGross
      totalSwapGrossOut += gross
      totalSwapFee += fee
      totalSwapNetOut += net
      totalSwapMinNetOut += minNet
      return {
        inputMint: leg.mint,
        outputMint: req.outputMint,
        quotedAmountInRaw: leg.expectedInRaw,
        quotedExpectedOutRaw: gross.toString(),
        quotedMinOutRaw: minGross.toString(),
        composerFeeRaw: fee.toString(),
        netExpectedOutRaw: net.toString(),
        deltaPatched: composedTxWire !== null,
      }
    })

    const expectedOutputRaw = directOutputRaw + totalSwapNetOut
    const minOutputRaw = directOutputRaw + totalSwapMinNetOut

    if (composedTxWire && assembledMeta && freshBlockhash) {
      const txBytes = Buffer.from(composedTxWire, 'base64').length
      const simulation = req.simulate ? await simulateTransactionRpc(rpc, composedTxWire) : undefined
      return {
        status: 200,
        body: {
          mode: 'composed',
          direction: 'out',
          owner: req.owner,
          venue: req.venue,
          venueLabel: venueLabel(req.venue),
          pool: position.pool,
          position: position.position,
          mintA: position.mintA,
          mintB: position.mintB,
          outputMint: req.outputMint,
          outputSymbol: req.outputSymbol,
          transaction: composedTxWire,
          transactions: [
            {
              transaction: composedTxWire,
              lastValidBlockHeight: freshBlockhash.lastValidBlockHeight,
              transactionVersion: req.transactionVersion,
              expectedSigners: [req.owner],
              bytes: txBytes,
            },
          ],
          blockhash: freshBlockhash.blockhash,
          lastValidBlockHeight: freshBlockhash.lastValidBlockHeight,
          builtAtMs: freshBlockhash.builtAtMs,
          expiresAtMs: freshBlockhash.expiresAtMs,
          signers: [req.owner],
          composer: {
            programId: composerProgramId,
            feeBps: Number(FEE_BPS),
            feeRecipient: FEE_RECIPIENT.toBase58(),
            stepsCount: assembledMeta.steps.length,
            watchedAccounts: assembledMeta.watchedAccounts,
            patchedLegs: assembledMeta.patchedLegs,
          },
          quote: {
            expectedOutputRaw: expectedOutputRaw.toString(),
            expectedOutputUi: uiText(expectedOutputRaw, req.outputDecimals),
            outputDecimals: req.outputDecimals,
            minOutputRaw: minOutputRaw.toString(),
            composerFeeRaw: totalSwapFee.toString(),
            directOutputRaw: directOutputRaw.toString(),
            swapLegs: swapSummaries,
          },
          disclosure: {
            feeBps: Number(FEE_BPS),
            feeRecipient: FEE_RECIPIENT.toBase58(),
            slippageBps: req.slippageBps,
            removeBps: req.removeBps,
            computeUnitLimit: req.computeUnitLimit,
            custody: 'non-custodial-unsigned',
            networkFeeLamportsApprox: 5_000,
          },
          ...(simulation ? { simulation } : {}),
          note: `1-tx atomic ${venueLabel(req.venue)} LP zap-out composed via lp-zap (${Number(FEE_BPS)} bp on swap output) into ${req.outputSymbol}.`,
        },
      }
    }

    // Sequential fallback when venue uses ALTs or unprovable offsets
    const sequentialTxs = [
      ...rawRemoveTxs.map((tx: any) => ({
        step: 'remove',
        transaction: tx.transaction,
        lastValidBlockHeight: tx.lastValidBlockHeight ?? null,
        transactionVersion: req.transactionVersion,
        expectedSigners: [req.owner],
        bytes: typeof tx.transaction === 'string' ? Buffer.from(tx.transaction, 'base64').length : 0,
      })),
      ...builtSwapLegs.map(leg => ({
        step: 'swap',
        inputMint: leg.mint,
        outputMint: req.outputMint,
        transaction: leg.built.swapTransaction,
        lastValidBlockHeight: leg.built.lastValidBlockHeight ?? null,
        transactionVersion: req.transactionVersion,
        expectedSigners: [req.owner],
        bytes: typeof leg.built.swapTransaction === 'string' ? Buffer.from(leg.built.swapTransaction, 'base64').length : 0,
      })),
    ]
    const firstTx = sequentialTxs[0]?.transaction
    const simulation = req.simulate && typeof firstTx === 'string'
      ? await simulateTransactionRpc(rpc, firstTx)
      : undefined
    const builtAtMs = nowFn()

    return {
      status: 200,
      body: {
        mode: 'sequential-fallback',
        direction: 'out',
        owner: req.owner,
        venue: req.venue,
        venueLabel: venueLabel(req.venue),
        pool: position.pool,
        position: position.position,
        mintA: position.mintA,
        mintB: position.mintB,
        outputMint: req.outputMint,
        outputSymbol: req.outputSymbol,
        transactions: sequentialTxs,
        builtAtMs,
        expiresAtMs: builtAtMs + 60_000,
        signers: [req.owner],
        fallbackReason: fallbackReason ?? 'Atomic composition unavailable for this route',
        quote: {
          expectedOutputRaw: expectedOutputRaw.toString(),
          expectedOutputUi: uiText(expectedOutputRaw, req.outputDecimals),
          outputDecimals: req.outputDecimals,
          minOutputRaw: minOutputRaw.toString(),
          composerFeeRaw: '0',
          directOutputRaw: directOutputRaw.toString(),
          swapLegs: swapSummaries,
        },
        disclosure: {
          feeBps: 0,
          feeRecipient: FEE_RECIPIENT.toBase58(),
          slippageBps: req.slippageBps,
          removeBps: req.removeBps,
          computeUnitLimit: req.computeUnitLimit,
          custody: 'non-custodial-unsigned',
          networkFeeLamportsApprox: sequentialTxs.length * 10_000,
        },
        ...(simulation ? { simulation } : {}),
        note: `Sequential fallback (${sequentialTxs.length} unsigned txs): ${fallbackReason}.`,
      },
    }
  } catch (err) {
    return formatError(err)
  }
}

export const lpZapOutEndpoint: X402EndpointSpec = {
  id: 'lp-zap-out',
  path: '/api/x402/lp-zap/out',
  method: 'POST',
  priceUsdcMicro: LP_ZAP_OUT_PRICE_USDC_MICRO,
  summary: 'Build 1-tx atomic Solana LP zap-out to SOL or USDC',
  description:
    'Withdraws a Solana LP position and atomically swaps output token leg(s) back to SOL or USDC in a single unsigned transaction composed via mainnet lp-zap (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ at 1 bp fee), with live mainnet simulation and fee/slippage disclosures.',
  tags: ['solana', 'lp-zap', 'liquidity', 'defi', 'composer', 'atomic'],
  inputExample: {
    owner: 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB',
    venue: 'raydium-cpmm',
    pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    outputMint: 'SOL',
    removeBps: 10000,
    slippageBps: 100,
    transactionVersion: '0',
    simulate: true,
  },
  outputExample: {
    mode: 'composed',
    direction: 'out',
    owner: 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB',
    venue: 'raydium-cpmm',
    pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    position: '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm',
    outputMint: SOL_MINT,
    outputSymbol: 'SOL',
    transaction: 'AQAAAA==',
    blockhash: '11111111111111111111111111111111',
    lastValidBlockHeight: 310000000,
    signers: ['GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'],
    composer: {
      programId: LP_ZAP_DECLARED_PROGRAM_ID,
      feeBps: 1,
      feeRecipient: FEE_RECIPIENT.toBase58(),
      stepsCount: 2,
      patchedLegs: 1,
    },
    quote: {
      expectedOutputRaw: '1499900000',
      expectedOutputUi: '1.4999',
      outputDecimals: 9,
      minOutputRaw: '1484900000',
      composerFeeRaw: '100000',
      directOutputRaw: '500000000',
    },
    disclosure: {
      feeBps: 1,
      feeRecipient: FEE_RECIPIENT.toBase58(),
      slippageBps: 100,
      removeBps: 10000,
      computeUnitLimit: 1400000,
      custody: 'non-custodial-unsigned',
      networkFeeLamportsApprox: 5000,
    },
    simulation: {
      ok: true,
      err: null,
      unitsConsumed: 184220,
      fee: 5000,
    },
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['owner'],
    properties: {
      owner: { type: 'string', description: 'Owner wallet base58 pubkey' },
      venue: { type: 'string', enum: [...POOL_STATS_VENUES, 'raydium-amm', 'custom'] },
      pool: { type: 'string', description: 'LP pool base58 pubkey' },
      position: { type: 'string', description: 'Optional position base58 pubkey' },
      mint: { type: 'string', description: 'Optional LP token mint pubkey' },
      outputMint: { type: 'string', default: 'SOL', description: 'SOL, USDC, or mint pubkey' },
      removeBps: { type: 'integer', minimum: 1, maximum: 10000, default: 10000 },
      slippageBps: { type: 'integer', minimum: 0, maximum: 1000, default: 100 },
      transactionVersion: { type: 'string', enum: ['0', '1'], default: '0' },
      computeUnitLimit: { type: 'integer', minimum: MIN_CU_LIMIT, maximum: MAX_CU_LIMIT, default: DEFAULT_CU_LIMIT },
      simulate: { type: 'boolean', default: true },
      removeInstructions: { type: 'array', minItems: 1, maxItems: MAX_COMPOSED_STEPS, items: { type: 'object' } },
      swapLegs: { type: 'array', maxItems: MAX_SWAP_LEGS, items: { type: 'object' } },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['mode', 'direction', 'owner', 'outputMint', 'outputSymbol', 'transactions', 'signers', 'quote', 'disclosure'],
    properties: {
      mode: { type: 'string', enum: ['composed', 'sequential-fallback'] },
      direction: { type: 'string', enum: ['out'] },
      owner: { type: 'string' },
      venue: { type: 'string' },
      pool: { type: 'string' },
      position: { type: 'string' },
      outputMint: { type: 'string' },
      outputSymbol: { type: 'string', enum: ['SOL', 'USDC'] },
      transaction: { type: 'string' },
      transactions: { type: 'array', items: { type: 'object' } },
      blockhash: { type: 'string' },
      lastValidBlockHeight: { type: 'integer' },
      builtAtMs: { type: 'integer' },
      expiresAtMs: { type: 'integer' },
      signers: { type: 'array', items: { type: 'string' } },
      composer: { type: 'object' },
      quote: { type: 'object' },
      disclosure: { type: 'object' },
      simulation: { type: 'object' },
      fallbackReason: { type: 'string' },
      note: { type: 'string' },
    },
  },
  handler: handleLpZapOut,
}

export const endpoint: X402EndpointSpec = lpZapOutEndpoint
export default lpZapOutEndpoint
