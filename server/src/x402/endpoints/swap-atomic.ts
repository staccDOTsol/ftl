// Specialized x402 v2 endpoint: POST /api/x402/swap/atomic ($0.0002 / 200 micro-USDC).
// Direct 37-DEX single-pool + 2-hop atomic composed swap quote and unsigned V0 transaction
// builder via SOLANA_SELF_ROUTER and mainnet lp-zap v4 (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ).
// Zero external aggregator API keys, zero custody, strict fail-closed validation.

import { config, redact } from '../../config.ts'
import { ComposeError, FEE_BPS, FEE_RECIPIENT, LIMITS, LP_ZAP_DECLARED_PROGRAM_ID } from '../../solana/compose.ts'
import { DirectVenueError } from '../../solana/direct-adapter.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import type { DecodedSwapTemplate } from '../../solana/program-service.ts'
import { programIds } from '../../solana/programs.ts'
import { transaction, transactionVersion, validPublicKey } from '../../solana/router.ts'
import { DIRECT_SOLANA_VENUES, DirectRouteError, DirectSolanaRouter, type LocalIntent } from '../../solana/self-router.ts'

export const SWAP_ATOMIC_PRICE_USDC_MICRO = 200
export const SWAP_ATOMIC_MAX_STEPS = LIMITS.steps // 8
export const SWAP_ATOMIC_MAX_HOPS = 2
export const SWAP_ATOMIC_MAX_SLIPPAGE_BPS = 1000
export const SWAP_ATOMIC_COMPOSER_PROGRAM_ID = LP_ZAP_DECLARED_PROGRAM_ID

const U64_MAX = (1n << 64n) - 1n
const ATOMIC_UINT_RE = /^[1-9][0-9]{0,19}$/
const SOL_MINT = 'So11111111111111111111111111111111111111112'
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

const FORBIDDEN_CLIENT_OVERRIDES = [
  'feeAccount',
  'feeRecipient',
  'destinationTokenAccount',
  'accounts',
  'routePlan',
] as const

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  headers?: Record<string, string | string[] | undefined>
  payment?: Record<string, unknown>
  services?: Record<string, unknown>
  rpcUrl?: string
  quoteRpcUrl?: string
  composerProgramId?: string
  fetch?: typeof fetch
  localRouter?: Pick<DirectSolanaRouter, 'quote' | 'swap'>
  decodedSwapSource?: (inputMint: string, outputMint: string, limit: number) => Promise<DecodedSwapTemplate[]>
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

export interface ValidatedSwapAtomicRequest {
  inputMint: string
  outputMint: string
  amount: string
  slippageBps: number
  transactionVersion: '0' | '1'
  maxHops: 1 | 2
  mode: 'quote' | 'build'
  userPublicKey?: string
  minOutAmount?: string
  intermediateMints?: string[]
}

export class SwapAtomicValidationError extends Error {
  readonly status = 400
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

function sanitizeMessage(raw: string): string {
  return redact(raw)
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]')
    .replace(/\s+at\s+[^\n]+/g, '')
    .slice(0, 300)
    .trim()
}

function composerIdSet(activeComposerId?: string): Set<string> {
  const ids = new Set<string>([LP_ZAP_DECLARED_PROGRAM_ID])
  if (config.lpZapProgramId) ids.add(config.lpZapProgramId)
  if (activeComposerId && validPublicKey(activeComposerId)) ids.add(activeComposerId)
  return ids
}

function assertValidPubkey(value: unknown, field: string, composerIds: Set<string>): string {
  if (typeof value !== 'string' || !validPublicKey(value)) {
    throw new SwapAtomicValidationError('INVALID_PUBKEY', `${field} must be a valid 32-byte base58 Solana public key`)
  }
  if (composerIds.has(value)) {
    throw new SwapAtomicValidationError(
      'SELF_COMPOSE_FORBIDDEN',
      `Self-compose of lp-zap program ${value} is forbidden in ${field}`,
    )
  }
  return value
}

function assertAtomicU64(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ATOMIC_UINT_RE.test(value)) {
    throw new SwapAtomicValidationError('INVALID_AMOUNT', `${field} must be a positive atomic integer string`)
  }
  if (BigInt(value) > U64_MAX) {
    throw new SwapAtomicValidationError('INVALID_AMOUNT', `${field} exceeds u64 maximum`)
  }
  return value
}

export function validateSwapAtomicRequest(
  rawBody: unknown,
  activeComposerId?: string,
): ValidatedSwapAtomicRequest {
  if (!isPlainObject(rawBody)) {
    throw new SwapAtomicValidationError('INVALID_BODY', 'Request body must be a JSON object')
  }

  const composerIds = composerIdSet(activeComposerId)

  for (const forbidden of FORBIDDEN_CLIENT_OVERRIDES) {
    if (rawBody[forbidden] !== undefined) {
      throw new SwapAtomicValidationError(
        'OVERRIDE_FORBIDDEN',
        `Client-supplied ${forbidden} override is not allowed`,
      )
    }
  }

  for (const progField of ['composerProgramId', 'programId', 'targetProgram'] as const) {
    const val = rawBody[progField]
    if (val !== undefined) {
      if (typeof val !== 'string' || !validPublicKey(val)) {
        throw new SwapAtomicValidationError('INVALID_PUBKEY', `${progField} must be a valid Solana public key`)
      }
      if (composerIds.has(val)) {
        throw new SwapAtomicValidationError(
          'SELF_COMPOSE_FORBIDDEN',
          `Self-compose of lp-zap program ${val} is forbidden`,
        )
      }
      throw new SwapAtomicValidationError(
        'OVERRIDE_FORBIDDEN',
        `Client-supplied ${progField} override is not allowed`,
      )
    }
  }

  if (rawBody.steps !== undefined) {
    if (!Array.isArray(rawBody.steps)) {
      throw new SwapAtomicValidationError('INVALID_STEPS', 'steps must be an array')
    }
    if (rawBody.steps.length > SWAP_ATOMIC_MAX_STEPS) {
      throw new SwapAtomicValidationError(
        'STEP_LIMIT_EXCEEDED',
        `Maximum ${SWAP_ATOMIC_MAX_STEPS} composed steps allowed`,
      )
    }
    for (let i = 0; i < rawBody.steps.length; i++) {
      const step = rawBody.steps[i]
      if (!isPlainObject(step)) {
        throw new SwapAtomicValidationError('INVALID_STEPS', `steps[${i}] must be an object`)
      }
      for (const keyField of ['programId', 'ammKey', 'pool', 'inputMint', 'outputMint'] as const) {
        if (step[keyField] !== undefined) {
          assertValidPubkey(step[keyField], `steps[${i}].${keyField}`, composerIds)
        }
      }
      if (step.accounts !== undefined) {
        if (!Array.isArray(step.accounts) || step.accounts.length > LIMITS.stepAccounts) {
          throw new SwapAtomicValidationError(
            'STEP_LIMIT_EXCEEDED',
            `steps[${i}].accounts exceeds maximum of ${LIMITS.stepAccounts} accounts`,
          )
        }
        for (let j = 0; j < step.accounts.length; j++) {
          const acc = step.accounts[j]
          const pubkey = isPlainObject(acc) ? acc.pubkey : acc
          assertValidPubkey(pubkey, `steps[${i}].accounts[${j}]`, composerIds)
        }
      }
    }
    if (rawBody.steps.length > 0) {
      throw new SwapAtomicValidationError(
        'CLIENT_STEPS_FORBIDDEN',
        'Client-supplied executable swap steps are not accepted; routes are derived from on-chain pool state',
      )
    }
  }

  let intermediateMints: string[] | undefined
  if (rawBody.intermediateMints !== undefined) {
    if (!Array.isArray(rawBody.intermediateMints)) {
      throw new SwapAtomicValidationError('INVALID_INTERMEDIATES', 'intermediateMints must be an array of pubkeys')
    }
    if (rawBody.intermediateMints.length > SWAP_ATOMIC_MAX_STEPS) {
      throw new SwapAtomicValidationError(
        'ARRAY_LIMIT_EXCEEDED',
        `intermediateMints cannot exceed ${SWAP_ATOMIC_MAX_STEPS} entries`,
      )
    }
    intermediateMints = rawBody.intermediateMints.map((m, i) =>
      assertValidPubkey(m, `intermediateMints[${i}]`, composerIds),
    )
  }

  const inputMint = assertValidPubkey(rawBody.inputMint, 'inputMint', composerIds)
  const outputMint = assertValidPubkey(rawBody.outputMint, 'outputMint', composerIds)
  if (inputMint === outputMint) {
    throw new SwapAtomicValidationError('IDENTICAL_MINTS', 'inputMint and outputMint must be different token mints')
  }

  const amount = assertAtomicU64(rawBody.amount, 'amount')

  let slippageBps = 100
  if (rawBody.slippageBps !== undefined) {
    if (
      typeof rawBody.slippageBps !== 'number' ||
      !Number.isInteger(rawBody.slippageBps) ||
      rawBody.slippageBps < 0 ||
      rawBody.slippageBps > SWAP_ATOMIC_MAX_SLIPPAGE_BPS
    ) {
      throw new SwapAtomicValidationError(
        'INVALID_SLIPPAGE',
        `slippageBps must be an integer between 0 and ${SWAP_ATOMIC_MAX_SLIPPAGE_BPS}`,
      )
    }
    slippageBps = rawBody.slippageBps
  }

  let txVersion: '0' | '1' = '0'
  if (rawBody.transactionVersion !== undefined) {
    if (rawBody.transactionVersion !== '0' && rawBody.transactionVersion !== '1') {
      throw new SwapAtomicValidationError('INVALID_TX_VERSION', 'transactionVersion must be "0" or "1"')
    }
    txVersion = rawBody.transactionVersion
  }

  let maxHops: 1 | 2 = 2
  if (rawBody.maxHops !== undefined) {
    if (
      typeof rawBody.maxHops !== 'number' ||
      !Number.isInteger(rawBody.maxHops) ||
      rawBody.maxHops < 1 ||
      rawBody.maxHops > SWAP_ATOMIC_MAX_HOPS
    ) {
      throw new SwapAtomicValidationError(
        'INVALID_MAX_HOPS',
        `maxHops must be an integer between 1 and ${SWAP_ATOMIC_MAX_HOPS} (composer hard limit ${SWAP_ATOMIC_MAX_STEPS} steps)`,
      )
    }
    maxHops = rawBody.maxHops as 1 | 2
  }

  let minOutAmount: string | undefined
  if (rawBody.minOutAmount !== undefined) {
    minOutAmount = assertAtomicU64(rawBody.minOutAmount, 'minOutAmount')
  }

  let userPublicKey: string | undefined
  if (rawBody.userPublicKey !== undefined) {
    userPublicKey = assertValidPubkey(rawBody.userPublicKey, 'userPublicKey', composerIds)
  } else if (rawBody.payer !== undefined) {
    userPublicKey = assertValidPubkey(rawBody.payer, 'payer', composerIds)
  }

  let mode: 'quote' | 'build'
  if (rawBody.mode !== undefined) {
    if (rawBody.mode !== 'quote' && rawBody.mode !== 'build') {
      throw new SwapAtomicValidationError('INVALID_MODE', 'mode must be "quote" or "build"')
    }
    mode = rawBody.mode
  } else {
    mode = userPublicKey ? 'build' : 'quote'
  }

  if (mode === 'build' && !userPublicKey) {
    throw new SwapAtomicValidationError('MISSING_WALLET', 'userPublicKey is required when mode is "build"')
  }

  return {
    inputMint,
    outputMint,
    amount,
    slippageBps,
    transactionVersion: txVersion,
    maxHops,
    mode,
    ...(userPublicKey ? { userPublicKey } : {}),
    ...(minOutAmount ? { minOutAmount } : {}),
    ...(intermediateMints ? { intermediateMints } : {}),
  }
}

const routerCache = new Map<string, DirectSolanaRouter>()

function resolveRouter(
  ctx: X402HandlerContext,
  composerProgramId: string | undefined,
): Pick<DirectSolanaRouter, 'quote' | 'swap'> {
  const svc = isPlainObject(ctx.services) ? ctx.services : {}
  const injectedRouter = (ctx.localRouter ?? svc.localRouter) as Pick<DirectSolanaRouter, 'quote' | 'swap'> | undefined
  if (injectedRouter) return injectedRouter
  const rpcUrl =
    (typeof ctx.quoteRpcUrl === 'string' ? ctx.quoteRpcUrl : undefined) ??
    (typeof ctx.rpcUrl === 'string' ? ctx.rpcUrl : undefined) ??
    (typeof svc.quoteRpcUrl === 'string' ? svc.quoteRpcUrl : undefined) ??
    (typeof svc.rpcUrl === 'string' ? svc.rpcUrl : undefined) ??
    config.solanaQuoteRpc ??
    config.solanaRpc
  if (!rpcUrl) {
    throw new DirectRouteError(503, 'Solana self-router RPC is not configured')
  }
  const customFetch = (ctx.fetch ?? svc.fetch) as typeof fetch | undefined
  const decodedSource = (ctx.decodedSwapSource ?? svc.decodedSwapSource) as
    | ((inputMint: string, outputMint: string, limit: number) => Promise<DecodedSwapTemplate[]>)
    | undefined
  if (customFetch || decodedSource) {
    return new DirectSolanaRouter(rpcUrl, {
      composerProgramId,
      decodedSwapSource: decodedSource,
      rpc: { fetch: customFetch ?? solanaRpcFetch },
    })
  }
  const cacheKey = `${rpcUrl}::${composerProgramId ?? ''}`
  let cached = routerCache.get(cacheKey)
  if (!cached) {
    cached = new DirectSolanaRouter(rpcUrl, {
      composerProgramId,
      rpc: { fetch: solanaRpcFetch },
    })
    routerCache.set(cacheKey, cached)
  }
  return cached
}

function validateRouteQuote(
  quote: unknown,
  intent: LocalIntent,
  composerIds: Set<string>,
): Record<string, unknown> {
  if (!isPlainObject(quote)) {
    throw new DirectRouteError(502, 'Self-router returned an invalid quote object')
  }
  if (
    quote.inputMint !== intent.inputMint ||
    quote.outputMint !== intent.outputMint ||
    quote.inAmount !== intent.amount
  ) {
    throw new DirectRouteError(502, 'Self-router returned a mismatched swap pair or amount')
  }
  if (
    typeof quote.outAmount !== 'string' ||
    !ATOMIC_UINT_RE.test(quote.outAmount) ||
    BigInt(quote.outAmount) > U64_MAX ||
    typeof quote.otherAmountThreshold !== 'string' ||
    !ATOMIC_UINT_RE.test(quote.otherAmountThreshold) ||
    BigInt(quote.otherAmountThreshold) > BigInt(quote.outAmount)
  ) {
    throw new DirectRouteError(502, 'Self-router returned invalid output or minimum bounds')
  }
  if (!Array.isArray(quote.routePlan) || quote.routePlan.length < 1 || quote.routePlan.length > SWAP_ATOMIC_MAX_STEPS) {
    throw new DirectRouteError(502, 'Self-router returned an out-of-bounds route plan')
  }
  for (const leg of quote.routePlan) {
    if (!isPlainObject(leg) || !isPlainObject(leg.swapInfo)) {
      throw new DirectRouteError(502, 'Self-router returned a malformed route leg')
    }
    const ammKey = leg.swapInfo.ammKey
    if (typeof ammKey === 'string' && composerIds.has(ammKey)) {
      throw new SwapAtomicValidationError('SELF_COMPOSE_FORBIDDEN', 'Route plan cannot self-compose lp-zap program')
    }
  }
  const hops = typeof quote.hops === 'number' && Number.isInteger(quote.hops) ? quote.hops : quote.routePlan.length
  if (hops < 1 || hops > SWAP_ATOMIC_MAX_STEPS) {
    throw new DirectRouteError(502, 'Self-router returned an out-of-bounds hop count')
  }

  return {
    inputMint: quote.inputMint,
    outputMint: quote.outputMint,
    inAmount: quote.inAmount,
    outAmount: quote.outAmount,
    otherAmountThreshold: quote.otherAmountThreshold,
    swapMode: 'ExactIn',
    slippageBps: intent.slippageBps,
    transactionVersion: intent.transactionVersion,
    priceImpactPct: quote.priceImpactPct ?? null,
    contextSlot: typeof quote.contextSlot === 'number' ? quote.contextSlot : null,
    hops,
    composed: quote.composed === true || hops > 1,
    ...(quote.decoded === true && typeof quote.decodedProgramId === 'string'
      ? {
          decoded: true,
          decodedProgramId: quote.decodedProgramId,
          ...(typeof quote.decodedProgramName === 'string' ? { decodedProgramName: quote.decodedProgramName } : {}),
        }
      : {}),
    routePlan: quote.routePlan,
  }
}

export async function handleSwapAtomic(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const svc = isPlainObject(ctx.services) ? ctx.services : {}
    const ctxComposerId =
      (typeof ctx.composerProgramId === 'string' ? ctx.composerProgramId : undefined) ??
      (typeof svc.composerProgramId === 'string' ? svc.composerProgramId : undefined)
    const activeComposerId = ctxComposerId ?? config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
    const composerIds = composerIdSet(activeComposerId)
    const req = validateSwapAtomicRequest(body, activeComposerId)

    const intent: LocalIntent = {
      inputMint: req.inputMint,
      outputMint: req.outputMint,
      amount: req.amount,
      slippageBps: req.slippageBps,
      transactionVersion: req.transactionVersion,
    }

    const effectiveComposerId = req.maxHops === 1 ? undefined : activeComposerId
    const router = resolveRouter(ctx, effectiveComposerId)

    if (req.mode === 'quote') {
      const quoted = await router.quote(intent)
      const safeQuote = validateRouteQuote(quoted?.quote, intent, composerIds)
      if (req.minOutAmount && BigInt(String(safeQuote.outAmount)) < BigInt(req.minOutAmount)) {
        return {
          status: 409,
          body: {
            ok: false,
            code: 'SLIPPAGE_FLOOR_NOT_MET',
            error: 'Current quoted output is below requested minOutAmount',
          },
        }
      }
      const composedUsed = safeQuote.composed === true
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'quote',
          router: 'solana-self-router',
          zeroAggregatorApiKey: true,
          indexedDexCount: programIds.length,
          directVenues: [...DIRECT_SOLANA_VENUES],
          composer: {
            programId: activeComposerId,
            feeBps: Number(FEE_BPS),
            feeRecipient: FEE_RECIPIENT.toBase58(),
            enabled: req.maxHops > 1,
            used: composedUsed,
          },
          quote: safeQuote,
          transaction: null,
        },
      }
    }

    // Build mode: single-pass atomic quote + unsigned V0/V1 build + on-chain simulation.
    // When minOutAmount is omitted, pass '1' so DirectSolanaRouter enforces its own
    // slippageBps-computed floor (max(protectedMinimum, route.minimum)) without double quoting.
    const floorArg = req.minOutAmount ?? '1'
    const built = await router.swap(intent, req.userPublicKey!, floorArg)
    if (!isPlainObject(built) || typeof built.swapTransaction !== 'string') {
      throw new DirectRouteError(502, 'Self-router did not return a swap transaction')
    }
    if (typeof built.lastValidBlockHeight !== 'number' || !Number.isSafeInteger(built.lastValidBlockHeight) || built.lastValidBlockHeight < 1) {
      throw new DirectRouteError(502, 'Self-router returned an invalid transaction expiry height')
    }
    // Verify the unsigned transaction wire format and version match the request.
    try {
      transaction(built.swapTransaction, false)
    } catch {
      throw new DirectRouteError(502, 'Self-router returned a malformed unsigned transaction')
    }
    if (transactionVersion(built.swapTransaction) !== req.transactionVersion) {
      throw new DirectRouteError(502, 'Self-router returned a different transaction version than requested')
    }

    const safeQuote = validateRouteQuote(built.quoteResponse, intent, composerIds)
    const composedUsed = built.composed === true || safeQuote.composed === true

    return {
      status: 200,
      body: {
        ok: true,
        mode: 'build',
        router: 'solana-self-router',
        zeroAggregatorApiKey: true,
        indexedDexCount: programIds.length,
        directVenues: [...DIRECT_SOLANA_VENUES],
        composer: {
          programId: activeComposerId,
          feeBps: Number(FEE_BPS),
          feeRecipient: FEE_RECIPIENT.toBase58(),
          enabled: req.maxHops > 1,
          used: composedUsed,
        },
        quote: safeQuote,
        transaction: {
          swapTransaction: built.swapTransaction,
          encoding: 'base64',
          transactionVersion: req.transactionVersion,
          lastValidBlockHeight: built.lastValidBlockHeight,
          prioritizationFeeLamports: typeof built.prioritizationFeeLamports === 'number' ? built.prioritizationFeeLamports : 0,
          feePayer: req.userPublicKey!,
          unsigned: true,
          simulated: true,
        },
      },
    }
  } catch (err) {
    if (err instanceof SwapAtomicValidationError) {
      return {
        status: 400,
        body: { ok: false, code: err.code, error: err.message },
      }
    }
    if (err instanceof DirectRouteError) {
      const status = err.status >= 400 && err.status < 600 ? err.status : 503
      return {
        status,
        body: {
          ok: false,
          code: status === 404 ? 'NO_ROUTE' : status === 409 ? 'SLIPPAGE_EXCEEDED' : status === 503 ? 'RPC_UNAVAILABLE' : 'ROUTE_ERROR',
          error: sanitizeMessage(err.message) || 'Swap routing failed',
          ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
        },
      }
    }
    if (err instanceof DirectVenueError || err instanceof ComposeError) {
      return {
        status: 422,
        body: {
          ok: false,
          code: 'ROUTE_BUILD_ERROR',
          error: sanitizeMessage(err.message) || 'Route could not be composed',
        },
      }
    }
    if (isPlainObject(err) && typeof err.status === 'number' && Number.isInteger(err.status) && err.status >= 400 && err.status < 600) {
      const status = err.status
      const message = typeof err.message === 'string' ? sanitizeMessage(err.message) : 'Atomic swap request failed'
      return {
        status,
        body: {
          ok: false,
          code: status === 404 ? 'NO_ROUTE' : status === 409 ? 'SLIPPAGE_EXCEEDED' : 'ROUTE_ERROR',
          error: message || 'Atomic swap request failed',
          ...(typeof err.retryAfter === 'number' && Number.isSafeInteger(err.retryAfter) && err.retryAfter > 0
            ? { retryAfter: err.retryAfter }
            : {}),
        },
      }
    }
    return {
      status: 503,
      body: {
        ok: false,
        code: 'ROUTER_UNAVAILABLE',
        error: 'Atomic swap routing is temporarily unavailable',
      },
    }
  }
}

export const swapAtomicEndpoint: X402EndpointSpec = {
  id: 'swap-atomic',
  path: '/api/x402/swap/atomic',
  method: 'POST',
  priceUsdcMicro: SWAP_ATOMIC_PRICE_USDC_MICRO,
  summary: 'Quote and build atomic 37-DEX Solana V0 swap via lp-zap',
  description:
    'Quotes direct single-pool and 2-hop atomic lp-zap v4 (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp fee) swaps across 37 FTL-indexed Solana DEXs via SOLANA_SELF_ROUTER with zero external aggregator API keys, and optionally builds and simulates an unsigned V0 transaction.',
  tags: ['solana', 'swap', 'dex', 'atomic', 'lp-zap', 'self-router', 'v0'],
  inputExample: {
    inputMint: SOL_MINT,
    outputMint: USDC_MINT,
    amount: '10000000',
    slippageBps: 100,
    transactionVersion: '0',
    maxHops: 2,
    userPublicKey: '53cTDPa69sUXtn4FiuXiKEipJGkUUaNxoisBiuSFkd5i',
  },
  outputExample: {
    ok: true,
    mode: 'build',
    router: 'solana-self-router',
    zeroAggregatorApiKey: true,
    indexedDexCount: 37,
    directVenues: ['meteora-damm-v2', 'pumpswap', 'meteora-dlmm', 'orca', 'raydium-cpmm', 'raydium-clmm'],
    composer: {
      programId: LP_ZAP_DECLARED_PROGRAM_ID,
      feeBps: Number(FEE_BPS),
      feeRecipient: FEE_RECIPIENT.toBase58(),
      enabled: true,
      used: true,
    },
    quote: {
      inputMint: SOL_MINT,
      outputMint: USDC_MINT,
      inAmount: '10000000',
      outAmount: '1845210',
      otherAmountThreshold: '1826757',
      swapMode: 'ExactIn',
      slippageBps: 100,
      transactionVersion: '0',
      priceImpactPct: null,
      contextSlot: 340000000,
      hops: 2,
      composed: true,
      routePlan: [
        {
          percent: 100,
          swapInfo: {
            ammKey: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
            label: 'Raydium CLMM',
            inputMint: SOL_MINT,
            outputMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
            inAmount: '10000000',
            outAmount: '1848000',
            feeAmount: '1848',
            feeMint: SOL_MINT,
          },
        },
        {
          percent: 100,
          swapInfo: {
            ammKey: 'HJPjoWUrhoZzkNfRpHuieeFk9WcZWjwy6PBjZ81ngndJ',
            label: 'Orca Whirlpool',
            inputMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
            outputMint: USDC_MINT,
            inAmount: '1847815',
            outAmount: '1845395',
            feeAmount: '185',
            feeMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
          },
        },
      ],
    },
    transaction: {
      swapTransaction: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAED',
      encoding: 'base64',
      transactionVersion: '0',
      lastValidBlockHeight: 315000000,
      prioritizationFeeLamports: 0,
      feePayer: '53cTDPa69sUXtn4FiuXiKEipJGkUUaNxoisBiuSFkd5i',
      unsigned: true,
      simulated: true,
    },
  },
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['inputMint', 'outputMint', 'amount'],
    properties: {
      inputMint: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Input SPL token mint address (32-byte base58 Solana public key)',
      },
      outputMint: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Output SPL token mint address (32-byte base58 Solana public key, distinct from inputMint)',
      },
      amount: {
        type: 'string',
        pattern: '^[1-9][0-9]{0,19}$',
        description: 'Exact input amount in atomic token base units (u64)',
      },
      userPublicKey: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional wallet public key; when provided, builds and simulates an unsigned V0 transaction',
      },
      slippageBps: {
        type: 'integer',
        minimum: 0,
        maximum: SWAP_ATOMIC_MAX_SLIPPAGE_BPS,
        default: 100,
        description: 'Slippage tolerance in basis points (0 to 1000)',
      },
      minOutAmount: {
        type: 'string',
        pattern: '^[1-9][0-9]{0,19}$',
        description: 'Optional caller-enforced stricter minimum output floor in atomic units (u64)',
      },
      transactionVersion: {
        type: 'string',
        enum: ['0', '1'],
        default: '0',
        description: 'Solana transaction wire version ("0" for V0 default, "1" for V1)',
      },
      maxHops: {
        type: 'integer',
        minimum: 1,
        maximum: SWAP_ATOMIC_MAX_HOPS,
        default: 2,
        description: '1 for direct single-pool only, 2 to include 2-hop atomic lp-zap composed routes',
      },
      mode: {
        type: 'string',
        enum: ['quote', 'build'],
        description: 'Defaults to "build" when userPublicKey is present, otherwise "quote"',
      },
      intermediateMints: {
        type: 'array',
        maxItems: SWAP_ATOMIC_MAX_STEPS,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional bounded list (max 8) of validated intermediate mint addresses',
      },
    },
  },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: ['ok', 'mode', 'router', 'zeroAggregatorApiKey', 'indexedDexCount', 'directVenues', 'composer', 'quote', 'transaction'],
    properties: {
      ok: { type: 'boolean' },
      mode: { type: 'string', enum: ['quote', 'build'] },
      router: { type: 'string', const: 'solana-self-router' },
      zeroAggregatorApiKey: { type: 'boolean', const: true },
      indexedDexCount: { type: 'integer', minimum: 1 },
      directVenues: { type: 'array', items: { type: 'string' } },
      composer: {
        type: 'object',
        required: ['programId', 'feeBps', 'feeRecipient', 'enabled', 'used'],
        properties: {
          programId: { type: 'string' },
          feeBps: { type: 'integer' },
          feeRecipient: { type: 'string' },
          enabled: { type: 'boolean' },
          used: { type: 'boolean' },
        },
      },
      quote: {
        type: 'object',
        required: [
          'inputMint',
          'outputMint',
          'inAmount',
          'outAmount',
          'otherAmountThreshold',
          'swapMode',
          'slippageBps',
          'transactionVersion',
          'hops',
          'composed',
          'routePlan',
        ],
        properties: {
          inputMint: { type: 'string' },
          outputMint: { type: 'string' },
          inAmount: { type: 'string' },
          outAmount: { type: 'string' },
          otherAmountThreshold: { type: 'string' },
          swapMode: { type: 'string', const: 'ExactIn' },
          slippageBps: { type: 'integer' },
          transactionVersion: { type: 'string', enum: ['0', '1'] },
          priceImpactPct: { type: ['string', 'number', 'null'] },
          contextSlot: { type: ['integer', 'null'] },
          hops: { type: 'integer', minimum: 1, maximum: SWAP_ATOMIC_MAX_STEPS },
          composed: { type: 'boolean' },
          routePlan: { type: 'array', minItems: 1, maxItems: SWAP_ATOMIC_MAX_STEPS },
        },
      },
      transaction: {
        type: ['object', 'null'],
        properties: {
          swapTransaction: { type: 'string' },
          encoding: { type: 'string', const: 'base64' },
          transactionVersion: { type: 'string', enum: ['0', '1'] },
          lastValidBlockHeight: { type: 'integer' },
          prioritizationFeeLamports: { type: 'integer' },
          feePayer: { type: 'string' },
          unsigned: { type: 'boolean', const: true },
          simulated: { type: 'boolean' },
        },
      },
    },
  },
  handler: handleSwapAtomic,
}

export const endpoint: X402EndpointSpec = swapAtomicEndpoint
export default swapAtomicEndpoint
