// Specialized x402 v2 endpoint: POST /api/x402/composer/intent ($0.0005 / 500 micro-USDC).
// Compiles a natural-language Solana intent into an unsigned V0 atomic lp-zap
// (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp on fee-enabled hops) transaction
// with live mainnet simulation, fresh builtAtMs/expiresAtMs timestamps, and a verified
// depth-0 + depth-1 CPI program list across FTL's 37 indexed Solana DEXs and core programs.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { VersionedTransaction } from '@solana/web3.js'
import { config, redact } from '../../config.ts'
import {
  FEE_BPS,
  FEE_RECIPIENT,
  LIMITS,
  LP_ZAP_DECLARED_PROGRAM_ID,
  decodeCompose,
} from '../../solana/compose.ts'
import {
  COMPOSER_INTERNAL_CALL,
  createComposerServiceHandler,
  type ComposerRouterBridge,
} from '../../solana/composer-service.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { programIds, venueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'
import type { TokenSummary } from '../../../../shared/types.ts'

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
  router?: ComposerRouterBridge
  hotTokens?: (limit: number) => TokenSummary[]
  composerHandler?: ReturnType<typeof createComposerServiceHandler>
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
  handler: (
    body: Record<string, unknown>,
    ctx: X402HandlerContext,
  ) => Promise<{ status: number; body: Record<string, unknown> }>
}

export interface VerifiedProgramEntry {
  programId: string
  name: string
  category: 'composer' | 'dex' | 'core' | 'unknown'
  verified: boolean
  depth: 0 | 1
  venue?: string
}

export interface TxProgramInspection {
  isV0: boolean
  blockhash: string | null
  usesComposer: boolean
  composedSteps: number
  watchAccounts: number
  finalChecks: number
  selfComposeDetected: boolean
  verifiedPrograms: VerifiedProgramEntry[]
  allProgramsVerified: boolean
}

const MAX_INTENT_LENGTH = 512
const MAX_PLANS = 8
const MAX_STEPS = LIMITS.steps // 8
const MAX_ALLOWED_PROGRAMS = 8
const MIN_SLIPPAGE_BPS = 1
const MAX_SLIPPAGE_BPS = 5_000
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const PUBKEY_TOKEN_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g

const CORE_RECOGNIZED_PROGRAMS: Record<string, string> = {
  '11111111111111111111111111111111': 'System Program',
  ComputeBudget111111111111111111111111111111: 'Compute Budget',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'SPL Token',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'Token-2022',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'SPL Memo',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter v6',
  AddressLookupTab1e1111111111111111111111111: 'Address Lookup Table',
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const isSelfComposeId = (value: string, composerProgramId: string): boolean =>
  value === LP_ZAP_DECLARED_PROGRAM_ID || value === composerProgramId

function sanitizeErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : fallback
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || fallback
  const clean = redact(firstLine)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***')
    .replace(/https?:\/\/[^\s@]+@[^\s]+/gi, 'https://***')
    .replace(/([?&](?:api[-_]?key|token|key|secret)=)[^&\s]+/gi, '$1***')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]')
    .slice(0, 200)
  return clean || fallback
}

function errorResponse(status: number, code: string, error: string): { status: number; body: Record<string, unknown> } {
  return {
    status,
    body: {
      ok: false,
      code,
      error,
    },
  }
}

function classifyProgram(
  programId: string,
  depth: 0 | 1,
  composerProgramId: string,
): VerifiedProgramEntry {
  if (programId === composerProgramId || programId === LP_ZAP_DECLARED_PROGRAM_ID) {
    return {
      programId,
      name: `FTL lp-zap v4 (Atomic Composer · ${Number(FEE_BPS)} bp)`,
      category: 'composer',
      verified: true,
      depth,
    }
  }
  const venue = venueOf.get(programId)
  if (venue) {
    return {
      programId,
      name: venue,
      venue,
      category: 'dex',
      verified: true,
      depth,
    }
  }
  const coreName = CORE_RECOGNIZED_PROGRAMS[programId]
  if (coreName) {
    return {
      programId,
      name: coreName,
      category: 'core',
      verified: true,
      depth,
    }
  }
  return {
    programId,
    name: 'Unrecognized Program',
    category: 'unknown',
    verified: false,
    depth,
  }
}

export function inspectV0Transaction(
  txBase64: string,
  composerProgramId: string,
): TxProgramInspection {
  const raw = Buffer.from(txBase64, 'base64')
  const tx = VersionedTransaction.deserialize(raw)
  const isV0 = tx.version === 0
  const staticKeys = tx.message.staticAccountKeys.map(k => k.toBase58())
  const seen = new Map<string, VerifiedProgramEntry>()
  const addProgram = (programId: string | undefined, depth: 0 | 1) => {
    if (!programId || !validPublicKey(programId)) return
    const existing = seen.get(programId)
    if (!existing) {
      seen.set(programId, classifyProgram(programId, depth, composerProgramId))
    } else if (depth < existing.depth) {
      seen.set(programId, { ...existing, depth })
    }
  }

  let usesComposer = false
  let composedSteps = 0
  let watchAccounts = 0
  let finalChecks = 0
  let selfComposeDetected = false

  for (const ci of tx.message.compiledInstructions) {
    const topProg = staticKeys[ci.programIdIndex]
    addProgram(topProg, 0)
    if (topProg && isSelfComposeId(topProg, composerProgramId)) {
      usesComposer = true
      try {
        const desc = decodeCompose(ci.data)
        composedSteps += desc.steps.length
        watchAccounts += desc.watch.length
        finalChecks += desc.checks.length
        for (const step of desc.steps) {
          const outerKeyIdx = ci.accountKeyIndexes[step.programIndex]
          const innerProg = outerKeyIdx !== undefined ? staticKeys[outerKeyIdx] : undefined
          if (innerProg && isSelfComposeId(innerProg, composerProgramId)) {
            selfComposeDetected = true
          }
          addProgram(innerProg, 1)
        }
      } catch {
        // Non-compose or malformed instruction data targeting composer program.
      }
    }
  }

  const verifiedPrograms = [...seen.values()].sort((a, b) => a.depth - b.depth)
  const allProgramsVerified = verifiedPrograms.length > 0 && verifiedPrograms.every(p => p.verified)
  return {
    isV0,
    blockhash: tx.message.recentBlockhash || null,
    usesComposer,
    composedSteps,
    watchAccounts,
    finalChecks,
    selfComposeDetected,
    verifiedPrograms,
    allProgramsVerified,
  }
}

async function invokeComposerRoute(
  composerHandler: ReturnType<typeof createComposerServiceHandler>,
  pathname: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, any> }> {
  let capturedStatus = 502
  let capturedBody = ''
  const req = {
    method: 'POST',
    url: pathname,
    headers: { 'content-type': 'application/json' },
    [COMPOSER_INTERNAL_CALL]: true,
  } as unknown as IncomingMessage

  const res = {
    writeHead(status: number) {
      capturedStatus = status
      return this
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) capturedBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      return this
    },
  } as unknown as ServerResponse

  await composerHandler(req, res, new URL(pathname, 'http://127.0.0.1'), JSON.stringify(payload))

  let parsed: Record<string, any> = {}
  try {
    const v = JSON.parse(capturedBody || '{}')
    if (isPlainObject(v)) parsed = v
  } catch {
    parsed = { error: 'Malformed composer response' }
  }
  return { status: capturedStatus, data: parsed }
}

interface ValidatedIntentInput {
  intent: string
  effectiveIntent: string
  payer: string
  maxPlans: number
  maxSteps: number
  slippageBps: number
  simulate: boolean
  requireAtomic: boolean
  allowedPrograms: Set<string> | null
}

function validateInput(
  body: unknown,
  composerProgramId: string,
): { ok: true; value: ValidatedIntentInput } | { ok: false; response: { status: number; body: Record<string, unknown> } } {
  if (!isPlainObject(body)) {
    return { ok: false, response: errorResponse(400, 'INVALID_BODY', 'Request body must be a JSON object') }
  }

  const payer = typeof body.payer === 'string' ? body.payer.trim() : ''
  if (!validPublicKey(payer)) {
    return { ok: false, response: errorResponse(400, 'INVALID_PAYER', 'payer must be a valid base58 Solana public key') }
  }
  if (isSelfComposeId(payer, composerProgramId)) {
    return { ok: false, response: errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed') }
  }

  const rawIntent = typeof body.intent === 'string' ? body.intent.trim() : ''
  if (!rawIntent) {
    return { ok: false, response: errorResponse(400, 'INVALID_INTENT', 'intent must be a non-empty string') }
  }
  if (rawIntent.length > MAX_INTENT_LENGTH) {
    return { ok: false, response: errorResponse(400, 'INTENT_TOO_LONG', `intent must be at most ${MAX_INTENT_LENGTH} characters`) }
  }
  if (CONTROL_CHAR_RE.test(rawIntent)) {
    return { ok: false, response: errorResponse(400, 'INVALID_INTENT', 'intent contains disallowed control characters') }
  }
  if (rawIntent.includes(LP_ZAP_DECLARED_PROGRAM_ID) || rawIntent.includes(composerProgramId)) {
    return { ok: false, response: errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed') }
  }

  // Validate optional pubkey fields and guard against self-composition.
  const optionalPubkeyFields = ['targetMint', 'outputMint', 'inputMint', 'recipient', 'targetProgram', 'programId'] as const
  const extraPubkeys: string[] = []
  for (const field of optionalPubkeyFields) {
    const val = body[field]
    if (val === undefined) continue
    if (typeof val !== 'string' || !validPublicKey(val.trim())) {
      return { ok: false, response: errorResponse(400, 'INVALID_PUBKEY', `${field} must be a valid base58 Solana public key`) }
    }
    const trimmed = val.trim()
    if (isSelfComposeId(trimmed, composerProgramId)) {
      return { ok: false, response: errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed') }
    }
    if ((field === 'targetMint' || field === 'outputMint' || field === 'recipient') && !rawIntent.includes(trimmed)) {
      extraPubkeys.push(trimmed)
    }
  }

  // Bound and reject adversarial steps/instructions arrays if supplied.
  for (const arrField of ['instructions', 'steps'] as const) {
    const arr = body[arrField]
    if (arr === undefined) continue
    if (!Array.isArray(arr)) {
      return { ok: false, response: errorResponse(400, 'INVALID_STEPS', `${arrField} must be an array`) }
    }
    if (arr.length > MAX_STEPS) {
      return { ok: false, response: errorResponse(400, 'STEPS_LIMIT_EXCEEDED', `Maximum ${MAX_STEPS} steps allowed`) }
    }
    for (const item of arr) {
      if (!isPlainObject(item)) {
        return { ok: false, response: errorResponse(400, 'INVALID_STEPS', `Each entry in ${arrField} must be an object`) }
      }
      const pid = typeof item.programId === 'string' ? item.programId.trim() : ''
      if (pid && isSelfComposeId(pid, composerProgramId)) {
        return { ok: false, response: errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed') }
      }
      if (pid && pid !== 'native' && !validPublicKey(pid)) {
        return { ok: false, response: errorResponse(400, 'INVALID_PUBKEY', 'Step programId must be "native" or a valid base58 public key') }
      }
    }
  }

  let maxPlans = 3
  if (body.maxPlans !== undefined) {
    const n = Number(body.maxPlans)
    if (!Number.isInteger(n) || n < 1 || n > MAX_PLANS) {
      return { ok: false, response: errorResponse(400, 'INVALID_MAX_PLANS', `maxPlans must be an integer between 1 and ${MAX_PLANS}`) }
    }
    maxPlans = n
  }

  let maxSteps = MAX_STEPS
  if (body.maxSteps !== undefined) {
    const n = Number(body.maxSteps)
    if (!Number.isInteger(n) || n < 1 || n > MAX_STEPS) {
      return { ok: false, response: errorResponse(400, 'INVALID_MAX_STEPS', `maxSteps must be an integer between 1 and ${MAX_STEPS}`) }
    }
    maxSteps = n
  }

  let slippageBps = 100
  if (body.slippageBps !== undefined) {
    const n = Number(body.slippageBps)
    if (!Number.isInteger(n) || n < MIN_SLIPPAGE_BPS || n > MAX_SLIPPAGE_BPS) {
      return {
        ok: false,
        response: errorResponse(400, 'INVALID_SLIPPAGE_BPS', `slippageBps must be an integer between ${MIN_SLIPPAGE_BPS} and ${MAX_SLIPPAGE_BPS}`),
      }
    }
    slippageBps = n
  }

  let simulate = true
  if (body.simulate !== undefined) {
    if (typeof body.simulate !== 'boolean') {
      return { ok: false, response: errorResponse(400, 'INVALID_SIMULATE', 'simulate must be a boolean') }
    }
    simulate = body.simulate
  }

  let requireAtomic = true
  if (body.requireAtomic !== undefined) {
    if (typeof body.requireAtomic !== 'boolean') {
      return { ok: false, response: errorResponse(400, 'INVALID_REQUIRE_ATOMIC', 'requireAtomic must be a boolean') }
    }
    requireAtomic = body.requireAtomic
  }

  let allowedPrograms: Set<string> | null = null
  if (body.allowedPrograms !== undefined) {
    if (!Array.isArray(body.allowedPrograms)) {
      return { ok: false, response: errorResponse(400, 'INVALID_ALLOWED_PROGRAMS', 'allowedPrograms must be an array of base58 public keys') }
    }
    if (body.allowedPrograms.length > MAX_ALLOWED_PROGRAMS) {
      return { ok: false, response: errorResponse(400, 'ARRAY_LIMIT_EXCEEDED', `allowedPrograms may contain at most ${MAX_ALLOWED_PROGRAMS} entries`) }
    }
    allowedPrograms = new Set<string>()
    for (const entry of body.allowedPrograms) {
      if (typeof entry !== 'string' || !validPublicKey(entry.trim())) {
        return { ok: false, response: errorResponse(400, 'INVALID_PUBKEY', 'Every allowedPrograms entry must be a valid base58 Solana public key') }
      }
      const trimmed = entry.trim()
      if (isSelfComposeId(trimmed, composerProgramId)) {
        return { ok: false, response: errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed') }
      }
      allowedPrograms.add(trimmed)
    }
  }

  // Also check any base58-like token in intent for self-compose (already covered by includes, defense-in-depth).
  for (const token of rawIntent.match(PUBKEY_TOKEN_RE) ?? []) {
    if (isSelfComposeId(token, composerProgramId)) {
      return { ok: false, response: errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed') }
    }
  }

  const effectiveIntent = extraPubkeys.length > 0 ? `${rawIntent} ${extraPubkeys.join(' ')}` : rawIntent

  return {
    ok: true,
    value: {
      intent: rawIntent,
      effectiveIntent,
      payer,
      maxPlans,
      maxSteps,
      slippageBps,
      simulate,
      requireAtomic,
      allowedPrograms,
    },
  }
}

function isPlanAllowedByAllowlist(
  inspection: TxProgramInspection,
  allowedPrograms: Set<string> | null,
): boolean {
  if (!allowedPrograms || allowedPrograms.size === 0) return true
  for (const prog of inspection.verifiedPrograms) {
    if (prog.category === 'core' || prog.category === 'composer') continue
    if (!allowedPrograms.has(prog.programId)) return false
  }
  return true
}

export async function handleComposerIntent(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const svc = isPlainObject(ctx?.services) ? ctx.services : {}
    const pickComposerId =
      typeof ctx?.composerProgramId === 'string' && validPublicKey(ctx.composerProgramId)
        ? ctx.composerProgramId
        : typeof svc.composerProgramId === 'string' && validPublicKey(svc.composerProgramId)
          ? svc.composerProgramId
          : config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
    const composerProgramId = pickComposerId

    const validation = validateInput(body, composerProgramId)
    if (!validation.ok) return validation.response
    const input = validation.value

    const injectedHandler =
      (typeof ctx?.composerHandler === 'function' ? ctx.composerHandler : undefined) ??
      (typeof svc.composerHandler === 'function' ? (svc.composerHandler as ReturnType<typeof createComposerServiceHandler>) : undefined) ??
      (typeof svc.composer === 'function' ? (svc.composer as ReturnType<typeof createComposerServiceHandler>) : undefined)

    const resolvedRpcUrl =
      typeof ctx?.rpcUrl === 'string'
        ? ctx.rpcUrl
        : typeof svc.rpcUrl === 'string'
          ? svc.rpcUrl
          : config.solanaQuoteRpc
    const resolvedFetch =
      (typeof ctx?.fetch === 'function' ? ctx.fetch : undefined) ??
      (typeof svc.fetch === 'function' ? (svc.fetch as typeof fetch) : undefined) ??
      solanaRpcFetch
    const resolvedRouter =
      ctx?.router ?? (isPlainObject(svc.router) ? (svc.router as unknown as ComposerRouterBridge) : undefined)
    const resolvedHotTokens =
      ctx?.hotTokens ?? (typeof svc.hotTokens === 'function' ? (svc.hotTokens as (limit: number) => TokenSummary[]) : undefined)

    const composerHandler =
      injectedHandler ??
      createComposerServiceHandler({
        rpcUrl: resolvedRpcUrl,
        fetch: resolvedFetch,
        composerProgramId,
        router: resolvedRouter,
        hotTokens: resolvedHotTokens,
      })

    const rawResult = await invokeComposerRoute(composerHandler, '/api/composer/intent', {
      payer: input.payer,
      intent: input.effectiveIntent,
      maxPlans: input.maxPlans,
      slippageBps: input.slippageBps,
    })

    if (rawResult.status !== 200) {
      const status = rawResult.status >= 400 && rawResult.status < 500 ? rawResult.status : 502
      return errorResponse(
        status,
        status === 400 ? 'INVALID_INTENT_PLAN' : 'COMPOSER_UPSTREAM_ERROR',
        sanitizeErrorMessage(rawResult.data?.error, 'Failed to compile Solana intent'),
      )
    }

    const rawPlans: Record<string, any>[] = Array.isArray(rawResult.data?.plans)
      ? rawResult.data.plans.slice(0, input.maxPlans)
      : []

    const enrichedPlans: Record<string, unknown>[] = []

    for (const plan of rawPlans) {
      let currentPlan = { ...plan }
      let inspection: TxProgramInspection | null = null

      if (typeof currentPlan.transaction === 'string' && currentPlan.transaction.length > 0) {
        try {
          inspection = inspectV0Transaction(currentPlan.transaction, composerProgramId)
        } catch {
          inspection = null
        }
      }

      // If caller wants atomic lp-zap composition and this plan is a native non-composed plan
      // with bounded (1..maxSteps) native instructions, promote it via /api/composer/tx/batch compose mode.
      const nativeSteps = Array.isArray(currentPlan.instructions) ? currentPlan.instructions : []
      const canPromoteAtomic =
        input.requireAtomic &&
        inspection !== null &&
        !inspection.usesComposer &&
        nativeSteps.length > 0 &&
        nativeSteps.length <= input.maxSteps &&
        nativeSteps.every(
          (s: any) => isPlainObject(s) && s.programId === 'native' && typeof s.instruction === 'string',
        )

      if (canPromoteAtomic) {
        const promoted = await invokeComposerRoute(composerHandler, '/api/composer/tx/batch', {
          payer: input.payer,
          compose: {},
          instructions: nativeSteps,
          options: { simulate: input.simulate },
        })
        if (promoted.status === 200 && typeof promoted.data?.transaction === 'string') {
          try {
            const promotedInspection = inspectV0Transaction(promoted.data.transaction, composerProgramId)
            const simOk = !input.simulate || promoted.data?.simulation?.ok === true
            if (promotedInspection.usesComposer && !promotedInspection.selfComposeDetected && simOk) {
              currentPlan = {
                ...currentPlan,
                transaction: promoted.data.transaction,
                blockhash: promoted.data.blockhash ?? currentPlan.blockhash,
                lastValidBlockHeight: promoted.data.lastValidBlockHeight ?? currentPlan.lastValidBlockHeight,
                builtAt: promoted.data.builtAt ?? Date.now(),
                builtAtMs: promoted.data.builtAtMs ?? Date.now(),
                expiresAtMs: promoted.data.expiresAtMs ?? Date.now() + 60_000,
                bytes: promoted.data.bytes ?? currentPlan.bytes,
                simulation: promoted.data.simulation ?? currentPlan.simulation,
                verdict: promoted.data.simulation?.ok === false ? 'simulation-failed' : 'simulated',
                composerProgramId,
                composerFeeBps: Number(FEE_BPS),
                composerFeeRecipient: FEE_RECIPIENT.toBase58(),
              }
              inspection = promotedInspection
            }
          } catch {
            // Keep original plan if promotion decode fails.
          }
        }
      }

      if (inspection?.selfComposeDetected) {
        return errorResponse(400, 'SELF_COMPOSE_DISALLOWED', 'Self-composition of lp-zap program is disallowed')
      }
      if (inspection && inspection.composedSteps > input.maxSteps) {
        continue
      }
      if (inspection && !isPlanAllowedByAllowlist(inspection, input.allowedPrograms)) {
        continue
      }

      const builtAtMs =
        typeof currentPlan.builtAtMs === 'number' && Number.isFinite(currentPlan.builtAtMs) && currentPlan.builtAtMs > 0
          ? currentPlan.builtAtMs
          : Date.now()
      const expiresAtMs =
        typeof currentPlan.expiresAtMs === 'number' && currentPlan.expiresAtMs > builtAtMs
          ? currentPlan.expiresAtMs
          : builtAtMs + 60_000

      enrichedPlans.push({
        summary: String(currentPlan.summary ?? 'Compiled Solana intent plan'),
        why: typeof currentPlan.why === 'string' ? currentPlan.why : undefined,
        verdict: String(currentPlan.verdict ?? 'unbuildable'),
        confidence: typeof currentPlan.confidence === 'number' ? currentPlan.confidence : 0,
        atomic: inspection?.usesComposer ?? false,
        isV0: inspection?.isV0 ?? false,
        composedSteps: inspection?.composedSteps ?? 0,
        transaction: typeof currentPlan.transaction === 'string' ? currentPlan.transaction : null,
        blockhash: typeof currentPlan.blockhash === 'string' ? currentPlan.blockhash : inspection?.blockhash ?? null,
        lastValidBlockHeight:
          typeof currentPlan.lastValidBlockHeight === 'number' ? currentPlan.lastValidBlockHeight : null,
        builtAtMs,
        expiresAtMs,
        bytes: typeof currentPlan.bytes === 'number' ? currentPlan.bytes : null,
        signers: Array.isArray(currentPlan.signers) ? currentPlan.signers : [input.payer],
        composerProgramId: inspection?.usesComposer ? composerProgramId : currentPlan.composerProgramId ?? null,
        composerFeeBps: inspection?.usesComposer ? Number(FEE_BPS) : Number(currentPlan.composerFeeBps ?? 0),
        simulation: currentPlan.simulation ?? null,
        verifiedPrograms: inspection?.verifiedPrograms ?? [],
        allProgramsVerified: inspection?.allProgramsVerified ?? false,
        ...(currentPlan.detail ? { detail: sanitizeErrorMessage(currentPlan.detail, 'Plan unavailable') } : {}),
      })
    }

    // Prefer simulated atomic lp-zap plans first, then simulated plans, then remaining plans.
    enrichedPlans.sort((a, b) => {
      const score = (p: Record<string, unknown>) =>
        (p.verdict === 'simulated' ? 4 : 0) +
        (p.atomic === true ? 2 : 0) +
        (p.allProgramsVerified === true ? 1 : 0)
      return score(b) - score(a)
    })

    const primary = enrichedPlans[0] ?? null
    if (!primary) {
      return errorResponse(
        422,
        'NO_ELIGIBLE_PLAN',
        'No compiled plan satisfied the requested program allowlist and step constraints',
      )
    }

    const now = Date.now()
    const primaryBuiltAtMs = typeof primary.builtAtMs === 'number' && primary.builtAtMs > 0 ? primary.builtAtMs : now
    const primaryExpiresAtMs =
      typeof primary.expiresAtMs === 'number' && primary.expiresAtMs > primaryBuiltAtMs
        ? primary.expiresAtMs
        : primaryBuiltAtMs + 60_000

    return {
      status: 200,
      body: {
        ok: true,
        intent: input.intent,
        payer: input.payer,
        composerProgramId,
        composerFeeBps: Number(FEE_BPS),
        composerFeeRecipient: FEE_RECIPIENT.toBase58(),
        atomic: primary.atomic === true,
        verdict: primary.verdict,
        transaction: primary.transaction,
        blockhash: primary.blockhash,
        lastValidBlockHeight: primary.lastValidBlockHeight,
        builtAtMs: primaryBuiltAtMs,
        expiresAtMs: primaryExpiresAtMs,
        bytes: primary.bytes,
        signers: primary.signers,
        simulation: primary.simulation,
        verifiedPrograms: primary.verifiedPrograms,
        allProgramsVerified: primary.allProgramsVerified === true,
        programsConsidered: programIds.length,
        planCount: enrichedPlans.length,
        plans: enrichedPlans,
        ranking:
          typeof rawResult.data?.ranking === 'string'
            ? rawResult.data.ranking
            : 'Ranked optimistically by live mainnet simulateTransaction via Holosol RPC.',
      },
    }
  } catch (err) {
    return errorResponse(502, 'COMPOSER_INTENT_FAILED', sanitizeErrorMessage(err, 'Composer intent compilation failed'))
  }
}

export const endpoint: X402EndpointSpec = {
  id: 'composer-intent',
  path: '/api/x402/composer/intent',
  method: 'POST',
  priceUsdcMicro: 500,
  summary: 'Compile Solana intent into simulated atomic lp-zap v0 tx',
  description:
    'Compiles a natural-language Solana intent into an unsigned V0 atomic transaction composed via mainnet lp-zap (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp fee on fee-enabled hops), simulates it on live mainnet state via Holosol RPC, stamps fresh builtAtMs/expiresAtMs blockhash windows, and returns a verified depth-0 and inner-CPI program list across 37 indexed Solana DEXs and core programs.',
  tags: ['solana', 'composer', 'lp-zap', 'intent', 'atomic', 'v0', 'simulation', 'defi'],
  inputExample: {
    payer: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    intent: 'wrap 0.01 SOL into wSOL',
    maxPlans: 3,
    simulate: true,
    requireAtomic: true,
  },
  outputExample: {
    ok: true,
    intent: 'wrap 0.01 SOL into wSOL',
    payer: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
    composerFeeBps: 1,
    composerFeeRecipient: FEE_RECIPIENT.toBase58(),
    atomic: true,
    verdict: 'simulated',
    transaction: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
    blockhash: '11111111111111111111111111111111',
    lastValidBlockHeight: 330000000,
    builtAtMs: 1765600000000,
    expiresAtMs: 1765600060000,
    bytes: 412,
    signers: ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'],
    simulation: {
      ok: true,
      err: null,
      logs: [
        `Program ${LP_ZAP_DECLARED_PROGRAM_ID} invoke [1]`,
        `Program ${LP_ZAP_DECLARED_PROGRAM_ID} success`,
      ],
      unitsConsumed: 18500,
      fee: 5000,
    },
    verifiedPrograms: [
      {
        programId: 'ComputeBudget111111111111111111111111111111',
        name: 'Compute Budget',
        category: 'core',
        verified: true,
        depth: 0,
      },
      {
        programId: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
        name: 'Associated Token',
        category: 'core',
        verified: true,
        depth: 0,
      },
      {
        programId: LP_ZAP_DECLARED_PROGRAM_ID,
        name: 'FTL lp-zap v4 (Atomic Composer · 1 bp)',
        category: 'composer',
        verified: true,
        depth: 0,
      },
      {
        programId: '11111111111111111111111111111111',
        name: 'System Program',
        category: 'core',
        verified: true,
        depth: 1,
      },
      {
        programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        name: 'SPL Token',
        category: 'core',
        verified: true,
        depth: 1,
      },
    ],
    allProgramsVerified: true,
    programsConsidered: 37,
    planCount: 1,
    plans: [],
    ranking: 'Ranked optimistically by live mainnet simulateTransaction via Holosol RPC.',
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['payer', 'intent'],
    properties: {
      payer: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Base58 Solana wallet public key that will sign and pay fees for the unsigned V0 transaction.',
      },
      intent: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_INTENT_LENGTH,
        description: 'Natural-language Solana execution intent (e.g., wrap SOL, swap into a mint, transfer, unwrap wSOL, create ATA).',
      },
      maxPlans: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_PLANS,
        default: 3,
        description: 'Maximum number of ranked candidate plans to return (1..8).',
      },
      maxSteps: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_STEPS,
        default: MAX_STEPS,
        description: 'Maximum composed CPI steps permitted inside lp-zap (1..8).',
      },
      slippageBps: {
        type: 'integer',
        minimum: MIN_SLIPPAGE_BPS,
        maximum: MAX_SLIPPAGE_BPS,
        default: 100,
        description: 'Slippage tolerance in basis points for swap intents (1..5000).',
      },
      simulate: {
        type: 'boolean',
        default: true,
        description: 'Run live mainnet simulateTransaction on compiled candidate transactions.',
      },
      requireAtomic: {
        type: 'boolean',
        default: true,
        description: 'Compose native multi/single-step plans atomically through mainnet lp-zap whenever possible.',
      },
      targetMint: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional target SPL mint pubkey hint.',
      },
      recipient: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional recipient pubkey hint for transfer intents.',
      },
      allowedPrograms: {
        type: 'array',
        maxItems: MAX_ALLOWED_PROGRAMS,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional allowlist of up to 8 non-core Solana program IDs.',
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: [
      'ok',
      'intent',
      'payer',
      'composerProgramId',
      'composerFeeBps',
      'composerFeeRecipient',
      'atomic',
      'verdict',
      'transaction',
      'blockhash',
      'lastValidBlockHeight',
      'builtAtMs',
      'expiresAtMs',
      'signers',
      'simulation',
      'verifiedPrograms',
      'allProgramsVerified',
      'programsConsidered',
      'planCount',
      'plans',
    ],
    properties: {
      ok: { type: 'boolean' },
      intent: { type: 'string' },
      payer: { type: 'string' },
      composerProgramId: { type: 'string' },
      composerFeeBps: { type: 'integer' },
      composerFeeRecipient: { type: 'string' },
      atomic: { type: 'boolean' },
      verdict: { type: 'string', enum: ['simulated', 'simulation-failed', 'unbuildable'] },
      transaction: { type: ['string', 'null'] },
      blockhash: { type: ['string', 'null'] },
      lastValidBlockHeight: { type: ['integer', 'null'] },
      builtAtMs: { type: 'integer' },
      expiresAtMs: { type: 'integer' },
      bytes: { type: ['integer', 'null'] },
      signers: { type: 'array', items: { type: 'string' } },
      simulation: {
        type: ['object', 'null'],
        properties: {
          ok: { type: 'boolean' },
          err: {},
          logs: { type: 'array', items: { type: 'string' } },
          unitsConsumed: { type: ['integer', 'null'] },
          fee: { type: 'integer' },
        },
      },
      verifiedPrograms: {
        type: 'array',
        items: {
          type: 'object',
          required: ['programId', 'name', 'category', 'verified', 'depth'],
          properties: {
            programId: { type: 'string' },
            name: { type: 'string' },
            venue: { type: 'string' },
            category: { type: 'string', enum: ['composer', 'dex', 'core', 'unknown'] },
            verified: { type: 'boolean' },
            depth: { type: 'integer', enum: [0, 1] },
          },
        },
      },
      allProgramsVerified: { type: 'boolean' },
      programsConsidered: { type: 'integer' },
      planCount: { type: 'integer' },
      plans: { type: 'array', items: { type: 'object' } },
      ranking: { type: 'string' },
    },
  },
  handler: handleComposerIntent,
}

export const composerIntentEndpoint: X402EndpointSpec = endpoint
export default endpoint
