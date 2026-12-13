// Specialized x402 v2 endpoint: POST /api/x402/composer/learn ($0.0008 / 800 micro-USDC).
// Greedy and optimistic Solana program reverse-engineer powered by FTL's native
// Composer service: parallel Anchor/shipped IDL inflate, ProgramData ELF inspection,
// recent mainnet tx sampling, recurring discriminators, CPI callees, and callable
// atomic lp-zap recipes.

import { config, redact } from '../../config.ts'
import { FEE_BPS, FEE_RECIPIENT, LP_ZAP_DECLARED_PROGRAM_ID } from '../../solana/compose.ts'
import { createComposerServiceHandler } from '../../solana/composer-service.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { validPublicKey } from '../../solana/router.ts'

export interface X402ComposerBridge {
  learnProgram: (programId: string, limit?: number) => Promise<any>
  fetchIdl?: (programId: string) => Promise<any | null>
}

export interface X402HandlerContext {
  rpcUrl?: string
  solanaRpc?: string
  solanaQuoteRpc?: string
  fetch?: typeof fetch
  composerProgramId?: string
  composer?: X402ComposerBridge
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

const MAX_LIMIT = 20
const DEFAULT_LIMIT = 10
const MAX_ARRAY_ITEMS = 8
const DEFAULT_MAX_RECIPES = 4
const MAX_IDL_INSTRUCTIONS = 64
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

function hasForbiddenProtoKey(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return true
  }
  return false
}

function isDisallowedSelfCompose(addr: string, composerProgramId: string): boolean {
  return addr === LP_ZAP_DECLARED_PROGRAM_ID || addr === composerProgramId
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (!firstLine) return 'Program reverse-engineering request failed'
  const scrubbed = redact(firstLine)
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\b(?:api[_-]?key|token|secret|password|auth)\s*[=:]\s*\S+/gi, '[redacted]')
    .replace(/https?:\/\/[^\s'"`]+/gi, '[redacted-url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]')
    .replace(/\/(?:Users|home|var|etc|opt|srv|root|tmp)\/[^\s:)'"`]+/g, '[redacted-path]')
    .slice(0, 180)
    .trim()
  return scrubbed || 'Program reverse-engineering request failed'
}

function buildIdlSummary(idl: any): Record<string, unknown> | null {
  if (!isPlainObject(idl)) return null
  const rawIxs = Array.isArray(idl.instructions) ? idl.instructions : []
  const instructions = rawIxs.slice(0, MAX_IDL_INSTRUCTIONS).map((ix: any) => ({
    name: typeof ix?.name === 'string' ? ix.name : 'unknown',
    discriminator: Array.isArray(ix?.discriminator) ? ix.discriminator : undefined,
    accountCount: Array.isArray(ix?.accounts) ? ix.accounts.length : 0,
    argCount: Array.isArray(ix?.args) ? ix.args.length : 0,
    args: Array.isArray(ix?.args)
      ? ix.args.slice(0, 16).map((a: any) => ({
          name: typeof a?.name === 'string' ? a.name : 'arg',
          type: typeof a?.type === 'string' ? a.type : isPlainObject(a?.type) ? Object.keys(a.type)[0] ?? 'object' : 'unknown',
        }))
      : [],
  }))
  const meta = isPlainObject(idl.metadata) ? idl.metadata : null
  return {
    name: typeof meta?.name === 'string' ? meta.name : typeof idl.name === 'string' ? idl.name : null,
    version: typeof meta?.version === 'string' ? meta.version : typeof idl.version === 'string' ? idl.version : null,
    instructionCount: rawIxs.length,
    truncated: rawIxs.length > MAX_IDL_INSTRUCTIONS,
    instructions,
  }
}

let cachedDefaultComposer: { rpcUrl: string; composerProgramId: string; bridge: X402ComposerBridge } | null = null

function resolveComposerBridge(ctx: X402HandlerContext, composerProgramId: string): X402ComposerBridge | null {
  if (ctx?.composer && typeof ctx.composer.learnProgram === 'function') {
    return ctx.composer
  }
  const rpcUrl = (typeof ctx?.rpcUrl === 'string' && ctx.rpcUrl.trim())
    || (typeof ctx?.solanaQuoteRpc === 'string' && ctx.solanaQuoteRpc.trim())
    || (typeof ctx?.solanaRpc === 'string' && ctx.solanaRpc.trim())
    || config.solanaQuoteRpc
    || config.solanaRpc
  if (!rpcUrl) return null

  const customFetch = typeof ctx?.fetch === 'function' ? ctx.fetch : undefined
  if (!customFetch && cachedDefaultComposer
    && cachedDefaultComposer.rpcUrl === rpcUrl
    && cachedDefaultComposer.composerProgramId === composerProgramId) {
    return cachedDefaultComposer.bridge
  }

  const service = createComposerServiceHandler({
    rpcUrl,
    fetch: customFetch ?? solanaRpcFetch,
    composerProgramId,
  })
  const bridge: X402ComposerBridge = {
    learnProgram: service.learnProgram,
    fetchIdl: service.fetchIdl,
  }
  if (!customFetch) {
    cachedDefaultComposer = { rpcUrl, composerProgramId, bridge }
  }
  return bridge
}

function errorResponse(status: number, error: string, code: string): { status: number; body: Record<string, unknown> } {
  return { status, body: { ok: false, error, code } }
}

const INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['programId'],
  properties: {
    programId: {
      type: 'string',
      minLength: 32,
      maxLength: 44,
      description: 'Base58 Solana program ID to reverse-engineer. Self-composition of lp-zap (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ) is disallowed.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_LIMIT,
      default: DEFAULT_LIMIT,
      description: 'Recent confirmed mainnet signatures to sample (1..20).',
    },
    maxRecipes: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_ARRAY_ITEMS,
      default: DEFAULT_MAX_RECIPES,
      description: 'Maximum callable atomic lp-zap recipes to return (1..8).',
    },
    includeIdl: {
      type: 'boolean',
      default: false,
      description: 'Include a bounded summary of the shipped or inflated on-chain Anchor IDL when available.',
    },
    payer: {
      type: 'string',
      minLength: 32,
      maxLength: 44,
      description: 'Optional base58 payer public key used to prefill callable atomic batch and intent recipe templates.',
    },
    focusAccounts: {
      type: 'array',
      maxItems: MAX_ARRAY_ITEMS,
      items: { type: 'string', minLength: 32, maxLength: 44 },
      description: 'Optional list of up to 8 base58 Solana accounts to highlight across learned instructions.',
    },
  },
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: [
    'ok',
    'address',
    'recognizedAs',
    'program',
    'hasPublishedIdl',
    'idlInstructionCount',
    'instructions',
    'cpiCallees',
    'mintsObserved',
    'recipes',
    'composer',
    'evidence',
  ],
  properties: {
    ok: { type: 'boolean' },
    address: { type: 'string' },
    recognizedAs: { type: ['string', 'null'] },
    program: { type: 'object' },
    hasPublishedIdl: { type: 'boolean' },
    idlInstructionCount: { type: 'integer' },
    idlSummary: { type: ['object', 'null'] },
    instructions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          nameSource: { type: 'string' },
          discriminator: { type: 'array', items: { type: 'integer' } },
          discriminatorHex: { type: 'string' },
          accounts: { type: 'array', items: { type: 'object' } },
          argsHex: { type: 'array', items: { type: 'string' } },
          observedIn: { type: 'integer' },
          exampleSignatures: { type: 'array', items: { type: 'string' } },
          cpiCallees: { type: 'array', items: { type: 'object' } },
          mints: { type: 'array', items: { type: 'string' } },
          matchedFocusAccounts: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    cpiCallees: { type: 'array', items: { type: 'object' } },
    mintsObserved: { type: 'array', items: { type: 'string' } },
    recipes: { type: 'array', maxItems: MAX_ARRAY_ITEMS, items: { type: 'object' } },
    composer: {
      type: 'object',
      properties: {
        programId: { type: 'string' },
        feeBps: { type: 'integer' },
        feeRecipient: { type: 'string' },
        selfComposeDisallowed: { type: 'boolean' },
      },
    },
    evidence: {
      type: 'object',
      properties: {
        signaturesFound: { type: 'integer' },
        signaturesSampled: { type: 'integer' },
        instructionsLearned: { type: 'integer' },
        elapsedMs: { type: 'integer' },
        source: { type: 'string' },
      },
    },
    howToUse: { type: 'string' },
  },
}

const INPUT_EXAMPLE: Record<string, unknown> = {
  programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  limit: 8,
  maxRecipes: 4,
  includeIdl: true,
}

const OUTPUT_EXAMPLE: Record<string, unknown> = {
  ok: true,
  address: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  recognizedAs: 'orca',
  program: {
    exists: true,
    executable: true,
    owner: 'BPFLoaderUpgradeab1e11111111111111111111111',
    lamports: 1141440,
    recognizedAs: 'orca',
  },
  hasPublishedIdl: true,
  idlInstructionCount: 42,
  idlSummary: {
    name: 'whirlpool',
    version: '0.3.0',
    instructionCount: 42,
    truncated: false,
    instructions: [
      { name: 'swap', discriminator: [248, 198, 158, 145, 225, 117, 135, 200], accountCount: 11, argCount: 5, args: [] },
    ],
  },
  instructions: [
    {
      name: 'swap',
      nameSource: 'idl',
      discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
      discriminatorHex: 'f8c69e91e17587c8',
      accounts: [
        { name: 'acct_0', signer: false, writable: false, address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
      ],
      argsHex: ['40420f0000000000'],
      observedIn: 6,
      exampleSignatures: ['5xExampleSig11111111111111111111111111111111111111111111111111111111111111111111111111'],
      cpiCallees: [{ program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', name: 'SPL Token' }],
      mints: ['So11111111111111111111111111111111111111112'],
    },
  ],
  cpiCallees: [{ program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', name: 'SPL Token' }],
  mintsObserved: ['So11111111111111111111111111111111111111112'],
  recipes: [
    {
      title: 'Replay swap (6x live)',
      programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
      instruction: 'swap',
      argsHex: '40420f0000000000',
      accounts: { acct_0: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
      composeViaLpZap: LP_ZAP_DECLARED_PROGRAM_ID,
      composerFeeBps: Number(FEE_BPS),
      batchRequest: {
        endpoint: '/api/x402/composer/batch',
        compose: {},
        instructions: [
          {
            programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
            instruction: 'swap',
            argsHex: '40420f0000000000',
            accounts: { acct_0: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
          },
        ],
      },
    },
  ],
  composer: {
    programId: LP_ZAP_DECLARED_PROGRAM_ID,
    feeBps: Number(FEE_BPS),
    feeRecipient: FEE_RECIPIENT.toBase58(),
    selfComposeDisallowed: true,
  },
  evidence: {
    signaturesFound: 8,
    signaturesSampled: 8,
    instructionsLearned: 1,
    elapsedMs: 145,
    source: 'holosol-greedy-research',
  },
  howToUse: 'Feed any returned recipe batchRequest into POST /api/x402/composer/batch or intentRequest into POST /api/x402/composer/intent.',
}

async function handleComposerLearn(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    if (!isPlainObject(body) || hasForbiddenProtoKey(body)) {
      return errorResponse(400, 'Request body must be a JSON object', 'INVALID_BODY')
    }

    const composerProgramId = typeof ctx?.composerProgramId === 'string' && validPublicKey(ctx.composerProgramId)
      ? ctx.composerProgramId
      : config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID

    // Guard against adversarial step/instruction arrays sent to this endpoint
    for (const arrField of ['steps', 'instructions'] as const) {
      const val = body[arrField]
      if (val !== undefined) {
        if (!Array.isArray(val)) {
          return errorResponse(400, `${arrField} must be an array`, 'INVALID_ARRAY')
        }
        if (val.length > MAX_ARRAY_ITEMS) {
          return errorResponse(400, `Maximum ${MAX_ARRAY_ITEMS} ${arrField} allowed`, 'MAX_STEPS_EXCEEDED')
        }
        for (const item of val) {
          const itemPid = isPlainObject(item) && typeof item.programId === 'string' ? item.programId.trim() : ''
          if (itemPid && isDisallowedSelfCompose(itemPid, composerProgramId)) {
            return errorResponse(400, 'Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
          }
        }
      }
    }

    const rawProgramId = body.programId
    if (typeof rawProgramId !== 'string') {
      return errorResponse(400, 'programId must be a valid base58 Solana public key', 'INVALID_PROGRAM_ID')
    }
    const programId = rawProgramId.trim()
    if (!validPublicKey(programId)) {
      return errorResponse(400, 'programId must be a valid base58 Solana public key', 'INVALID_PROGRAM_ID')
    }
    if (isDisallowedSelfCompose(programId, composerProgramId)) {
      return errorResponse(400, 'Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
    }

    let limit = DEFAULT_LIMIT
    if (body.limit !== undefined) {
      if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > MAX_LIMIT) {
        return errorResponse(400, `limit must be an integer between 1 and ${MAX_LIMIT}`, 'INVALID_LIMIT')
      }
      limit = body.limit
    }

    let maxRecipes = DEFAULT_MAX_RECIPES
    if (body.maxRecipes !== undefined) {
      if (typeof body.maxRecipes !== 'number' || !Number.isInteger(body.maxRecipes) || body.maxRecipes < 1 || body.maxRecipes > MAX_ARRAY_ITEMS) {
        return errorResponse(400, `maxRecipes must be an integer between 1 and ${MAX_ARRAY_ITEMS}`, 'INVALID_MAX_RECIPES')
      }
      maxRecipes = body.maxRecipes
    }

    let includeIdl = false
    if (body.includeIdl !== undefined) {
      if (typeof body.includeIdl !== 'boolean') {
        return errorResponse(400, 'includeIdl must be a boolean', 'INVALID_INCLUDE_IDL')
      }
      includeIdl = body.includeIdl
    }

    let payer: string | undefined
    if (body.payer !== undefined) {
      if (typeof body.payer !== 'string') {
        return errorResponse(400, 'payer must be a valid base58 Solana public key', 'INVALID_PAYER')
      }
      const trimmedPayer = body.payer.trim()
      if (!validPublicKey(trimmedPayer)) {
        return errorResponse(400, 'payer must be a valid base58 Solana public key', 'INVALID_PAYER')
      }
      if (isDisallowedSelfCompose(trimmedPayer, composerProgramId)) {
        return errorResponse(400, 'Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
      }
      payer = trimmedPayer
    }

    let focusAccounts: string[] = []
    if (body.focusAccounts !== undefined) {
      if (!Array.isArray(body.focusAccounts)) {
        return errorResponse(400, 'focusAccounts must be an array of base58 public keys', 'INVALID_FOCUS_ACCOUNTS')
      }
      if (body.focusAccounts.length > MAX_ARRAY_ITEMS) {
        return errorResponse(400, `focusAccounts cannot exceed ${MAX_ARRAY_ITEMS} entries`, 'MAX_FOCUS_ACCOUNTS_EXCEEDED')
      }
      const deduped = new Set<string>()
      for (const entry of body.focusAccounts) {
        if (typeof entry !== 'string') {
          return errorResponse(400, 'Every focusAccounts item must be a valid base58 public key', 'INVALID_FOCUS_ACCOUNTS')
        }
        const trimmed = entry.trim()
        if (!validPublicKey(trimmed)) {
          return errorResponse(400, 'Every focusAccounts item must be a valid base58 public key', 'INVALID_FOCUS_ACCOUNTS')
        }
        if (isDisallowedSelfCompose(trimmed, composerProgramId)) {
          return errorResponse(400, 'Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
        }
        deduped.add(trimmed)
      }
      focusAccounts = [...deduped]
    }

    const composer = resolveComposerBridge(ctx, composerProgramId)
    if (!composer) {
      return errorResponse(503, 'Solana RPC is not configured for program learning', 'RPC_UNAVAILABLE')
    }

    const [learned, rawIdl] = await Promise.all([
      composer.learnProgram(programId, limit),
      includeIdl && typeof composer.fetchIdl === 'function'
        ? composer.fetchIdl(programId).catch(() => null)
        : Promise.resolve(null),
    ])

    const focusSet = new Set(focusAccounts)
    const rawInstructions = Array.isArray(learned?.instructions) ? learned.instructions : []
    const instructions = rawInstructions.map((ix: any) => {
      const discArr = Array.isArray(ix?.discriminator) ? ix.discriminator : []
      const discHex = Buffer.from(discArr).toString('hex')
      const accounts = Array.isArray(ix?.accounts) ? ix.accounts : []
      const matched = focusSet.size > 0
        ? accounts
            .map((a: any) => {
              if (typeof a?.address === 'string' && focusSet.has(a.address)) return a.address
              if (typeof a?.evidence === 'string') {
                for (const target of focusSet) {
                  if (a.evidence.includes(target)) return target
                }
              }
              return null
            })
            .filter((v: string | null): v is string => Boolean(v))
        : []
      return {
        ...ix,
        discriminator: discArr,
        discriminatorHex: discHex,
        accounts,
        ...(focusSet.size > 0 ? { matchedFocusAccounts: [...new Set(matched)] } : {}),
      }
    })

    const rawRecipes = Array.isArray(learned?.recipes) ? learned.recipes : []
    const safeRecipes = rawRecipes
      .filter((r: any) => {
        const targetPid = typeof r?.programId === 'string' ? r.programId : ''
        return !targetPid || !isDisallowedSelfCompose(targetPid, composerProgramId)
      })
      .slice(0, maxRecipes)
      .map((r: any) => {
        const base: Record<string, unknown> = {
          ...r,
          composeViaLpZap: composerProgramId,
          composerFeeBps: Number(FEE_BPS),
        }
        if (typeof r?.programId === 'string' && typeof r?.instruction === 'string') {
          base.batchRequest = {
            endpoint: '/api/x402/composer/batch',
            ...(payer ? { payer } : {}),
            compose: {},
            instructions: [
              {
                programId: r.programId,
                instruction: r.instruction,
                argsHex: typeof r.argsHex === 'string' ? r.argsHex : '',
                accounts: isPlainObject(r.accounts) ? r.accounts : {},
              },
            ],
          }
        } else if (typeof r?.intent === 'string') {
          base.intentRequest = {
            endpoint: '/api/x402/composer/intent',
            ...(payer ? { payer } : {}),
            intent: r.intent,
          }
        }
        return base
      })

    const responseBody: Record<string, unknown> = {
      ok: true,
      address: typeof learned?.address === 'string' ? learned.address : programId,
      recognizedAs: learned?.recognizedAs ?? null,
      program: isPlainObject(learned?.program) ? learned.program : { exists: null },
      hasPublishedIdl: Boolean(learned?.hasPublishedIdl),
      idlInstructionCount: Number.isFinite(Number(learned?.idlInstructionCount)) ? Number(learned.idlInstructionCount) : 0,
      ...(includeIdl ? { idlSummary: buildIdlSummary(rawIdl) } : {}),
      instructions,
      cpiCallees: Array.isArray(learned?.cpiCallees) ? learned.cpiCallees : [],
      mintsObserved: Array.isArray(learned?.mintsObserved) ? learned.mintsObserved : [],
      recipes: safeRecipes,
      composer: {
        programId: composerProgramId,
        feeBps: Number(FEE_BPS),
        feeRecipient: FEE_RECIPIENT.toBase58(),
        selfComposeDisallowed: true,
      },
      evidence: isPlainObject(learned?.evidence)
        ? learned.evidence
        : {
            signaturesFound: 0,
            signaturesSampled: 0,
            instructionsLearned: instructions.length,
            elapsedMs: 0,
            source: 'holosol-greedy-research',
          },
      howToUse: 'Feed any returned recipe batchRequest into POST /api/x402/composer/batch or intentRequest into POST /api/x402/composer/intent.',
    }

    return { status: 200, body: responseBody }
  } catch (err) {
    return errorResponse(502, sanitizeErrorMessage(err), 'LEARN_FAILED')
  }
}

export const composerLearnEndpoint: X402EndpointSpec = {
  id: 'composer-learn',
  path: '/api/x402/composer/learn',
  method: 'POST',
  priceUsdcMicro: 800,
  summary: 'Analyze Solana programs via IDL and live transactions',
  description:
    'Greedy and optimistic Solana program reverse-engineer. Runs parallel Anchor or shipped IDL inflate, ProgramData ELF metadata inspection, and recent mainnet transaction sampling to extract recurring instruction discriminators, constant PDAs, CPI callees, observed mints, and callable atomic lp-zap recipes.',
  tags: ['composer', 'solana', 'reverse-engineering', 'idl', 'lp-zap'],
  inputExample: INPUT_EXAMPLE,
  outputExample: OUTPUT_EXAMPLE,
  inputSchema: INPUT_SCHEMA,
  outputSchema: OUTPUT_SCHEMA,
  handler: handleComposerLearn,
}

export const endpoint = composerLearnEndpoint
export default composerLearnEndpoint
