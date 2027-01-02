// Specialized x402 v2 endpoint: POST /api/x402/token/safety ($0.0003 / 300 micro-USDC)
// Live Solana mint safety audit:
//   1. Mint & freeze authorities + supply/decimals (SPL Token & Token-2022)
//   2. Token-2022 transfer fee & dangerous extensions (permanentDelegate, transferHook,
//      defaultAccountState=frozen, nonTransferable, pausable, mintCloseAuthority,
//      confidential transfers, scaledUiAmount) via jsonParsed or raw TLV fallback
//   3. Top-holder concentration (getTokenLargestAccounts + owner resolution, separating
//      on-curve wallet holders from off-curve PDAs/pool vaults, HHI, optional exclusions)
//   4. 37-DEX LP depth (FTL indexed pools + recent LP flow + live venue TVL/volume stats)
//
// Strictly read-only, zero key custody, fail-closed validation, zero secret/URL leaks.

import { PublicKey } from '@solana/web3.js'
import { config, redact } from '../../config.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { fetchPoolStats, isPoolStatsVenue, type PoolStats, type PoolStatsVenue } from '../../solana/pool-stats.ts'
import { programIds as solanaDexProgramIds, venueOf as solanaDexVenueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'

export const LP_ZAP_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

const MAX_ARRAY_ITEMS = 8
const MAX_TOP_HOLDERS = 20
const DEFAULT_TOP_HOLDERS = 10
const DEFAULT_MAX_POOLS = 8
const MAX_RPC_RESPONSE_BYTES = 2_000_000
const RPC_TIMEOUT_MS = 10_000
const POOL_STATS_ENRICH_CAP = 5
const ZERO_PUBKEY = '11111111111111111111111111111111'

const INDEXED_DEX_VENUES = new Set<string>([...solanaDexVenueOf.values()])

export interface SqlStatementLike {
  all: (...args: any[]) => any[]
  get: (...args: any[]) => any
}

export interface SqlDatabaseLike {
  prepare: (sql: string) => SqlStatementLike
}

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
  fetch?: typeof fetch
  poolStatsFetch?: typeof fetch
  now?: () => number
  db?: SqlDatabaseLike | null
  lpZapProgramId?: string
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
    ctx?: X402HandlerContext,
  ) => Promise<{ status: number; body: Record<string, unknown> }>
}

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical'
export type FlagSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical'

export interface SafetyFlag {
  code: string
  severity: FlagSeverity
  points: number
  message: string
}

export interface TransferFeeInfo {
  basisPoints: number
  maxFee: string | null
  olderBasisPoints: number | null
  olderMaxFee: string | null
  configAuthority: string | null
  withdrawAuthority: string | null
  withheldAmount: string | null
  mutableConfig: boolean
}

export interface Token2022Audit {
  isToken2022: boolean
  extensions: string[]
  unknownExtensionIds: number[]
  transferFee: TransferFeeInfo | null
  permanentDelegate: string | null
  transferHook: { programId: string | null; authority: string | null } | null
  defaultAccountState: string | null
  nonTransferable: boolean
  mintCloseAuthority: string | null
  pausable: { authority: string | null; paused: boolean } | null
  confidentialTransfers: boolean
  scaledUiAmount: { authority: string | null; multiplier: number | null } | null
  metadataPointer: { authority: string | null; metadataAddress: string | null } | null
}

export interface MintAudit {
  address: string
  tokenProgram: 'spl-token' | 'token-2022'
  tokenProgramId: string
  decimals: number
  supplyAtomic: string
  supplyUi: string
  isInitialized: boolean
  mintAuthority: string | null
  freezeAuthority: string | null
  mintAuthorityRevoked: boolean
  freezeAuthorityRevoked: boolean
  symbol: string | null
  name: string | null
  launchVenue: string | null
  graduatedTs: number | null
}

export interface HolderEntry {
  tokenAccount: string
  owner: string | null
  amountAtomic: string
  amountUi: string | null
  pctOfSupply: number | null
  isOffCurvePda: boolean | null
  excluded: boolean
}

export interface HolderConcentrationAudit {
  available: boolean
  reason: string | null
  accountSampleSize: number
  top1Pct: number | null
  top5Pct: number | null
  top10Pct: number | null
  top20Pct: number | null
  nonPdaTop1Pct: number | null
  nonPdaTop10Pct: number | null
  offCurveVaultPct: number | null
  adjustedTop10Pct: number | null
  hhi: number | null
  indexedOwnerCount: number | null
  indexedTop20SharePct: number | null
  holders: HolderEntry[]
}

export interface PoolDepthEntry {
  venue: string
  address: string
  quoteMint: string | null
  feeBps: number | null
  funded: boolean
  liqEvents: number
  tvlUsd: number | null
  volume24hUsd: number | null
  fees24hUsd: number | null
  feeApr: number | null
  statsSource: string | null
}

export interface LpDepthAudit {
  available: boolean
  dexRegistryCount: number
  indexedPoolCount: number
  fundedPoolCount: number
  venuesPresent: string[]
  totalTvlUsd: number | null
  totalVolume24hUsd: number | null
  deepestPool: PoolDepthEntry | null
  recentFlow: {
    adds: number
    removes: number
    inits: number
    netQuoteUi: number | null
  }
  pools: PoolDepthEntry[]
}

class EndpointError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const isRecord = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const round2 = (n: number): number => Math.round(n * 100) / 100

function isForbiddenComposerId(addr: string, configuredId?: string): boolean {
  if (addr === LP_ZAP_PROGRAM_ID) return true
  if (configuredId && addr === configuredId) return true
  if (config.lpZapProgramId && addr === config.lpZapProgramId) return true
  return false
}

function formatAtomic(amount: bigint, decimals: number): string {
  if (decimals <= 0) return amount.toString()
  const raw = amount.toString().padStart(decimals + 1, '0')
  const whole = raw.slice(0, -decimals)
  const frac = raw.slice(-decimals).replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole
}

function pctOf(part: bigint, total: bigint): number | null {
  if (total <= 0n) return null
  // Scale to 4 decimal places in bigint before Number conversion to stay accurate for large supplies
  const scaled = (part * 100_0000n) / total
  return Math.round(Number(scaled) / 100) / 100
}

function isOffCurveAddress(pubkeyStr: string): boolean | null {
  try {
    const pk = new PublicKey(pubkeyStr)
    return !PublicKey.isOnCurve(pk.toBytes())
  } catch {
    return null
  }
}

function nullablePubkey(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (!trimmed || trimmed === ZERO_PUBKEY) return null
  return validPublicKey(trimmed) ? trimmed : null
}

function optionalPubkeyFromBytes(bytes: Buffer, offset: number): string | null {
  if (offset + 32 > bytes.length) return null
  const slice = bytes.subarray(offset, offset + 32)
  if (slice.every(b => b === 0)) return null
  try {
    return new PublicKey(slice).toBase58()
  } catch {
    return null
  }
}

function normalizeStatsVenue(venue: string): PoolStatsVenue | null {
  if (venue === 'raydium-amm') return 'raydium-amm-v4'
  return isPoolStatsVenue(venue) ? venue : null
}

// ---- Request Validation -----------------------------------------------------

interface ValidatedInput {
  mint: string
  includeHolders: boolean
  topHoldersLimit: number
  includePools: boolean
  maxPools: number
  excludeHolders: Set<string>
  explicitPools: { venue: string; address: string }[]
}

const ALLOWED_KEYS = new Set([
  'mint',
  'includeHolders',
  'topHoldersLimit',
  'includePools',
  'maxPools',
  'excludeHolders',
  'pools',
])

function validateRequest(body: unknown, configuredComposerId?: string): ValidatedInput {
  if (!isRecord(body)) {
    throw new EndpointError(400, 'INVALID_BODY', 'Request body must be a JSON object')
  }

  // Adversarial guard: explicitly bound and reject compose steps / self-compose payloads
  if ('steps' in body) {
    if (!Array.isArray(body.steps)) {
      throw new EndpointError(400, 'INVALID_STEPS', 'steps is not supported on /api/x402/token/safety')
    }
    if (body.steps.length > MAX_ARRAY_ITEMS) {
      throw new EndpointError(400, 'STEP_LIMIT_EXCEEDED', `steps exceeds maximum bound of ${MAX_ARRAY_ITEMS}`)
    }
    for (const step of body.steps) {
      if (isRecord(step)) {
        for (const field of ['programId', 'program', 'target', 'mint', 'address']) {
          const val = step[field]
          if (typeof val === 'string' && isForbiddenComposerId(val, configuredComposerId)) {
            throw new EndpointError(400, 'SELF_COMPOSE_FORBIDDEN', 'Self-composing lp-zap composer program is forbidden')
          }
        }
      }
    }
    throw new EndpointError(400, 'UNSUPPORTED_FIELD', 'steps is not supported on /api/x402/token/safety')
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new EndpointError(400, 'UNKNOWN_FIELD', `Unsupported request field: ${key.slice(0, 32)}`)
    }
  }

  if (typeof body.mint !== 'string' || !validPublicKey(body.mint)) {
    throw new EndpointError(400, 'INVALID_MINT', 'mint must be a valid base58 Solana public key')
  }
  if (isForbiddenComposerId(body.mint, configuredComposerId)) {
    throw new EndpointError(400, 'SELF_COMPOSE_FORBIDDEN', 'lp-zap composer program cannot be audited or self-composed as a token mint')
  }

  let includeHolders = true
  if (body.includeHolders !== undefined) {
    if (typeof body.includeHolders !== 'boolean') {
      throw new EndpointError(400, 'INVALID_PARAMETER', 'includeHolders must be a boolean')
    }
    includeHolders = body.includeHolders
  }

  let topHoldersLimit = DEFAULT_TOP_HOLDERS
  if (body.topHoldersLimit !== undefined) {
    if (!Number.isSafeInteger(body.topHoldersLimit) || body.topHoldersLimit < 1 || body.topHoldersLimit > MAX_TOP_HOLDERS) {
      throw new EndpointError(400, 'INVALID_PARAMETER', `topHoldersLimit must be an integer between 1 and ${MAX_TOP_HOLDERS}`)
    }
    topHoldersLimit = body.topHoldersLimit
  }

  let includePools = true
  if (body.includePools !== undefined) {
    if (typeof body.includePools !== 'boolean') {
      throw new EndpointError(400, 'INVALID_PARAMETER', 'includePools must be a boolean')
    }
    includePools = body.includePools
  }

  let maxPools = DEFAULT_MAX_POOLS
  if (body.maxPools !== undefined) {
    if (!Number.isSafeInteger(body.maxPools) || body.maxPools < 1 || body.maxPools > MAX_ARRAY_ITEMS) {
      throw new EndpointError(400, 'INVALID_PARAMETER', `maxPools must be an integer between 1 and ${MAX_ARRAY_ITEMS}`)
    }
    maxPools = body.maxPools
  }

  const excludeHolders = new Set<string>()
  if (body.excludeHolders !== undefined) {
    if (!Array.isArray(body.excludeHolders)) {
      throw new EndpointError(400, 'INVALID_PARAMETER', 'excludeHolders must be an array of Solana public keys')
    }
    if (body.excludeHolders.length > MAX_ARRAY_ITEMS) {
      throw new EndpointError(400, 'ARRAY_LIMIT_EXCEEDED', `excludeHolders may contain at most ${MAX_ARRAY_ITEMS} addresses`)
    }
    for (const item of body.excludeHolders) {
      if (typeof item !== 'string' || !validPublicKey(item)) {
        throw new EndpointError(400, 'INVALID_PUBKEY', 'Every excludeHolders entry must be a valid Solana public key')
      }
      if (isForbiddenComposerId(item, configuredComposerId)) {
        throw new EndpointError(400, 'SELF_COMPOSE_FORBIDDEN', 'lp-zap composer program is forbidden in excludeHolders')
      }
      excludeHolders.add(item)
    }
  }

  const explicitPools: { venue: string; address: string }[] = []
  if (body.pools !== undefined) {
    if (!Array.isArray(body.pools)) {
      throw new EndpointError(400, 'INVALID_PARAMETER', 'pools must be an array of { venue, address } objects')
    }
    if (body.pools.length > MAX_ARRAY_ITEMS) {
      throw new EndpointError(400, 'ARRAY_LIMIT_EXCEEDED', `pools may contain at most ${MAX_ARRAY_ITEMS} entries`)
    }
    for (const entry of body.pools) {
      if (!isRecord(entry) || typeof entry.venue !== 'string' || typeof entry.address !== 'string') {
        throw new EndpointError(400, 'INVALID_POOL', 'Each pool entry must specify string venue and address')
      }
      const venue = entry.venue.trim()
      if (!INDEXED_DEX_VENUES.has(venue) && !isPoolStatsVenue(venue)) {
        throw new EndpointError(400, 'INVALID_VENUE', `Unsupported DEX venue: ${venue.slice(0, 32)}`)
      }
      if (!validPublicKey(entry.address)) {
        throw new EndpointError(400, 'INVALID_PUBKEY', 'Every pool address must be a valid Solana public key')
      }
      if (isForbiddenComposerId(entry.address, configuredComposerId)) {
        throw new EndpointError(400, 'SELF_COMPOSE_FORBIDDEN', 'lp-zap composer program is forbidden in pools')
      }
      explicitPools.push({ venue, address: entry.address })
    }
  }

  return {
    mint: body.mint,
    includeHolders,
    topHoldersLimit,
    includePools,
    maxPools,
    excludeHolders,
    explicitPools,
  }
}

// ---- Safe JSON-RPC Client ---------------------------------------------------

async function jsonRpc(
  rpcUrl: string,
  fetcher: typeof fetch,
  method: string,
  params: unknown[],
): Promise<any> {
  let res: Response
  try {
    res = await fetcher(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'error',
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    })
  } catch {
    throw new EndpointError(503, 'RPC_UNAVAILABLE', 'Solana RPC is temporarily unavailable; retry shortly')
  }

  if (!res.ok) {
    if (res.status === 429) {
      throw new EndpointError(503, 'RPC_RATE_LIMITED', 'Solana RPC rate limit reached; retry shortly')
    }
    throw new EndpointError(503, 'RPC_UNAVAILABLE', 'Solana RPC is temporarily unavailable; retry shortly')
  }

  const reader = res.body?.getReader()
  if (!reader) {
    throw new EndpointError(502, 'RPC_BAD_RESPONSE', 'Solana RPC returned an empty response')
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
    throw new EndpointError(502, 'RPC_BAD_RESPONSE', 'Solana RPC response exceeded safety limits')
  }

  let parsed: any
  try {
    parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
  } catch {
    throw new EndpointError(502, 'RPC_BAD_RESPONSE', 'Solana RPC returned invalid JSON')
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== '2.0' || parsed.error || !('result' in parsed)) {
    throw new EndpointError(502, 'RPC_BAD_RESPONSE', 'Solana RPC returned an error response')
  }
  return parsed.result
}

// ---- Mint + Token-2022 Parsing ----------------------------------------------

const RAW_EXTENSION_NAMES: Record<number, string> = {
  1: 'transferFeeConfig',
  3: 'mintCloseAuthority',
  4: 'confidentialTransferMint',
  6: 'defaultAccountState',
  9: 'nonTransferable',
  10: 'interestBearingConfig',
  12: 'permanentDelegate',
  14: 'transferHook',
  16: 'confidentialTransferFeeConfig',
  18: 'metadataPointer',
  19: 'tokenMetadata',
  20: 'groupPointer',
  21: 'tokenGroup',
  22: 'groupMemberPointer',
  23: 'tokenGroupMember',
  24: 'confidentialMintBurn',
  25: 'scaledUiAmount',
  26: 'pausable',
}

function emptyToken2022Audit(isToken2022: boolean): Token2022Audit {
  return {
    isToken2022,
    extensions: [],
    unknownExtensionIds: [],
    transferFee: null,
    permanentDelegate: null,
    transferHook: null,
    defaultAccountState: null,
    nonTransferable: false,
    mintCloseAuthority: null,
    pausable: null,
    confidentialTransfers: false,
    scaledUiAmount: null,
    metadataPointer: null,
  }
}

function parseJsonParsedExtensions(rawExtensions: unknown): Token2022Audit {
  const audit = emptyToken2022Audit(true)
  if (!Array.isArray(rawExtensions)) return audit

  const seen = new Set<string>()
  for (const ext of rawExtensions) {
    if (!isRecord(ext) || typeof ext.extension !== 'string') continue
    const name = ext.extension
    if (!seen.has(name)) {
      seen.add(name)
      audit.extensions.push(name)
    }
    const state = isRecord(ext.state) ? ext.state : {}

    if (name === 'transferFeeConfig') {
      const newer = isRecord(state.newerTransferFee) ? state.newerTransferFee : {}
      const older = isRecord(state.olderTransferFee) ? state.olderTransferFee : {}
      const bpsRaw = Number(newer.transferFeeBasisPoints ?? older.transferFeeBasisPoints ?? 0)
      const olderBpsRaw = older.transferFeeBasisPoints !== undefined ? Number(older.transferFeeBasisPoints) : null
      const configAuthority = nullablePubkey(state.transferFeeConfigAuthority)
      const withdrawAuthority = nullablePubkey(state.withdrawWithheldAuthority)
      audit.transferFee = {
        basisPoints: Number.isFinite(bpsRaw) && bpsRaw >= 0 ? bpsRaw : 0,
        maxFee: newer.maximumFee !== undefined ? String(newer.maximumFee) : null,
        olderBasisPoints: olderBpsRaw !== null && Number.isFinite(olderBpsRaw) ? olderBpsRaw : null,
        olderMaxFee: older.maximumFee !== undefined ? String(older.maximumFee) : null,
        configAuthority,
        withdrawAuthority,
        withheldAmount: state.withheldAmount !== undefined ? String(state.withheldAmount) : null,
        mutableConfig: configAuthority !== null,
      }
    } else if (name === 'permanentDelegate') {
      audit.permanentDelegate = nullablePubkey(state.delegate)
    } else if (name === 'transferHook') {
      audit.transferHook = {
        programId: nullablePubkey(state.programId),
        authority: nullablePubkey(state.authority),
      }
    } else if (name === 'defaultAccountState') {
      audit.defaultAccountState = typeof state.accountState === 'string'
        ? state.accountState
        : typeof state.state === 'string'
          ? state.state
          : null
    } else if (name === 'nonTransferable') {
      audit.nonTransferable = true
    } else if (name === 'mintCloseAuthority') {
      audit.mintCloseAuthority = nullablePubkey(state.closeAuthority)
    } else if (name === 'pausable' || name === 'pausableConfig') {
      audit.pausable = {
        authority: nullablePubkey(state.authority),
        paused: Boolean(state.paused),
      }
    } else if (
      name === 'confidentialTransferMint' ||
      name === 'confidentialTransferFeeConfig' ||
      name === 'confidentialMintBurn'
    ) {
      audit.confidentialTransfers = true
    } else if (name === 'scaledUiAmount' || name === 'scaledUiAmountConfig') {
      const mult = Number(state.newMultiplier ?? state.multiplier)
      audit.scaledUiAmount = {
        authority: nullablePubkey(state.authority),
        multiplier: Number.isFinite(mult) ? mult : null,
      }
    } else if (name === 'metadataPointer') {
      audit.metadataPointer = {
        authority: nullablePubkey(state.authority),
        metadataAddress: nullablePubkey(state.metadataAddress),
      }
    }
  }
  return audit
}

function parseRawMintBytes(bytes: Buffer, owner: string): {
  decimals: number
  supply: bigint
  isInitialized: boolean
  mintAuthority: string | null
  freezeAuthority: string | null
  token2022: Token2022Audit
} {
  if (bytes.length < 82) {
    throw new EndpointError(400, 'NOT_A_MINT', 'Account data is shorter than a Solana token mint')
  }
  const mintAuthorityOption = bytes.readUInt32LE(0)
  const mintAuthority = mintAuthorityOption === 1 ? new PublicKey(bytes.subarray(4, 36)).toBase58() : null
  const supply = bytes.readBigUInt64LE(36)
  const decimals = bytes[44]
  const isInitialized = bytes[45] === 1
  const freezeAuthorityOption = bytes.readUInt32LE(46)
  const freezeAuthority = freezeAuthorityOption === 1 ? new PublicKey(bytes.subarray(50, 82)).toBase58() : null

  const isToken2022 = owner === TOKEN_2022_PROGRAM_ID
  const token2022 = emptyToken2022Audit(isToken2022)

  if (isToken2022 && bytes.length > 166 && bytes[165] === 1) {
    const seen = new Set<number>()
    for (let offset = 166; offset + 4 <= bytes.length;) {
      const extType = bytes.readUInt16LE(offset)
      if (extType === 0) break
      const extLen = bytes.readUInt16LE(offset + 2)
      const start = offset + 4
      const end = start + extLen
      if (end > bytes.length || seen.has(extType)) {
        token2022.unknownExtensionIds.push(extType)
        break
      }
      seen.add(extType)
      const slice = bytes.subarray(start, end)
      const name = RAW_EXTENSION_NAMES[extType]
      if (!name) {
        token2022.unknownExtensionIds.push(extType)
      } else {
        token2022.extensions.push(name)
        if (extType === 1 && slice.length >= 108) {
          const configAuthority = optionalPubkeyFromBytes(slice, 0)
          const withdrawAuthority = optionalPubkeyFromBytes(slice, 32)
          const withheldAmount = slice.readBigUInt64LE(64).toString()
          const olderMaxFee = slice.readBigUInt64LE(80).toString()
          const olderBps = slice.readUInt16LE(88)
          const newerMaxFee = slice.readBigUInt64LE(98).toString()
          const newerBps = slice.readUInt16LE(106)
          token2022.transferFee = {
            basisPoints: newerBps,
            maxFee: newerMaxFee,
            olderBasisPoints: olderBps,
            olderMaxFee,
            configAuthority,
            withdrawAuthority,
            withheldAmount,
            mutableConfig: configAuthority !== null,
          }
        } else if (extType === 3 && slice.length >= 32) {
          token2022.mintCloseAuthority = optionalPubkeyFromBytes(slice, 0)
        } else if (extType === 4 || extType === 16 || extType === 24) {
          token2022.confidentialTransfers = true
        } else if (extType === 6 && slice.length >= 1) {
          token2022.defaultAccountState = slice[0] === 2 ? 'frozen' : slice[0] === 1 ? 'initialized' : 'uninitialized'
        } else if (extType === 9) {
          token2022.nonTransferable = true
        } else if (extType === 12 && slice.length >= 32) {
          token2022.permanentDelegate = optionalPubkeyFromBytes(slice, 0)
        } else if (extType === 14 && slice.length >= 64) {
          token2022.transferHook = {
            authority: optionalPubkeyFromBytes(slice, 0),
            programId: optionalPubkeyFromBytes(slice, 32),
          }
        } else if (extType === 18 && slice.length >= 64) {
          token2022.metadataPointer = {
            authority: optionalPubkeyFromBytes(slice, 0),
            metadataAddress: optionalPubkeyFromBytes(slice, 32),
          }
        } else if (extType === 26 && slice.length >= 33) {
          token2022.pausable = {
            authority: optionalPubkeyFromBytes(slice, 0),
            paused: slice[32] === 1,
          }
        }
      }
      offset = end
    }
  }

  return { decimals, supply, isInitialized, mintAuthority, freezeAuthority, token2022 }
}

function parseMintAccount(mint: string, accountValue: any): {
  mintAudit: Omit<MintAudit, 'symbol' | 'name' | 'launchVenue' | 'graduatedTs'>
  supplyBigInt: bigint
  token2022: Token2022Audit
} {
  if (!isRecord(accountValue)) {
    throw new EndpointError(404, 'MINT_NOT_FOUND', 'Solana mint account does not exist on chain')
  }
  const owner = typeof accountValue.owner === 'string' ? accountValue.owner : ''
  if (owner !== TOKEN_PROGRAM_ID && owner !== TOKEN_2022_PROGRAM_ID) {
    throw new EndpointError(400, 'NOT_A_MINT', 'Address is not owned by SPL Token or Token-2022 program')
  }
  const tokenProgram: 'spl-token' | 'token-2022' = owner === TOKEN_2022_PROGRAM_ID ? 'token-2022' : 'spl-token'

  let decimals: number
  let supply: bigint
  let isInitialized: boolean
  let mintAuthority: string | null
  let freezeAuthority: string | null
  let token2022: Token2022Audit

  const parsed = isRecord(accountValue.data) && isRecord(accountValue.data.parsed) ? accountValue.data.parsed : null
  if (parsed) {
    if (parsed.type !== 'mint' || !isRecord(parsed.info)) {
      throw new EndpointError(400, 'NOT_A_MINT', 'Account is a token account, not a token mint')
    }
    const info = parsed.info
    decimals = Number(info.decimals)
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      throw new EndpointError(502, 'INVALID_MINT_DATA', 'Mint account returned invalid decimals')
    }
    try {
      supply = BigInt(String(info.supply ?? '0'))
    } catch {
      throw new EndpointError(502, 'INVALID_MINT_DATA', 'Mint account returned invalid supply')
    }
    isInitialized = Boolean(info.isInitialized)
    mintAuthority = nullablePubkey(info.mintAuthority)
    freezeAuthority = nullablePubkey(info.freezeAuthority)
    token2022 = tokenProgram === 'token-2022'
      ? parseJsonParsedExtensions(info.extensions)
      : emptyToken2022Audit(false)
  } else if (Array.isArray(accountValue.data) && typeof accountValue.data[0] === 'string') {
    const raw = Buffer.from(accountValue.data[0], 'base64')
    const decoded = parseRawMintBytes(raw, owner)
    decimals = decoded.decimals
    supply = decoded.supply
    isInitialized = decoded.isInitialized
    mintAuthority = decoded.mintAuthority
    freezeAuthority = decoded.freezeAuthority
    token2022 = decoded.token2022
  } else {
    throw new EndpointError(502, 'INVALID_MINT_DATA', 'Mint account data encoding was unrecognized')
  }

  return {
    mintAudit: {
      address: mint,
      tokenProgram,
      tokenProgramId: owner,
      decimals,
      supplyAtomic: supply.toString(),
      supplyUi: formatAtomic(supply, decimals),
      isInitialized,
      mintAuthority,
      freezeAuthority,
      mintAuthorityRevoked: mintAuthority === null,
      freezeAuthorityRevoked: freezeAuthority === null,
    },
    supplyBigInt: supply,
    token2022,
  }
}

// ---- Lazy DB access (no eager disk side-effects in unit tests) --------------

let cachedDefaultDb: SqlDatabaseLike | null | undefined

async function resolveDb(ctx?: X402HandlerContext): Promise<SqlDatabaseLike | null> {
  if (ctx && 'db' in ctx) return ctx.db ?? null
  if (ctx?.services && 'db' in ctx.services) return (ctx.services.db as SqlDatabaseLike | null | undefined) ?? null
  if (cachedDefaultDb !== undefined) return cachedDefaultDb
  try {
    const mod = await import('../../db.ts')
    cachedDefaultDb = mod.db as unknown as SqlDatabaseLike
  } catch {
    cachedDefaultDb = null
  }
  return cachedDefaultDb
}

function readDbTokenContext(db: SqlDatabaseLike | null, mint: string): {
  symbol: string | null
  name: string | null
  launchVenue: string | null
  graduatedTs: number | null
  indexedOwnerCount: number | null
  indexedTop20SharePct: number | null
} {
  if (!db) {
    return {
      symbol: null,
      name: null,
      launchVenue: null,
      graduatedTs: null,
      indexedOwnerCount: null,
      indexedTop20SharePct: null,
    }
  }
  let symbol: string | null = null
  let name: string | null = null
  let launchVenue: string | null = null
  let graduatedTs: number | null = null
  let indexedOwnerCount: number | null = null
  let indexedTop20SharePct: number | null = null

  try {
    const tok = db.prepare(
      'SELECT symbol, name, launch_venue, graduated_ts FROM tokens WHERE chain = ? AND address = ?',
    ).get('solana', mint)
    if (isRecord(tok)) {
      symbol = typeof tok.symbol === 'string' && tok.symbol ? tok.symbol : null
      name = typeof tok.name === 'string' && tok.name ? tok.name : null
      launchVenue = typeof tok.launch_venue === 'string' && tok.launch_venue ? tok.launch_venue : null
      graduatedTs = typeof tok.graduated_ts === 'number' ? tok.graduated_ts : null
    }
  } catch {}

  try {
    const holderState = db.prepare(
      'SELECT state, baseline_top20_share FROM research_holder_state WHERE mint = ?',
    ).get(mint)
    if (isRecord(holderState) && holderState.state === 'live') {
      const countRow = db.prepare(
        'SELECT COUNT(*) AS n FROM research_holder_owners WHERE mint = ? AND amount != ?',
      ).get(mint, '0')
      if (isRecord(countRow) && typeof countRow.n === 'number') {
        indexedOwnerCount = countRow.n
      }
      if (typeof holderState.baseline_top20_share === 'number') {
        indexedTop20SharePct = round2(holderState.baseline_top20_share)
      }
    }
  } catch {}

  return { symbol, name, launchVenue, graduatedTs, indexedOwnerCount, indexedTop20SharePct }
}

// ---- Top-Holder Concentration -----------------------------------------------

async function auditHolders(
  rpcUrl: string,
  fetcher: typeof fetch,
  mint: string,
  supply: bigint,
  decimals: number,
  topHoldersLimit: number,
  excludeHolders: Set<string>,
  indexedOwnerCount: number | null,
  indexedTop20SharePct: number | null,
): Promise<HolderConcentrationAudit> {
  const empty = (reason: string): HolderConcentrationAudit => ({
    available: false,
    reason,
    accountSampleSize: 0,
    top1Pct: null,
    top5Pct: null,
    top10Pct: null,
    top20Pct: null,
    nonPdaTop1Pct: null,
    nonPdaTop10Pct: null,
    offCurveVaultPct: null,
    adjustedTop10Pct: null,
    hhi: null,
    indexedOwnerCount,
    indexedTop20SharePct,
    holders: [],
  })

  let largestResult: any
  try {
    largestResult = await jsonRpc(rpcUrl, fetcher, 'getTokenLargestAccounts', [mint, { commitment: 'confirmed' }])
  } catch {
    return empty('Top-holder RPC lookup is temporarily unavailable')
  }

  const rawRows: any[] = Array.isArray(largestResult?.value) ? largestResult.value.slice(0, MAX_TOP_HOLDERS) : []
  if (!rawRows.length) {
    return {
      available: true,
      reason: null,
      accountSampleSize: 0,
      top1Pct: 0,
      top5Pct: 0,
      top10Pct: 0,
      top20Pct: 0,
      nonPdaTop1Pct: 0,
      nonPdaTop10Pct: 0,
      offCurveVaultPct: 0,
      adjustedTop10Pct: 0,
      hhi: 0,
      indexedOwnerCount,
      indexedTop20SharePct,
      holders: [],
    }
  }

  const addresses = rawRows
    .map(r => (isRecord(r) && typeof r.address === 'string' && validPublicKey(r.address) ? r.address : null))
    .filter((a): a is string => !!a)

  const ownerByTokenAccount = new Map<string, string | null>()
  if (addresses.length > 0) {
    try {
      const multi = await jsonRpc(rpcUrl, fetcher, 'getMultipleAccounts', [
        addresses,
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ])
      const vals: any[] = Array.isArray(multi?.value) ? multi.value : []
      for (let i = 0; i < addresses.length; i++) {
        const acct = vals[i]
        const owner = isRecord(acct?.data?.parsed?.info) && typeof acct.data.parsed.info.owner === 'string'
          ? acct.data.parsed.info.owner
          : null
        ownerByTokenAccount.set(addresses[i], owner && validPublicKey(owner) ? owner : null)
      }
    } catch {
      // Degrade gracefully: keep amounts & percentages even if owner resolution fails
    }
  }

  const parsed: (HolderEntry & { amountBig: bigint })[] = []
  for (const row of rawRows) {
    if (!isRecord(row) || typeof row.address !== 'string' || !validPublicKey(row.address)) continue
    let amountBig = 0n
    try {
      amountBig = BigInt(String(row.amount ?? '0'))
    } catch {
      continue
    }
    const owner = ownerByTokenAccount.get(row.address) ?? null
    const isOffCurvePda = owner ? isOffCurveAddress(owner) : null
    const excluded = excludeHolders.has(row.address) || (owner !== null && excludeHolders.has(owner))
    const pct = pctOf(amountBig, supply)
    parsed.push({
      tokenAccount: row.address,
      owner,
      amountAtomic: amountBig.toString(),
      amountUi: formatAtomic(amountBig, decimals),
      pctOfSupply: pct,
      isOffCurvePda,
      excluded,
      amountBig,
    })
  }

  const sumBig = (rows: { amountBig: bigint }[]) => rows.reduce((acc, r) => acc + r.amountBig, 0n)
  const top1Pct = parsed.length ? pctOf(parsed[0].amountBig, supply) : 0
  const top5Pct = pctOf(sumBig(parsed.slice(0, 5)), supply)
  const top10Pct = pctOf(sumBig(parsed.slice(0, 10)), supply)
  const top20Pct = pctOf(sumBig(parsed.slice(0, 20)), supply)

  const hasOwnerInfo = parsed.some(p => p.isOffCurvePda !== null)
  const onCurveRows = hasOwnerInfo ? parsed.filter(p => p.isOffCurvePda === false) : parsed
  const offCurveRows = hasOwnerInfo ? parsed.filter(p => p.isOffCurvePda === true) : []

  const nonPdaTop1Pct = onCurveRows.length ? pctOf(onCurveRows[0].amountBig, supply) : (hasOwnerInfo ? 0 : top1Pct)
  const nonPdaTop10Pct = pctOf(sumBig(onCurveRows.slice(0, 10)), supply)
  const offCurveVaultPct = hasOwnerInfo ? pctOf(sumBig(offCurveRows), supply) : null

  const adjustedRows = onCurveRows.filter(p => !p.excluded)
  const adjustedTop10Pct = pctOf(sumBig(adjustedRows.slice(0, 10)), supply)

  let hhi: number | null = null
  if (supply > 0n) {
    let acc = 0
    for (const p of onCurveRows) {
      if (p.pctOfSupply !== null) acc += p.pctOfSupply * p.pctOfSupply
    }
    hhi = round2(Math.min(10_000, acc))
  }

  return {
    available: true,
    reason: null,
    accountSampleSize: parsed.length,
    top1Pct,
    top5Pct,
    top10Pct,
    top20Pct,
    nonPdaTop1Pct,
    nonPdaTop10Pct,
    offCurveVaultPct,
    adjustedTop10Pct,
    hhi,
    indexedOwnerCount,
    indexedTop20SharePct,
    holders: parsed.slice(0, topHoldersLimit).map(({ amountBig: _ignored, ...entry }) => entry),
  }
}

// ---- 37-DEX LP Depth Audit --------------------------------------------------

async function auditLpDepth(
  db: SqlDatabaseLike | null,
  mint: string,
  maxPools: number,
  explicitPools: { venue: string; address: string }[],
  poolStatsFetcher: typeof fetch,
  now: () => number,
): Promise<LpDepthAudit> {
  const poolMap = new Map<string, {
    venue: string
    address: string
    quoteMint: string | null
    feeBps: number | null
    funded: boolean
    liqEvents: number
  }>()

  let adds = 0
  let removes = 0
  let inits = 0
  let netQuoteUi: number | null = null

  if (db) {
    try {
      const rows = db.prepare(
        `SELECT address, venue, token, quote, mint_a, mint_b, fee_bps, liq_events, funded
         FROM pools
         WHERE chain = ? AND (token = ? OR mint_a = ? OR mint_b = ?)
         ORDER BY funded DESC, liq_events DESC, created_ts DESC
         LIMIT ?`,
      ).all('solana', mint, mint, mint, maxPools)

      for (const r of rows) {
        if (!isRecord(r) || typeof r.address !== 'string' || typeof r.venue !== 'string') continue
        const quoteMint = typeof r.quote === 'string' && r.quote && r.quote !== mint
          ? r.quote
          : (typeof r.mint_a === 'string' && r.mint_a !== mint ? r.mint_a
            : typeof r.mint_b === 'string' && r.mint_b !== mint ? r.mint_b : null)
        poolMap.set(r.address, {
          venue: r.venue,
          address: r.address,
          quoteMint,
          feeBps: typeof r.fee_bps === 'number' ? r.fee_bps : null,
          funded: Boolean(r.funded),
          liqEvents: typeof r.liq_events === 'number' ? r.liq_events : 0,
        })
      }
    } catch {}

    try {
      const evRows = db.prepare(
        `SELECT kind, quote_ui FROM events WHERE chain = ? AND token = ? ORDER BY ts DESC LIMIT 50`,
      ).all('solana', mint)
      let net = 0
      let sawQuote = false
      for (const ev of evRows) {
        if (!isRecord(ev)) continue
        const q = typeof ev.quote_ui === 'number' && Number.isFinite(ev.quote_ui) ? ev.quote_ui : null
        if (ev.kind === 'pool_init') {
          inits++
          if (q !== null) { net += q; sawQuote = true }
        } else if (ev.kind === 'liq_add') {
          adds++
          if (q !== null) { net += q; sawQuote = true }
        } else if (ev.kind === 'liq_remove') {
          removes++
          if (q !== null) { net -= q; sawQuote = true }
        }
      }
      if (sawQuote) netQuoteUi = round2(net)
    } catch {}
  }

  for (const ep of explicitPools) {
    if (!poolMap.has(ep.address)) {
      poolMap.set(ep.address, {
        venue: ep.venue,
        address: ep.address,
        quoteMint: null,
        feeBps: null,
        funded: true,
        liqEvents: 0,
      })
    }
  }

  const candidateList = [...poolMap.values()].slice(0, maxPools)
  const statsByPool = new Map<string, PoolStats>()

  const enrichTargets = candidateList
    .map(p => ({ pool: p, statsVenue: normalizeStatsVenue(p.venue) }))
    .filter((item): item is { pool: typeof candidateList[number]; statsVenue: PoolStatsVenue } => item.statsVenue !== null)
    .slice(0, POOL_STATS_ENRICH_CAP)

  if (enrichTargets.length > 0) {
    const settled = await Promise.allSettled(
      enrichTargets.map(t =>
        fetchPoolStats(t.statsVenue, t.pool.address, poolStatsFetcher, { now, timeoutMs: 4_000 }),
      ),
    )
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]
      if (outcome.status === 'fulfilled') {
        statsByPool.set(enrichTargets[i].pool.address, outcome.value)
      }
    }
  }

  const pools: PoolDepthEntry[] = candidateList.map(p => {
    const st = statsByPool.get(p.address)
    return {
      venue: p.venue,
      address: p.address,
      quoteMint: p.quoteMint,
      feeBps: st?.feeRateBps ?? p.feeBps,
      funded: p.funded || (st?.tvlUsd !== null && st?.tvlUsd !== undefined && st.tvlUsd > 0),
      liqEvents: p.liqEvents,
      tvlUsd: st?.tvlUsd ?? null,
      volume24hUsd: st?.volume24hUsd ?? null,
      fees24hUsd: st?.fees24hUsd ?? null,
      feeApr: st?.feeApr !== null && st?.feeApr !== undefined ? round2(st.feeApr) : null,
      statsSource: st?.source ?? null,
    }
  })

  pools.sort((a, b) => (b.tvlUsd ?? -1) - (a.tvlUsd ?? -1) || Number(b.funded) - Number(a.funded) || b.liqEvents - a.liqEvents)

  const tvlValues = pools.map(p => p.tvlUsd).filter((v): v is number => v !== null && Number.isFinite(v))
  const volValues = pools.map(p => p.volume24hUsd).filter((v): v is number => v !== null && Number.isFinite(v))
  const totalTvlUsd = tvlValues.length ? round2(tvlValues.reduce((a, b) => a + b, 0)) : null
  const totalVolume24hUsd = volValues.length ? round2(volValues.reduce((a, b) => a + b, 0)) : null
  const venuesPresent = [...new Set(pools.map(p => p.venue))]

  return {
    available: true,
    dexRegistryCount: solanaDexProgramIds.length,
    indexedPoolCount: pools.length,
    fundedPoolCount: pools.filter(p => p.funded).length,
    venuesPresent,
    totalTvlUsd,
    totalVolume24hUsd,
    deepestPool: pools[0] ?? null,
    recentFlow: { adds, removes, inits, netQuoteUi },
    pools,
  }
}

// ---- Deterministic Risk Scoring ---------------------------------------------

function scoreAudit(
  mint: MintAudit,
  supply: bigint,
  token2022: Token2022Audit,
  holders: HolderConcentrationAudit,
  lpDepth: LpDepthAudit,
): { safetyScore: number; riskLevel: RiskLevel; flags: SafetyFlag[] } {
  const flags: SafetyFlag[] = []
  const push = (code: string, severity: FlagSeverity, points: number, message: string) => {
    flags.push({ code, severity, points, message })
  }

  // 1. Mint & Freeze Authorities
  if (!mint.mintAuthorityRevoked) {
    push('MINT_AUTHORITY_ACTIVE', 'high', 25, 'Mint authority is active; supply can be inflated at any time')
  }
  if (!mint.freezeAuthorityRevoked) {
    push('FREEZE_AUTHORITY_ACTIVE', 'high', 25, 'Freeze authority is active; holder token accounts can be frozen')
  }
  if (supply === 0n) {
    push('ZERO_SUPPLY', 'medium', 15, 'Mint has zero circulating supply')
  }

  // 2. Token-2022 Extensions
  if (token2022.isToken2022) {
    if (token2022.permanentDelegate) {
      push('PERMANENT_DELEGATE_ENABLED', 'critical', 45, 'Token-2022 permanent delegate can transfer or burn tokens from any holder')
    }
    if (token2022.defaultAccountState === 'frozen') {
      push('DEFAULT_ACCOUNT_STATE_FROZEN', 'critical', 45, 'Token-2022 defaultAccountState is frozen; new accounts cannot transfer')
    }
    if (token2022.nonTransferable) {
      push('NON_TRANSFERABLE', 'critical', 40, 'Token-2022 mint is soulbound (nonTransferable)')
    }
    if (token2022.transferHook?.programId) {
      push('TRANSFER_HOOK_ENABLED', 'high', 25, 'Token-2022 transferHook executes arbitrary program logic on every transfer')
    }
    if (token2022.pausable) {
      if (token2022.pausable.paused) {
        push('MINT_PAUSED', 'critical', 40, 'Token-2022 pausable mint is currently paused')
      } else if (token2022.pausable.authority) {
        push('PAUSABLE_ENABLED', 'high', 20, 'Token-2022 mint has an active pause authority')
      }
    }
    if (token2022.transferFee) {
      const bps = token2022.transferFee.basisPoints
      if (bps >= 1000) {
        push('EXTREME_TRANSFER_FEE', 'critical', 35, `Token-2022 transfer fee is ${bps} bps (${(bps / 100).toFixed(2)}%)`)
      } else if (bps >= 300) {
        push('HIGH_TRANSFER_FEE', 'high', 20, `Token-2022 transfer fee is ${bps} bps (${(bps / 100).toFixed(2)}%)`)
      } else if (bps > 0) {
        push('TRANSFER_FEE_ACTIVE', 'medium', 10, `Token-2022 transfer fee is ${bps} bps (${(bps / 100).toFixed(2)}%)`)
      }
      if (token2022.transferFee.mutableConfig) {
        push('MUTABLE_TRANSFER_FEE_CONFIG', 'high', 20, 'Token-2022 transferFeeConfigAuthority is active and can raise fees')
      }
    }
    if (token2022.mintCloseAuthority) {
      push('MINT_CLOSE_AUTHORITY_ACTIVE', 'medium', 10, 'Token-2022 mintCloseAuthority is active')
    }
    if (token2022.confidentialTransfers) {
      push('CONFIDENTIAL_TRANSFERS_ENABLED', 'medium', 15, 'Token-2022 confidential transfers hide holder balances')
    }
    if (token2022.scaledUiAmount?.authority) {
      push('SCALED_UI_AMOUNT_MUTABLE', 'medium', 10, 'Token-2022 scaledUiAmount authority can alter displayed balances')
    }
    if (token2022.unknownExtensionIds.length > 0) {
      push('UNKNOWN_TOKEN2022_EXTENSION', 'high', 20, 'Mint includes unrecognized Token-2022 TLV extension(s)')
    }
  }

  // 3. Top-Holder Concentration
  if (!holders.available) {
    push('HOLDER_DATA_UNAVAILABLE', 'low', 5, holders.reason ?? 'Top-holder distribution could not be verified')
  } else {
    const effTop1 = holders.nonPdaTop1Pct ?? holders.top1Pct
    const effTop10 = holders.adjustedTop10Pct ?? holders.nonPdaTop10Pct ?? holders.top10Pct
    if (effTop1 !== null) {
      if (effTop1 >= 50) {
        push('EXTREME_TOP1_CONCENTRATION', 'critical', 30, `Largest non-PDA holder controls ${effTop1}% of supply`)
      } else if (effTop1 >= 25) {
        push('HIGH_TOP1_CONCENTRATION', 'high', 18, `Largest non-PDA holder controls ${effTop1}% of supply`)
      } else if (effTop1 >= 15) {
        push('MODERATE_TOP1_CONCENTRATION', 'medium', 8, `Largest non-PDA holder controls ${effTop1}% of supply`)
      }
    }
    if (effTop10 !== null) {
      if (effTop10 >= 70) {
        push('HIGH_TOP10_CONCENTRATION', 'high', 20, `Top 10 non-PDA holders control ${effTop10}% of supply`)
      } else if (effTop10 >= 50) {
        push('MODERATE_TOP10_CONCENTRATION', 'medium', 10, `Top 10 non-PDA holders control ${effTop10}% of supply`)
      }
    }
  }

  // 4. 37-DEX LP Depth & Flow
  if (lpDepth.available) {
    if (lpDepth.indexedPoolCount === 0) {
      const hasVaults = (holders.offCurveVaultPct ?? 0) >= 1
      if (!holders.available) {
        push('LP_POOLS_UNVERIFIED', 'info', 0, 'No pools in FTL recent-pool index and holder data is missing; liquidity is unverified, not absent')
      } else if (!hasVaults) {
        push('NO_INDEXED_LP_POOLS', 'medium', 10, 'No indexed LP pools across 37 DEXs and no significant off-curve LP vaults detected')
      } else {
        push('NO_RECENT_FTL_POOLS', 'info', 0, 'No pools in FTL young-liquidity window, though off-curve vaults hold supply')
      }
    } else if (lpDepth.totalTvlUsd !== null) {
      if (lpDepth.totalTvlUsd < 1_000) {
        push('SHALLOW_LP_DEPTH', 'high', 20, `LP depth across the ${lpDepth.indexedPoolCount} pool(s) FTL checked is very shallow ($${lpDepth.totalTvlUsd.toFixed(2)} TVL); other pools may exist`)
      } else if (lpDepth.totalTvlUsd < 10_000) {
        push('LOW_LP_DEPTH', 'medium', 10, `LP depth across the ${lpDepth.indexedPoolCount} pool(s) FTL checked is modest ($${lpDepth.totalTvlUsd.toFixed(2)} TVL); other pools may exist`)
      }
    }
    if (lpDepth.recentFlow.removes >= 3 && lpDepth.recentFlow.removes > lpDepth.recentFlow.adds + lpDepth.recentFlow.inits) {
      push('HEAVY_LP_REMOVALS', 'high', 20, `Recent LP removals (${lpDepth.recentFlow.removes}) outpace adds (${lpDepth.recentFlow.adds})`)
    }
    if (lpDepth.venuesPresent.length === 1) {
      push('SINGLE_VENUE_LIQUIDITY', 'info', 0, `Indexed liquidity is concentrated on one venue (${lpDepth.venuesPresent[0]})`)
    }
  }

  const penalty = flags.reduce((sum, f) => sum + f.points, 0)
  const safetyScore = Math.max(0, Math.min(100, 100 - penalty))
  const hasCritical = flags.some(f => f.severity === 'critical')
  const hasHigh = flags.some(f => f.severity === 'high')
  const hasMedium = flags.some(f => f.severity === 'medium')

  let riskLevel: RiskLevel = 'low'
  if (hasCritical || safetyScore < 30) riskLevel = 'critical'
  else if (hasHigh || safetyScore < 60) riskLevel = 'high'
  else if (hasMedium || safetyScore < 80) riskLevel = 'medium'

  return { safetyScore, riskLevel, flags }
}

// ---- Handler ----------------------------------------------------------------

export async function handleTokenSafety(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const svc = isRecord(ctx.services) ? ctx.services : {}
  const now = ctx.now ?? (typeof svc.now === 'function' ? (svc.now as () => number) : Date.now)
  const startedAt = now()

  try {
    const composerId = ctx.lpZapProgramId ?? (typeof svc.lpZapProgramId === 'string' ? svc.lpZapProgramId : undefined)
    const input = validateRequest(body, composerId)
    const rpcUrl = ctx.rpcUrl
      ?? (typeof svc.rpcUrl === 'string' ? svc.rpcUrl : undefined)
      ?? config.solanaQuoteRpc
      ?? config.solanaRpc
    if (!rpcUrl) {
      throw new EndpointError(503, 'RPC_UNAVAILABLE', 'Solana RPC endpoint is not configured')
    }

    const svcFetch = typeof svc.fetch === 'function' ? (svc.fetch as typeof fetch) : undefined
    const svcPoolStatsFetch = typeof svc.poolStatsFetch === 'function' ? (svc.poolStatsFetch as typeof fetch) : undefined
    const rpcFetcher = ctx.fetch ?? svcFetch ?? solanaRpcFetch
    const statsFetcher = ctx.poolStatsFetch ?? svcPoolStatsFetch ?? ctx.fetch ?? svcFetch ?? fetch
    const db = await resolveDb(ctx)

    // Step 1: Fetch live mint account state
    const accountResult = await jsonRpc(rpcUrl, rpcFetcher, 'getAccountInfo', [
      input.mint,
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ])
    const { mintAudit: baseMint, supplyBigInt, token2022 } = parseMintAccount(input.mint, accountResult?.value)
    const dbCtx = readDbTokenContext(db, input.mint)
    const mintAudit: MintAudit = {
      ...baseMint,
      symbol: dbCtx.symbol,
      name: dbCtx.name,
      launchVenue: dbCtx.launchVenue,
      graduatedTs: dbCtx.graduatedTs,
    }

    // Step 2 & 3: Run top-holder concentration & 37-DEX LP depth in parallel
    const [holders, lpDepth] = await Promise.all([
      input.includeHolders
        ? auditHolders(
            rpcUrl,
            rpcFetcher,
            input.mint,
            supplyBigInt,
            mintAudit.decimals,
            input.topHoldersLimit,
            input.excludeHolders,
            dbCtx.indexedOwnerCount,
            dbCtx.indexedTop20SharePct,
          )
        : Promise.resolve<HolderConcentrationAudit>({
            available: false,
            reason: 'Skipped by request (includeHolders=false)',
            accountSampleSize: 0,
            top1Pct: null,
            top5Pct: null,
            top10Pct: null,
            top20Pct: null,
            nonPdaTop1Pct: null,
            nonPdaTop10Pct: null,
            offCurveVaultPct: null,
            adjustedTop10Pct: null,
            hhi: null,
            indexedOwnerCount: dbCtx.indexedOwnerCount,
            indexedTop20SharePct: dbCtx.indexedTop20SharePct,
            holders: [],
          }),
      input.includePools
        ? auditLpDepth(db, input.mint, input.maxPools, input.explicitPools, statsFetcher, now)
        : Promise.resolve<LpDepthAudit>({
            available: false,
            dexRegistryCount: solanaDexProgramIds.length,
            indexedPoolCount: 0,
            fundedPoolCount: 0,
            venuesPresent: [],
            totalTvlUsd: null,
            totalVolume24hUsd: null,
            deepestPool: null,
            recentFlow: { adds: 0, removes: 0, inits: 0, netQuoteUi: null },
            pools: [],
          }),
    ])

    const { safetyScore, riskLevel, flags } = scoreAudit(mintAudit, supplyBigInt, token2022, holders, lpDepth)

    return {
      status: 200,
      body: {
        ok: true,
        mint: input.mint,
        auditedAt: now(),
        latencyMs: Math.max(0, now() - startedAt),
        safetyScore,
        riskLevel,
        complete: (!input.includeHolders || holders.available) && (!input.includePools || lpDepth.available),
        flags,
        mintInfo: mintAudit,
        token2022,
        holders,
        lpDepth,
      },
    }
  } catch (err) {
    if (err instanceof EndpointError) {
      return {
        status: err.status,
        body: {
          ok: false,
          error: {
            code: err.code,
            message: redact(err.message),
          },
        },
      }
    }
    return {
      status: 503,
      body: {
        ok: false,
        error: {
          code: 'AUDIT_UNAVAILABLE',
          message: 'Token safety audit is temporarily unavailable; retry shortly',
        },
      },
    }
  }
}

// ---- Endpoint Spec Descriptor -----------------------------------------------

export const tokenSafetyEndpoint: X402EndpointSpec = {
  id: 'token-safety',
  path: '/api/x402/token/safety',
  method: 'POST',
  priceUsdcMicro: 300,
  summary: 'Audit Solana mint risk, extensions, holders, and LP depth',
  description:
    'Live Solana mint safety audit checking mint and freeze authorities, Token-2022 transfer fees and dangerous extensions (permanentDelegate, transferHook, defaultAccountState, pausable, nonTransferable), live top-holder concentration separating wallets from off-curve pool vaults, and LP depth across FTL 37 indexed Solana DEXs.',
  tags: ['solana', 'token', 'safety', 'audit', 'token-2022', 'dex-liquidity'],
  inputExample: {
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    includeHolders: true,
    topHoldersLimit: 10,
    includePools: true,
    maxPools: 5,
  },
  outputExample: {
    ok: true,
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    auditedAt: 1765600000000,
    latencyMs: 142,
    safetyScore: 50,
    riskLevel: 'high',
    flags: [
      {
        code: 'MINT_AUTHORITY_ACTIVE',
        severity: 'high',
        points: 25,
        message: 'Mint authority is active; supply can be inflated at any time',
      },
      {
        code: 'FREEZE_AUTHORITY_ACTIVE',
        severity: 'high',
        points: 25,
        message: 'Freeze authority is active; holder token accounts can be frozen',
      },
    ],
    mintInfo: {
      address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      tokenProgram: 'spl-token',
      tokenProgramId: TOKEN_PROGRAM_ID,
      decimals: 6,
      supplyAtomic: '5000000000000000',
      supplyUi: '5000000000',
      isInitialized: true,
      mintAuthority: 'BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG',
      freezeAuthority: '7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar',
      mintAuthorityRevoked: false,
      freezeAuthorityRevoked: false,
      symbol: 'USDC',
      name: 'USD Coin',
      launchVenue: null,
      graduatedTs: null,
    },
    token2022: {
      isToken2022: false,
      extensions: [],
      unknownExtensionIds: [],
      transferFee: null,
      permanentDelegate: null,
      transferHook: null,
      defaultAccountState: null,
      nonTransferable: false,
      mintCloseAuthority: null,
      pausable: null,
      confidentialTransfers: false,
      scaledUiAmount: null,
      metadataPointer: null,
    },
    holders: {
      available: true,
      reason: null,
      accountSampleSize: 10,
      top1Pct: 4.12,
      top5Pct: 12.8,
      top10Pct: 19.45,
      top20Pct: 19.45,
      nonPdaTop1Pct: 2.1,
      nonPdaTop10Pct: 8.5,
      offCurveVaultPct: 10.95,
      adjustedTop10Pct: 8.5,
      hhi: 12.4,
      indexedOwnerCount: null,
      indexedTop20SharePct: null,
      holders: [],
    },
    lpDepth: {
      available: true,
      dexRegistryCount: 37,
      indexedPoolCount: 1,
      fundedPoolCount: 1,
      venuesPresent: ['orca'],
      totalTvlUsd: 4250000,
      totalVolume24hUsd: 18500000,
      deepestPool: {
        venue: 'orca',
        address: 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE',
        quoteMint: 'So11111111111111111111111111111111111111112',
        feeBps: 4,
        funded: true,
        liqEvents: 42,
        tvlUsd: 4250000,
        volume24hUsd: 18500000,
        fees24hUsd: 7400,
        feeApr: 63.55,
        statsSource: 'api.orca.so',
      },
      recentFlow: { adds: 18, removes: 4, inits: 1, netQuoteUi: 1250.5 },
      pools: [],
    },
  },
  inputSchema: {
    type: 'object',
    required: ['mint'],
    additionalProperties: false,
    properties: {
      mint: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Solana SPL Token or Token-2022 mint address (base58).',
      },
      includeHolders: {
        type: 'boolean',
        default: true,
        description: 'Inspect top-holder concentration via live RPC.',
      },
      topHoldersLimit: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        default: 10,
        description: 'Number of largest token accounts to include in holders list (1..20).',
      },
      includePools: {
        type: 'boolean',
        default: true,
        description: 'Query FTL 37-DEX pool index and live venue TVL/volume stats.',
      },
      maxPools: {
        type: 'integer',
        minimum: 1,
        maximum: 8,
        default: 8,
        description: 'Maximum indexed pools to return and enrich (1..8).',
      },
      excludeHolders: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Up to 8 Solana pubkeys (wallets or token accounts) to exclude from adjusted concentration.',
      },
      pools: {
        type: 'array',
        maxItems: 8,
        items: {
          type: 'object',
          required: ['venue', 'address'],
          additionalProperties: false,
          properties: {
            venue: { type: 'string' },
            address: { type: 'string', minLength: 32, maxLength: 44 },
          },
        },
        description: 'Up to 8 optional explicit venue+pool pairs to evaluate for live LP depth.',
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'mint', 'auditedAt', 'latencyMs', 'safetyScore', 'riskLevel', 'flags', 'mintInfo', 'token2022', 'holders', 'lpDepth'],
    properties: {
      ok: { type: 'boolean' },
      mint: { type: 'string' },
      auditedAt: { type: 'integer' },
      latencyMs: { type: 'integer' },
      safetyScore: { type: 'integer', minimum: 0, maximum: 100 },
      riskLevel: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
      complete: { type: 'boolean', description: 'False when holder or pool data requested could not be read; a low-risk score is then not a full check.' },
      flags: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'severity', 'points', 'message'],
          properties: {
            code: { type: 'string' },
            severity: { type: 'string', enum: ['info', 'low', 'medium', 'high', 'critical'] },
            points: { type: 'integer' },
            message: { type: 'string' },
          },
        },
      },
      mintInfo: { type: 'object' },
      token2022: { type: 'object' },
      holders: { type: 'object' },
      lpDepth: { type: 'object' },
    },
  },
  handler: handleTokenSafety,
}

export const endpoint = tokenSafetyEndpoint
export default tokenSafetyEndpoint
