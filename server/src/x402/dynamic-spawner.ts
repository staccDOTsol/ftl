// Dynamic Greedy/Opportunistic Specialized x402 Auto-Spawner for FTL Composer.
//
// Observes Composer program learning results (/api/composer/learn/:program,
// /api/x402/composer/learn, and opportunistic sweeps over the 37 Solana DEX
// programs + active firehose programs), greedily clusters single-program and
// recurring multi-program CPI chains into canonical `<programSlug>/<actionSlug>`
// endpoints, enforces strict graduation & pay v0.30.0 / Bazaar v2 gates,
// persists atomically, and materializes live x402 v2 + MCP + OpenAPI routes.

import crypto from 'node:crypto'
import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import { config, redact } from '../config.ts'
import { solanaRpcFetch } from '../solana/holosol-rpc.ts'
import {
  ONE_BYTE_TAG_PROGRAMS,
  programIds as SOLANA_DEX_PROGRAM_IDS,
  specs as SHIPPED_VENUE_SPECS,
  venueOf,
} from '../solana/programs.ts'
import {
  buildPaymentRequiredChallenge,
  createX402Paywall,
  extractSessionFromPath,
  validateEndpointSpec,
  type X402Paywall,
} from './paywall.ts'
import {
  FTL_PAY_TO_OWNER,
  FTL_PAY_TO_USDC_ATA,
  FTL_PUBLIC_ORIGIN,
  LP_ZAP_PROGRAM_ID,
  PAYMENT_REQUIRED_HEADER_MAX_BYTES,
  PINNED_FACILITATORS,
  SOLANA_MAINNET_CAIP2,
  SOLANA_USDC_MINT,
  type X402EndpointSpec,
  type X402HandlerContext,
  type X402HttpResult,
  type X402PaywallOptions,
} from './types.ts'

const LP_ZAP_DECLARED_PROGRAM_ID = LP_ZAP_PROGRAM_ID
const FEE_BPS = 1n
const FEE_RECIPIENT_STR = '331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth'
const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

function validPublicKey(raw: string): boolean {
  if (typeof raw !== 'string' || !BASE58_PUBKEY_RE.test(raw)) return false
  try {
    new PublicKey(raw)
    return true
  } catch {
    return false
  }
}

/**
 * Pure byte-identical lp-zap v4 TAG_COMPOSE encoder fallback (for runtimes like Bun
 * where compose.ts's transitive node:sqlite import is unavailable). Uses compose.ts
 * directly whenever available on Node 24.
 */
function encodeSimpleLpZapCompose(
  composerPubkey: PublicKey,
  payer: PublicKey,
  stepIxs: TransactionInstruction[],
): TransactionInstruction {
  if (!stepIxs.length || stepIxs.length > 8) throw new Error('Invalid compose step count')
  const keys: Array<{ pubkey: PublicKey; isSigner: boolean; isWritable: boolean }> = [
    { pubkey: payer, isSigner: true, isWritable: true },
  ]
  const index = new Map<string, number>([[payer.toBase58(), 0]])
  const add = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean): number => {
    if (pubkey.equals(composerPubkey)) throw new Error('The composer cannot compose itself')
    if (isSigner && !pubkey.equals(payer)) throw new Error('Composed step unexpectedly requires another signer')
    const id = pubkey.toBase58()
    const at = index.get(id)
    if (at !== undefined) {
      keys[at].isWritable ||= isWritable
      return at
    }
    if (keys.length >= 256) throw new Error('Too many outer accounts')
    keys.push({ pubkey, isSigner, isWritable })
    index.set(id, keys.length - 1)
    return keys.length - 1
  }

  const out: number[] = [0, 0, stepIxs.length] // TAG_COMPOSE=0, watchLen=0, stepsLen
  for (const ix of stepIxs) {
    const programIndex = add(ix.programId, false, false)
    const acctIndices = ix.keys.map((k) => add(k.pubkey, k.isSigner, k.isWritable))
    if (acctIndices.length > 48) throw new Error('Step exceeds 48 accounts')
    if (ix.data.length > 1024) throw new Error('Step data exceeds 1024 bytes')
    out.push(programIndex, acctIndices.length, ...acctIndices)
    out.push(ix.data.length & 0xff, (ix.data.length >> 8) & 0xff)
    out.push(...ix.data)
    out.push(0) // patchesLen = 0
    out.push(0) // feePresent = 0
  }
  out.push(0) // checksLen = 0
  return new TransactionInstruction({ programId: composerPubkey, keys, data: Buffer.from(out) })
}

let cachedComposeFn: ((args: { programId: PublicKey; payer: PublicKey; steps: Array<{ instruction: TransactionInstruction }> }) => TransactionInstruction) | null | undefined

async function buildComposeInstruction(
  composerPubkey: PublicKey,
  payer: PublicKey,
  stepIxs: TransactionInstruction[],
): Promise<TransactionInstruction> {
  if (cachedComposeFn === undefined) {
    try {
      const mod = await import('../solana/compose.ts')
      cachedComposeFn = typeof mod.composeInstructions === 'function' ? mod.composeInstructions : null
    } catch {
      cachedComposeFn = null
    }
  }
  if (cachedComposeFn) {
    return cachedComposeFn({
      programId: composerPubkey,
      payer,
      steps: stepIxs.map((instruction) => ({ instruction })),
    })
  }
  return encodeSimpleLpZapCompose(composerPubkey, payer, stepIxs)
}

export const DEFAULT_HOLOSOL_RPC_URL = 'https://rpc.holosol.xyz'
export const DEFAULT_SPAWNED_X402_PATH = '/var/lib/ftl/spawned-x402.json'
export const FALLBACK_SPAWNED_X402_PATH = '/tmp/ftl-spawned-x402.json'
export const X402SCAN_REGISTER_URL =
  'https://www.x402scan.com/api/trpc/public.resources.registerFromOrigin'

export const DEFAULT_IDLE_PRUNE_MS = 14 * 24 * 60 * 60 * 1000 // 14d unused 0-hit soft-dormancy TTL
export const DEFAULT_RECENT_HIT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000 // 30d external hit protection
export const MIN_TX_SAMPLES_WITHOUT_IDL = 3
export const MIN_CONFIDENCE_TO_GRADUATE = 0.75
export const MIN_DYNAMIC_PRICE_MICRO_USDC = 500
export const MAX_DYNAMIC_PRICE_MICRO_USDC = 1000
export const DISCOVERY_REFRESH_COOLDOWN_MS = 60 * 60 * 1000 // 1 call/hr
export const DEFAULT_SWEEP_COOLDOWN_MS = 30_000
export const MAX_SWEEP_PROGRAMS_PER_RUN = 12
export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,38}$/

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const IGNORED_DISCRIMINATORS = new Set(['e445a52e51cb9a1d']) // anchor_self_cpi_event
const IGNORED_ACTION_NAMES = new Set([
  'anchor_self_cpi_event',
  'idl_create',
  'idl_write',
  'idl_set_buffer',
  'idl_set_authority',
  'idl_close',
  'idl_resize',
  'noop',
  'no_op',
  'unknown',
])

// Programs that are NEVER allowed to graduate into spawned x402 endpoints:
// self-compose lp-zap + pure native/system/compute/token/loader/precompile stubs.
export const DISALLOWED_SPAWN_PROGRAMS = new Set<string>([
  LP_ZAP_DECLARED_PROGRAM_ID,
  LP_ZAP_PROGRAM_ID,
  '11111111111111111111111111111111', // System Program
  'ComputeBudget111111111111111111111111111111', // Compute Budget
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', // SPL Memo v2
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo', // SPL Memo v1
  'BPFLoaderUpgradeab1e11111111111111111111111',
  'BPFLoader2111111111111111111111111111111111',
  'BPFLoader1111111111111111111111111111111111',
  'LoaderV411111111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111',
  'Stake11111111111111111111111111111111111111',
  'AddressLookupTab1e1111111111111111111111111',
  'Ed25519SigVerify111111111111111111111111111',
  'KeccakSecp256k11111111111111111111111111111',
  'Config1111111111111111111111111111111111111',
  'SysvarRent111111111111111111111111111111111',
  'SysvarC1ock11111111111111111111111111111111',
  'Sysvar1nstructions1111111111111111111111111',
])

const WELL_KNOWN_CONSTANTS: Record<string, string> = {
  system_program: '11111111111111111111111111111111',
  token_program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token_2022_program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  associated_token_program: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  rent: 'SysvarRent111111111111111111111111111111111',
  memo_program: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
}

const SAMPLE_WALLET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'
const SAMPLE_MINT = 'So11111111111111111111111111111111111111112'
const SAMPLE_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'

// Matches catalog.ts LEADING_ACTION_VERBS and paywall.ts LEADING_VERB_RE
const LEADING_VERBS = new Set([
  'analyze',
  'audit',
  'build',
  'check',
  'compile',
  'compose',
  'compute',
  'create',
  'decode',
  'detect',
  'diagnose',
  'estimate',
  'execute',
  'extract',
  'fetch',
  'find',
  'generate',
  'get',
  'inspect',
  'list',
  'migrate',
  'parse',
  'plan',
  'query',
  'quote',
  'rank',
  'rebalance',
  'resolve',
  'reverse',
  'route',
  'scan',
  'simulate',
  'swap',
  'trace',
  'unwind',
  'validate',
  'verify',
  'zap',
])

export type DiscoverySource = 'idl' | 'mainnet-tx' | 'hybrid'

export interface LearnedAccountMeta {
  name: string
  signer?: boolean
  writable?: boolean
  isMut?: boolean
  address?: string
  evidence?: string
  optional?: boolean
}

export interface LearnedCpiCallee {
  program: string
  name?: string | null
  action?: string | null
}

export interface LearnedInstructionInput {
  name?: string
  nameSource?: string
  discriminator?: number[] | string
  discriminatorHex?: string
  accounts?: LearnedAccountMeta[]
  args?: Array<{ name: string; type?: unknown }>
  argsHex?: string[]
  observedIn?: number
  exampleSignatures?: string[]
  cpiCallees?: Array<LearnedCpiCallee | string>
  mints?: string[]
}

export interface CompositeChainInput {
  actionName?: string
  steps: Array<{
    programId: string
    programName?: string | null
    actionName: string
    discriminator?: number[] | string
    accounts?: LearnedAccountMeta[]
  }>
  observedIn?: number
  exampleSignatures?: string[]
  mints?: string[]
}

export interface ComposerLearnedResult {
  address?: string
  programId?: string
  recognizedAs?: string | null
  program?: {
    exists?: boolean | null
    executable?: boolean
    owner?: string | null
    recognizedAs?: string | null
  } | null
  hasPublishedIdl?: boolean
  idlInstructionCount?: number
  idl?: {
    name?: string
    metadata?: { name?: string; version?: string }
    instructions?: Array<{
      name: string
      discriminator?: number[]
      accounts?: any[]
      args?: any[]
    }>
  } | null
  idlSummary?: {
    name?: string | null
    version?: string | null
    instructions?: Array<{
      name: string
      discriminator?: number[]
      accountCount?: number
      argCount?: number
      args?: Array<{ name: string; type?: string }>
    }>
  } | null
  instructions?: LearnedInstructionInput[]
  cpiCallees?: Array<LearnedCpiCallee | string>
  mintsObserved?: string[]
  recipes?: Array<Record<string, unknown>>
  compositeChains?: CompositeChainInput[]
  evidence?: {
    signaturesFound?: number
    signaturesSampled?: number
    instructionsLearned?: number
    source?: string
  }
}

export interface CpiProvenanceStep {
  programId: string
  programSlug: string
  name: string | null
  action?: string
  role: 'primary' | 'cpi-callee'
}

export interface SpawnedAccountTemplate {
  name: string
  signer: boolean
  writable: boolean
  constantAddress?: string
  role: 'wallet' | 'pool' | 'mint' | 'vault' | 'program' | 'generic'
}

export interface SpawnedX402EndpointRecord {
  key: string // `<programSlug>/<actionSlug>`
  id: string // `d-<programSlug>-<actionSlug>` (<=64 chars, [a-z0-9-])
  path: string // `/api/x402/d/<programSlug>/<actionSlug>`
  aliasPath: string // `/api/x402/discovered/<programSlug>/<actionSlug>`
  method: 'POST'
  programId: string
  programSlug: string
  actionSlug: string
  actionName: string
  aliases: string[]
  discriminator: number[]
  discriminatorHex: string
  accountSignature: string
  accounts: SpawnedAccountTemplate[]
  defaultArgsHex: string
  source: DiscoverySource
  hasVerifiedIdl: boolean
  txSamples: number
  sampleSignatures: string[]
  confidence: number
  priceMicroUsdc: number
  priceUsd: string
  summary: string
  description: string
  tags: string[]
  mcpToolName: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  inputExample: Record<string, unknown>
  outputExample: Record<string, unknown>
  requiresPool: boolean
  requiresMint: boolean
  requiresAmount: boolean
  isComposite: boolean
  cpiPrograms: string[]
  cpiProvenance: CpiProvenanceStep[]
  mintsObserved: string[]
  callsServed: number
  settled: number
  revenueUsdcMicro: number
  probeHits: number
  sticky: boolean
  status: 'active' | 'dormant'
  dormantAt: string | null
  lastHitAt: string | null
  spawnedAt: string
  updatedAt: string
  lastSeenAt: string
  lastCalledAt: string | null
}

/**
 * Structured descriptor exported by `getDynamicX402CatalogEntries()` for
 * `catalog.ts` (`/.well-known/x402`, `/openapi.json`, `/swagger.json`,
 * `agent-card.json`, `/llms.txt`, and `POST /mcp`).
 * Carries BOTH `priceMicroUsdc` and `priceUsdcMicro` + `X402CatalogEndpoint`
 * fields so it drops directly into `catalog.ts` and `paywall.ts` without glue.
 */
export interface DynamicX402CatalogEntry {
  id: string
  path: string
  aliasPath: string
  method: 'POST'
  summary: string
  description: string
  priceMicroUsdc: number
  priceUsdcMicro: number
  priceUsd: string
  tags: string[]
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  inputExample: Record<string, unknown>
  outputExample: Record<string, unknown>
  mcpToolName: string
  programId: string
  programSlug: string
  actionSlug: string
  source: DiscoverySource
  txSamples: number
  confidence: number
  callsServed: number
  settled: number
  revenueUsdcMicro: number
  probeHits: number
  sticky: boolean
  status: 'active' | 'dormant'
  lastHitAt: string | null
  spawnedAt: string
  isComposite: boolean
  cpiPrograms: string[]
  cpiProvenance: CpiProvenanceStep[]
  handler: (
    body: Record<string, unknown>,
    ctx: X402HandlerContext,
  ) => Promise<{ status: number; body: Record<string, unknown> }>
}

export interface DiscoveryRefreshResult {
  attempted: boolean
  ok: boolean
  origin: string
  status?: number
  skippedReason?: string
  nextAllowedAt?: string
}

export interface SqliteStatementLike {
  run: (...params: any[]) => unknown
  get: (...params: any[]) => any
  all: (...params: any[]) => any[]
}

export interface SqliteDbLike {
  exec: (sql: string) => unknown
  prepare: (sql: string) => SqliteStatementLike
}

export interface SpawnerUsageStats {
  uncapped: true
  activeCount: number
  dormantCount: number
  stickyCount: number
  rehydratedCount: number
  resurrectedCount: number
  prunedUnusedCount: number
  lastPrunedAt: string | null
  idlePruneMs: number
  recentHitWindowMs: number
  protectedPaidCount: number
  protectedRecentHitCount: number
}

export interface PruneResult {
  prunedCount: number
  prunedKeys: string[]
  activeCount: number
  dormantCount: number
  prunedUnusedCount: number
  lastPrunedAt: string | null
}

export interface ResurrectResult {
  resurrectedCount: number
  resurrectedKeys: string[]
  activeCount: number
  dormantCount: number
}

export interface RecordDiscoveryResult {
  programId: string
  programSlug: string | null
  accepted: boolean
  rejectedReason?: string
  graduated: SpawnedX402EndpointRecord[]
  updated: SpawnedX402EndpointRecord[]
  skipped: Array<{ action: string; reason: string; confidence?: number; txSamples?: number }>
  activeCount: number
  prunedKeys: string[]
  prunedUnusedCount: number
  lastPrunedAt: string | null
}

export interface SweepResult {
  ok: boolean
  rateLimited?: boolean
  nextAllowedAt?: string
  scannedPrograms: string[]
  graduatedCount: number
  updatedCount: number
  activeCount: number
  prunedCount: number
  prunedUnusedCount: number
  lastPrunedAt: string | null
  errors: Array<{ programId: string; error: string }>
  discoveryRefresh?: DiscoveryRefreshResult
}

export interface DynamicSpawnerComposerBridge {
  learnProgram: (programId: string, limit?: number) => Promise<ComposerLearnedResult>
  fetchIdl?: (programId: string) => Promise<any | null>
}

export interface DynamicSpawnerDeps {
  spawner?: DynamicX402Spawner
  paywall?: X402Paywall
  paywallOptions?: X402PaywallOptions
  composer?: DynamicSpawnerComposerBridge
  rpcUrl?: string
  rpcFetch?: typeof fetch
  fetch?: typeof fetch
  composerProgramId?: string
  publicOrigin?: string
  persistPath?: string
  sweepCooldownMs?: number
  refreshCooldownMs?: number
  x402ScanRegisterUrl?: string
  disableDiscoveryPing?: boolean
  getFirehosePrograms?: (limit: number) => Promise<string[]> | string[]
  now?: () => number
  res?: ServerResponse
  /**
   * Operator token for POST /api/x402/spawn/sweep. The sweep runs composer
   * learns and graduates paid endpoints, so it is not public. Falls back to
   * env FTL_SPAWN_ADMIN_TOKEN, then HOLOSOL_FLEET_TOKEN. Unset means the
   * sweep route is disabled (403).
   */
  adminToken?: string
}

function spawnAdminToken(deps: DynamicSpawnerDeps): string {
  return (deps.adminToken ?? process.env.FTL_SPAWN_ADMIN_TOKEN ?? process.env.HOLOSOL_FLEET_TOKEN ?? '').trim()
}

function spawnTokenMatches(presented: string, expected: string): boolean {
  if (!presented || !expected) return false
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest()
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest()
  return crypto.timingSafeEqual(a, b)
}

export interface DynamicRouteRequestLike {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined> | Headers
  rawBody?: string | Buffer
  body?: unknown
}

export interface DynamicRouteResponse {
  status: number
  headers: Record<string, string>
  body: Record<string, unknown> | string
}

// ---- helpers ----------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function hasForbiddenProtoKey(obj: unknown, depth = 0): boolean {
  if (depth > 8 || !obj || typeof obj !== 'object') return false
  if (Array.isArray(obj)) return obj.some((item) => hasForbiddenProtoKey(item, depth + 1))
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return true
    if (hasForbiddenProtoKey((obj as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

export function sanitizePublicText(raw: unknown, fallback = 'Request failed'): string {
  const str = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : ''
  const firstLine = str.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (!firstLine) return fallback
  const cleaned = redact(firstLine)
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\b(?:api[_-]?key|token|secret|password|auth)\s*[=:]\s*\S+/gi, '[redacted]')
    .replace(/https?:\/\/[^\s'"`]+/gi, '[redacted-url]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]')
    .replace(/\/(?:Users|home|var|etc|opt|srv|root|tmp)\/[^\s:)'"`]+/g, '[redacted-path]')
    .slice(0, 180)
    .trim()
  return cleaned || fallback
}

function normalizeOrigin(raw: string | undefined): string {
  const candidate = (raw ?? process.env.FTL_PUBLIC_ORIGIN ?? FTL_PUBLIC_ORIGIN).trim()
  try {
    const u = new URL(candidate)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return FTL_PUBLIC_ORIGIN
    return `${u.protocol}//${u.host}`
  } catch {
    return FTL_PUBLIC_ORIGIN
  }
}

export function normalizeSlug(raw: string, maxLen = 39): string {
  const cleaned = String(raw ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  let clipped = cleaned.slice(0, Math.min(39, maxLen)).replace(/-+$/g, '')
  if (clipped.length < 2) return ''
  return SLUG_REGEX.test(clipped) ? clipped : ''
}

function normalizeActionBase(rawName: string): string {
  return String(rawName ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_(?:ix|instruction|handler|entry|cpi)$/g, '')
}

function anchorDiscBytes(name: string): number[] {
  return [...crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)]
}

function parseDiscriminator(
  disc: number[] | string | undefined,
  discHex: string | undefined,
  fallbackName?: string,
  oneByteTag = false,
): { bytes: number[]; hex: string } {
  if (Array.isArray(disc) && disc.length > 0 && disc.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const sliced = disc.slice(0, oneByteTag && disc.length < 8 ? 1 : 8)
    return { bytes: sliced, hex: Buffer.from(sliced).toString('hex') }
  }
  const hexSrc = typeof discHex === 'string' ? discHex : typeof disc === 'string' ? disc : ''
  const cleanHex = hexSrc.replace(/^0x/i, '').toLowerCase()
  if (cleanHex && /^[0-9a-f]+$/.test(cleanHex) && cleanHex.length % 2 === 0 && cleanHex.length >= 2) {
    const buf = Buffer.from(cleanHex.slice(0, 16), 'hex')
    return { bytes: [...buf], hex: buf.toString('hex') }
  }
  if (fallbackName) {
    const bytes = anchorDiscBytes(fallbackName)
    return { bytes, hex: Buffer.from(bytes).toString('hex') }
  }
  return { bytes: [], hex: '' }
}

function flattenIdlAccounts(list: any[] = []): LearnedAccountMeta[] {
  const out: LearnedAccountMeta[] = []
  for (const item of list) {
    if (Array.isArray(item?.accounts)) {
      out.push(...flattenIdlAccounts(item.accounts))
    } else if (item && typeof item.name === 'string') {
      out.push({
        name: item.name,
        signer: Boolean(item.signer ?? item.isSigner),
        writable: Boolean(item.writable ?? item.isMut),
        address: typeof item.address === 'string' && validPublicKey(item.address) ? item.address : undefined,
        optional: Boolean(item.optional),
      })
    }
  }
  return out
}

function inferAccountRole(name: string, signer: boolean, constantAddress?: string): SpawnedAccountTemplate['role'] {
  const n = name.toLowerCase()
  if (constantAddress && (DISALLOWED_SPAWN_PROGRAMS.has(constantAddress) || n.includes('program') || n === 'rent')) {
    return 'program'
  }
  if (n.includes('program') || n === 'rent' || n.includes('sysvar')) return 'program'
  if (signer || /(payer|owner|user|signer|authority|wallet|funder|creator)/.test(n)) return 'wallet'
  if (/(whirlpool|pool|lb_pair|pair|amm|market|strategy|swap_info|clmmpool|virtual_pool)/.test(n)) return 'pool'
  if (/(mint|token_a_mint|token_b_mint|token_x_mint|token_y_mint|base_mint|quote_mint|coin_mint|pc_mint)/.test(n)) return 'mint'
  if (/(vault|reserve|token_account|user_token|ata|source|dest)/.test(n)) return 'vault'
  return 'generic'
}

function computeAccountSignature(accounts: SpawnedAccountTemplate[]): string {
  const flags = accounts.slice(0, 24).map((a) => `${a.signer ? 'S' : '-'}${a.writable ? 'W' : 'R'}:${a.role[0]}`)
  return `${accounts.length}:${flags.join(',')}`
}

function accountSignaturesCompatible(sigA: string, sigB: string): boolean {
  if (sigA === sigB) return true
  const [countAStr, flagsA = ''] = sigA.split(':')
  const [countBStr, flagsB = ''] = sigB.split(':')
  const countA = Number(countAStr)
  const countB = Number(countBStr)
  if (!Number.isFinite(countA) || !Number.isFinite(countB)) return false
  if (Math.abs(countA - countB) > 2) return false
  if (countA === 0 || countB === 0) return countA === countB
  const arrA = flagsA.split(',').filter(Boolean)
  const arrB = flagsB.split(',').filter(Boolean)
  const minLen = Math.min(arrA.length, arrB.length)
  if (minLen === 0) return true
  let matches = 0
  for (let i = 0; i < minLen; i++) {
    if (arrA[i] === arrB[i] || arrA[i]?.slice(0, 2) === arrB[i]?.slice(0, 2)) matches++
  }
  return matches / minLen >= 0.7
}

function deriveProgramSlug(programId: string, learned: ComposerLearnedResult): string {
  const knownVenue = venueOf.get(programId)
  if (knownVenue) {
    const s = normalizeSlug(knownVenue)
    if (s) return s
  }
  const candidates = [
    learned.recognizedAs,
    learned.program?.recognizedAs,
    learned.idl?.metadata?.name,
    learned.idl?.name,
    learned.idlSummary?.name,
  ]
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      const s = normalizeSlug(raw.trim())
      if (s) return s
    }
  }
  return `prog-${programId.slice(0, 8).toLowerCase()}`
}

function deriveCalleeSlug(calleeProgramId: string, name?: string | null): string {
  const venue = venueOf.get(calleeProgramId)
  if (venue) {
    const s = normalizeSlug(venue)
    if (s) return s
  }
  if (typeof name === 'string' && name.trim()) {
    const s = normalizeSlug(name.trim())
    if (s) return s
  }
  return `prog-${calleeProgramId.slice(0, 6).toLowerCase()}`
}

function humanizeSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => (part.length <= 4 && /^(clmm|cpmm|dlmm|damm|dbc|amm|lp|sol|usdc|v\d+)$/i.test(part)
      ? part.toUpperCase()
      : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ')
}

function pickLeadingVerb(actionSlug: string, isComposite: boolean): string {
  if (isComposite) return 'Compose'
  if (/^(swap|trade|route)/.test(actionSlug)) return 'Swap'
  if (/^(migrate|rebalance)/.test(actionSlug)) return 'Migrate'
  if (/^(init|initialize|create|launch|open)/.test(actionSlug)) return 'Create'
  if (/^(remove|withdraw|close|decrease|unwind|redeem)/.test(actionSlug)) return 'Unwind'
  if (/^(add|deposit|increase|provide|zap|stake)/.test(actionSlug)) return 'Execute'
  if (/^(quote|price|preview)/.test(actionSlug)) return 'Quote'
  if (/^(claim|collect|harvest)/.test(actionSlug)) return 'Execute'
  return 'Build'
}

/**
 * Guarantees a pay v0.30.0 + paywall.ts + catalog.ts compliant summary:
 * - Length strictly 24..63 chars
 * - Starts with a capitalized action verb in LEADING_VERBS (`^[A-Z][a-z]+(?:\s|$)`)
 */
export function buildCompliantSummary(
  programSlug: string,
  actionSlug: string,
  isComposite = false,
): string {
  const verb = pickLeadingVerb(actionSlug, isComposite)
  const progLabel = humanizeSlug(programSlug)
  const actLabel = actionSlug.replace(/-/g, ' ')
  let candidate = isComposite
    ? `${verb} ${progLabel} ${actLabel} atomic tx`
    : `${verb} ${progLabel} ${actLabel} Solana tx`

  candidate = candidate.replace(/\s+/g, ' ').trim()

  if (candidate.length > 63) {
    // Try shorter tail first
    candidate = `${verb} ${progLabel} ${actLabel} tx`.replace(/\s+/g, ' ').trim()
  }
  if (candidate.length > 63) {
    candidate = `${verb} ${progLabel} ${actLabel}`.replace(/\s+/g, ' ').trim()
  }
  if (candidate.length > 63) {
    candidate = candidate.slice(0, 63).replace(/\s+\S*$/, '').trim()
  }
  if (candidate.length < 24) {
    const suffix = ' atomic Solana tx'
    candidate = `${candidate}${suffix}`.slice(0, 63).trim()
  }
  if (candidate.length < 24) {
    candidate = `${verb} ${programSlug} ${actionSlug} on Solana`.slice(0, 63).trim()
  }
  if (candidate.length < 24) {
    candidate = `${candidate} via FTL Composer`.slice(0, 63).trim()
  }
  const firstWord = candidate.split(/\s+/, 1)[0] ?? ''
  if (!/^[A-Z][a-z]+$/.test(firstWord) || !LEADING_VERBS.has(firstWord.toLowerCase())) {
    candidate = `Execute ${candidate}`.slice(0, 63).trim()
  }
  return candidate
}

function inferPriceMicroUsdc(
  actionSlug: string,
  accountCount: number,
  isComposite: boolean,
): number {
  let price = 600 // $0.0006 default
  if (isComposite) {
    price = accountCount >= 10 ? 1000 : 900
  } else if (/(init|initialize|create|launch|migrate|rebalance)/.test(actionSlug)) {
    price = 1000
  } else if (/(add|remove|deposit|withdraw|increase|decrease|liquidity|position|zap)/.test(actionSlug)) {
    price = 800
  } else if (/(swap|buy|sell|trade|route)/.test(actionSlug)) {
    price = 600
  } else if (/(claim|collect|harvest|close|quote|preview)/.test(actionSlug)) {
    price = 500
  } else if (accountCount >= 10) {
    price = 800
  }
  return Math.max(MIN_DYNAMIC_PRICE_MICRO_USDC, Math.min(MAX_DYNAMIC_PRICE_MICRO_USDC, price))
}

function formatUsdPrice(micro: number): string {
  return (micro / 1_000_000).toFixed(4)
}

function makeEndpointId(programSlug: string, actionSlug: string): string {
  const raw = `d-${programSlug}-${actionSlug}`
  if (raw.length <= 64) return raw
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6)
  return `${raw.slice(0, 57).replace(/-+$/g, '')}-${hash}`
}

function makeMcpToolName(programSlug: string, actionSlug: string): string {
  const slug = `ftl_d_${programSlug}_${actionSlug}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return slug.slice(0, 63).replace(/_+$/g, '')
}

function inferSemanticRequirements(
  actionSlug: string,
  accounts: SpawnedAccountTemplate[],
  mintsObserved: string[],
  isComposite: boolean,
): { requiresPool: boolean; requiresMint: boolean; requiresAmount: boolean } {
  const hasPoolAccount = accounts.some((a) => a.role === 'pool')
  const hasMintAccount = accounts.some((a) => a.role === 'mint')
  const isTradeOrLp = /(swap|buy|sell|add|remove|deposit|withdraw|increase|decrease|liquidity|pool|position|zap|migrate|launch|create)/.test(
    actionSlug,
  )
  const requiresPool = hasPoolAccount || /(pool|liquidity|swap|deposit|withdraw|position|zap|migrate)/.test(actionSlug)
  const requiresMint =
    hasMintAccount ||
    mintsObserved.length > 0 ||
    isComposite ||
    /(swap|buy|sell|launch|mint|token|liquidity|zap)/.test(actionSlug)
  const requiresAmount =
    isComposite ||
    /(swap|buy|sell|add|remove|deposit|withdraw|increase|decrease|liquidity|transfer|stake|unstake|zap)/.test(actionSlug) ||
    (isTradeOrLp && !/(close|collect|claim)/.test(actionSlug))
  return { requiresPool, requiresMint, requiresAmount }
}

function buildSchemasAndExamples(params: {
  programId: string
  programSlug: string
  actionSlug: string
  actionName: string
  requiresPool: boolean
  requiresMint: boolean
  requiresAmount: boolean
  mintsObserved: string[]
  isComposite: boolean
  cpiPrograms: string[]
}): {
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  inputExample: Record<string, unknown>
  outputExample: Record<string, unknown>
} {
  const required: string[] = ['wallet']
  if (params.requiresPool) required.push('pool')
  if (params.requiresMint) required.push('mint')
  if (params.requiresAmount) required.push('amount')

  const inputSchema: Record<string, unknown> = {
    type: 'object',
    additionalProperties: false,
    required,
    properties: {
      wallet: { type: 'string', minLength: 32, maxLength: 44 },
      payer: { type: 'string', minLength: 32, maxLength: 44 },
      pool: { type: 'string', minLength: 32, maxLength: 44 },
      mint: { type: 'string', minLength: 32, maxLength: 44 },
      amount: { type: 'string', pattern: '^[0-9]{1,20}$' },
      accounts: {
        type: 'object',
        additionalProperties: { type: 'string', minLength: 32, maxLength: 44 },
      },
      argsHex: { type: 'string', pattern: '^([0-9a-fA-F]{2})*$', maxLength: 2048 },
      compose: { type: 'boolean', default: true },
      simulate: { type: 'boolean', default: true },
      computeUnitLimit: { type: 'integer', minimum: 50000, maximum: 1400000 },
    },
  }

  const outputSchema: Record<string, unknown> = {
    type: 'object',
    required: ['ok', 'simOk', 'blockhash', 'txBase64', 'accountsUsed', 'holosolRpcHandled'],
    properties: {
      ok: { type: 'boolean' },
      endpoint: { type: 'string' },
      programId: { type: 'string' },
      programSlug: { type: 'string' },
      actionSlug: { type: 'string' },
      simOk: { type: 'boolean' },
      blockhash: { type: 'string' },
      txBase64: { type: 'string' },
      accountsUsed: { type: 'array', items: { type: 'object' } },
      holosolRpcHandled: { type: 'boolean' },
      composed: { type: 'boolean' },
      isComposite: { type: 'boolean' },
      cpiPrograms: { type: 'array', items: { type: 'string' } },
    },
  }

  const sampleMint = params.mintsObserved.find((m) => validPublicKey(m)) ?? SAMPLE_MINT
  const inputExample: Record<string, unknown> = { wallet: SAMPLE_WALLET }
  if (params.requiresPool) inputExample.pool = SAMPLE_POOL
  if (params.requiresMint) inputExample.mint = sampleMint
  if (params.requiresAmount) inputExample.amount = '10000000'

  const outputExample: Record<string, unknown> = {
    ok: true,
    endpoint: `/api/x402/d/${params.programSlug}/${params.actionSlug}`,
    programId: params.programId,
    simOk: true,
    blockhash: '11111111111111111111111111111111',
    txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
    accountsUsed: [{ name: 'wallet', pubkey: SAMPLE_WALLET, signer: true, writable: true }],
    holosolRpcHandled: true,
    composed: true,
    ...(params.isComposite ? { isComposite: true, cpiPrograms: params.cpiPrograms } : {}),
  }

  return { inputSchema, outputSchema, inputExample, outputExample }
}

function normalizeHeaders(
  headers: Record<string, string | string[] | undefined> | Headers | undefined,
): Record<string, string | string[] | undefined> {
  if (!headers) return {}
  if (typeof (headers as Headers).forEach === 'function' && typeof (headers as Headers).get === 'function') {
    const out: Record<string, string> = {}
    ;(headers as Headers).forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
    return out
  }
  const out: Record<string, string | string[] | undefined> = {}
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    out[k.toLowerCase()] = v
  }
  return out
}

function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const v = headers[name.toLowerCase()]
  if (Array.isArray(v)) return v[0] ?? ''
  return typeof v === 'string' ? v : ''
}

function buildDiscoveryHeaders(origin: string): Record<string, string> {
  return {
    link: `<${origin}/.well-known/x402.json>; rel="payment", <${origin}/.well-known/mcp.json>; rel="mcp", <${origin}/llms.txt>; rel="llms"`,
    'x-holosol-discovery': `${origin}/.well-known/x402.json`,
    vary: 'Accept',
  }
}

async function readRequestRawBody(req: IncomingMessage | DynamicRouteRequestLike): Promise<string> {
  if ('rawBody' in req && req.rawBody !== undefined) {
    return Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : String(req.rawBody)
  }
  if ('body' in req && req.body !== undefined) {
    if (typeof req.body === 'string') return req.body
    if (Buffer.isBuffer(req.body)) return req.body.toString('utf8')
    if (typeof (req as any).text === 'function') return await (req as any).text()
    try {
      return JSON.stringify(req.body)
    } catch {
      return ''
    }
  }
  if (typeof (req as any).text === 'function') {
    return await (req as any).text()
  }
  if (typeof (req as IncomingMessage)[Symbol.asyncIterator] === 'function') {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req as IncomingMessage) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      bytes += buf.length
      if (bytes > 262_144) throw new Error('Request body too large')
      chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  return ''
}

// ---- Spawner Core Class -----------------------------------------------------

export interface DynamicX402SpawnerOptions {
  persistPath?: string
  fallbackPersistPath?: string
  sqliteDb?: SqliteDbLike
  isProgramActiveOnFirehose?: (programId: string) => boolean
  idlePruneMs?: number
  recentHitWindowMs?: number
  publicOrigin?: string
  composerProgramId?: string
  rpcUrl?: string
  rpcFetch?: typeof fetch
  fetch?: typeof fetch
  x402ScanRegisterUrl?: string
  refreshCooldownMs?: number
  sweepCooldownMs?: number
  disableDiscoveryPing?: boolean
  now?: () => number
  autoLoad?: boolean
}

const DEPRECATED_LEGACY_PATTERN = /fomox402|GezJEsABGEmZVoXsDKHCCwYvxGPhQFk4hd91MchYQZaM/i

function parsePositiveEnvMs(envName: string, fallback: number, minMs = 0): number {
  const raw = process.env[envName]
  if (!raw || !raw.trim()) return fallback
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n < minMs) return fallback
  return Math.floor(n)
}

export class DynamicX402Spawner {
  private readonly records = new Map<string, SpawnedX402EndpointRecord>()
  private readonly dormantRecords = new Map<string, SpawnedX402EndpointRecord>()
  private readonly persistPath: string
  private readonly fallbackPersistPath: string
  private readonly sqliteDb: SqliteDbLike | null
  private readonly isProgramActiveOnFirehose?: (programId: string) => boolean
  private readonly idlePruneMs: number
  private readonly recentHitWindowMs: number
  private readonly publicOrigin: string
  private readonly composerProgramId: string
  private readonly rpcUrl: string
  private readonly rpcFetch: typeof fetch
  private readonly outerFetch: typeof fetch
  private readonly x402ScanRegisterUrl: string
  private readonly refreshCooldownMs: number
  private readonly sweepCooldownMs: number
  private readonly disableDiscoveryPing: boolean
  private readonly now: () => number

  private lastDiscoveryRefreshByOrigin = new Map<string, number>()
  private lastSweepAt = 0
  private activePersistPath: string | null = null
  private prunedUnusedCount = 0
  private rehydratedCount = 0
  private resurrectedCount = 0
  private lastPrunedAt: string | null = null
  private lastProbePersistAt = 0

  constructor(options: DynamicX402SpawnerOptions = {}) {
    this.persistPath =
      options.persistPath ??
      (process.env.FTL_SPAWNED_X402_PATH && process.env.FTL_SPAWNED_X402_PATH.trim()
        ? process.env.FTL_SPAWNED_X402_PATH.trim()
        : DEFAULT_SPAWNED_X402_PATH)
    this.fallbackPersistPath = options.fallbackPersistPath ?? FALLBACK_SPAWNED_X402_PATH
    this.sqliteDb = options.sqliteDb ?? null
    this.isProgramActiveOnFirehose = options.isProgramActiveOnFirehose
    this.idlePruneMs = Math.max(
      60_000,
      options.idlePruneMs ?? parsePositiveEnvMs('FTL_X402_IDLE_PRUNE_MS', DEFAULT_IDLE_PRUNE_MS, 60_000),
    )
    this.recentHitWindowMs = Math.max(
      0,
      options.recentHitWindowMs ??
        parsePositiveEnvMs('FTL_X402_RECENT_HIT_WINDOW_MS', DEFAULT_RECENT_HIT_WINDOW_MS, 0),
    )
    this.publicOrigin = normalizeOrigin(options.publicOrigin)
    this.composerProgramId = options.composerProgramId ?? config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
    this.rpcUrl = options.rpcUrl ?? config.solanaQuoteRpc ?? config.solanaRpc ?? DEFAULT_HOLOSOL_RPC_URL
    this.rpcFetch = options.rpcFetch ?? solanaRpcFetch
    this.outerFetch = options.fetch ?? globalThis.fetch
    this.x402ScanRegisterUrl = options.x402ScanRegisterUrl ?? X402SCAN_REGISTER_URL
    this.refreshCooldownMs = options.refreshCooldownMs ?? DISCOVERY_REFRESH_COOLDOWN_MS
    this.sweepCooldownMs = options.sweepCooldownMs ?? DEFAULT_SWEEP_COOLDOWN_MS
    this.disableDiscoveryPing = options.disableDiscoveryPing ?? false
    this.now = options.now ?? Date.now

    this.initSqliteSchema()
    if (options.autoLoad !== false) {
      this.loadFromDisk()
    }
  }

  private initSqliteSchema(): void {
    if (!this.sqliteDb) return
    try {
      this.sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS spawned_x402_endpoints (
          key TEXT PRIMARY KEY,
          program_id TEXT NOT NULL,
          program_slug TEXT NOT NULL,
          action_slug TEXT NOT NULL,
          mcp_tool_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          sticky INTEGER NOT NULL DEFAULT 0,
          probe_hits INTEGER NOT NULL DEFAULT 0,
          calls_served INTEGER NOT NULL DEFAULT 0,
          settled INTEGER NOT NULL DEFAULT 0,
          revenue_usdc_micro INTEGER NOT NULL DEFAULT 0,
          last_hit_at TEXT,
          dormant_at TEXT,
          updated_at TEXT NOT NULL,
          record_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS spawned_x402_status ON spawned_x402_endpoints(status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS spawned_x402_tool ON spawned_x402_endpoints(mcp_tool_name);
      `)
    } catch {}
  }

  private upsertRecordSqlite(rec: SpawnedX402EndpointRecord): void {
    if (!this.sqliteDb) return
    try {
      this.sqliteDb
        .prepare(
          `INSERT INTO spawned_x402_endpoints (
            key, program_id, program_slug, action_slug, mcp_tool_name,
            status, sticky, probe_hits, calls_served, settled, revenue_usdc_micro,
            last_hit_at, dormant_at, updated_at, record_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            program_id = excluded.program_id,
            program_slug = excluded.program_slug,
            action_slug = excluded.action_slug,
            mcp_tool_name = excluded.mcp_tool_name,
            status = excluded.status,
            sticky = excluded.sticky,
            probe_hits = excluded.probe_hits,
            calls_served = excluded.calls_served,
            settled = excluded.settled,
            revenue_usdc_micro = excluded.revenue_usdc_micro,
            last_hit_at = excluded.last_hit_at,
            dormant_at = excluded.dormant_at,
            updated_at = excluded.updated_at,
            record_json = excluded.record_json`,
        )
        .run(
          rec.key,
          rec.programId,
          rec.programSlug,
          rec.actionSlug,
          rec.mcpToolName,
          rec.status,
          rec.sticky ? 1 : 0,
          rec.probeHits ?? 0,
          rec.callsServed ?? 0,
          rec.settled ?? 0,
          rec.revenueUsdcMicro ?? 0,
          rec.lastHitAt ?? null,
          rec.dormantAt ?? null,
          rec.updatedAt,
          JSON.stringify(rec),
        )
    } catch {}
  }

  private syncAllToSqlite(): void {
    if (!this.sqliteDb) return
    for (const rec of this.records.values()) this.upsertRecordSqlite(rec)
    for (const rec of this.dormantRecords.values()) this.upsertRecordSqlite(rec)
  }

  private loadRecordFromSqlite(key: string): SpawnedX402EndpointRecord | null {
    if (!this.sqliteDb) return null
    try {
      const row = this.sqliteDb
        .prepare('SELECT record_json FROM spawned_x402_endpoints WHERE key = ?')
        .get(key) as { record_json?: string } | undefined
      if (!row?.record_json) return null
      const parsed = JSON.parse(row.record_json)
      return isPlainObject(parsed) ? this.normalizeHydratedRecord(parsed) : null
    } catch {
      return null
    }
  }

  private loadRecordByToolFromSqlite(toolName: string): SpawnedX402EndpointRecord | null {
    if (!this.sqliteDb) return null
    try {
      const row = this.sqliteDb
        .prepare('SELECT record_json FROM spawned_x402_endpoints WHERE mcp_tool_name = ? LIMIT 1')
        .get(toolName) as { record_json?: string } | undefined
      if (!row?.record_json) return null
      const parsed = JSON.parse(row.record_json)
      return isPlainObject(parsed) ? this.normalizeHydratedRecord(parsed) : null
    } catch {
      return null
    }
  }

  public isDisallowedProgram(programId: string): boolean {
    if (!validPublicKey(programId)) return true
    if (programId === this.composerProgramId) return true
    return DISALLOWED_SPAWN_PROGRAMS.has(programId)
  }

  public getPersistPathUsed(): string {
    return this.activePersistPath ?? this.persistPath
  }

  public listRecords(): SpawnedX402EndpointRecord[] {
    return [...this.records.values()].sort((a, b) => this.rankScore(b) - this.rankScore(a))
  }

  public listDormantRecords(): SpawnedX402EndpointRecord[] {
    return [...this.dormantRecords.values()].sort((a, b) => this.rankScore(b) - this.rankScore(a))
  }

  public getRecord(programSlug: string, actionSlug: string): SpawnedX402EndpointRecord | undefined {
    return this.records.get(`${programSlug}/${actionSlug}`)
  }

  public getDormantRecord(programSlug: string, actionSlug: string): SpawnedX402EndpointRecord | undefined {
    return this.dormantRecords.get(`${programSlug}/${actionSlug}`)
  }

  public getRecordByMcpToolName(toolName: string): SpawnedX402EndpointRecord | undefined {
    for (const rec of this.records.values()) {
      if (rec.mcpToolName === toolName) return rec
    }
    return undefined
  }

  /**
   * Transparently rehydrates a soft-dormant endpoint from memory or SQLite on demand,
   * granting it a fresh 14-day survival window and marking it sticky (zero 404s!).
   */
  public rehydrateRecord(
    programSlug: string,
    actionSlug: string,
    opts?: { persist?: boolean; markSticky?: boolean },
  ): SpawnedX402EndpointRecord | undefined {
    const key = `${programSlug}/${actionSlug}`
    const active = this.records.get(key)
    if (active) return active

    const dormant = this.dormantRecords.get(key) ?? this.loadRecordFromSqlite(key)
    if (!dormant) return undefined

    const nowIso = new Date(this.now()).toISOString()
    dormant.status = 'active'
    dormant.dormantAt = null
    dormant.lastSeenAt = nowIso
    dormant.lastHitAt = nowIso
    dormant.updatedAt = nowIso
    dormant.probeHits = (dormant.probeHits ?? 0) + 1
    if (opts?.markSticky !== false) dormant.sticky = true

    this.dormantRecords.delete(key)
    this.records.set(key, dormant)
    this.rehydratedCount += 1
    this.upsertRecordSqlite(dormant)
    if (opts?.persist !== false) {
      this.saveToDisk()
    }
    return dormant
  }

  public rehydrateByMcpToolName(
    toolName: string,
    opts?: { persist?: boolean },
  ): SpawnedX402EndpointRecord | undefined {
    const active = this.getRecordByMcpToolName(toolName)
    if (active) return active

    let dormant: SpawnedX402EndpointRecord | undefined
    for (const rec of this.dormantRecords.values()) {
      if (rec.mcpToolName === toolName) {
        dormant = rec
        break
      }
    }
    if (!dormant) {
      dormant = this.loadRecordByToolFromSqlite(toolName) ?? undefined
    }
    if (!dormant) return undefined
    return this.rehydrateRecord(dormant.programSlug, dormant.actionSlug, opts)
  }

  /**
   * Re-activates all valid dormant endpoints back into active status with a fresh
   * 14-day survival window.
   */
  public resurrectDormantEndpoints(opts?: { persist?: boolean }): ResurrectResult {
    const nowIso = new Date(this.now()).toISOString()
    const resurrectedKeys: string[] = []
    for (const [key, rec] of [...this.dormantRecords.entries()]) {
      if (this.isDisallowedProgram(rec.programId)) continue
      rec.status = 'active'
      rec.dormantAt = null
      rec.lastSeenAt = nowIso
      rec.updatedAt = nowIso
      this.dormantRecords.delete(key)
      this.records.set(key, rec)
      this.upsertRecordSqlite(rec)
      resurrectedKeys.push(key)
      this.resurrectedCount += 1
    }
    if (opts?.persist !== false && resurrectedKeys.length > 0) {
      this.saveToDisk()
    }
    return {
      resurrectedCount: resurrectedKeys.length,
      resurrectedKeys,
      activeCount: this.records.size,
      dormantCount: this.dormantRecords.size,
    }
  }

  public getUsageStats(): SpawnerUsageStats {
    const nowMs = this.now()
    let protectedPaidCount = 0
    let protectedRecentHitCount = 0
    let stickyCount = 0
    for (const rec of this.records.values()) {
      if (rec.sticky) stickyCount++
      if (this.isPaidProtected(rec)) protectedPaidCount++
      else if (this.isRecentHitProtected(rec, nowMs)) protectedRecentHitCount++
    }
    return {
      uncapped: true,
      activeCount: this.records.size,
      dormantCount: this.dormantRecords.size,
      stickyCount,
      rehydratedCount: this.rehydratedCount,
      resurrectedCount: this.resurrectedCount,
      prunedUnusedCount: this.prunedUnusedCount,
      lastPrunedAt: this.lastPrunedAt,
      idlePruneMs: this.idlePruneMs,
      recentHitWindowMs: this.recentHitWindowMs,
      protectedPaidCount,
      protectedRecentHitCount,
    }
  }

  /**
   * Records ANY discovery/probe/402/MCP/GET hit against an active dynamic endpoint,
   * flipping it `sticky = true` so it is protected from auto-dormancy.
   */
  public recordEndpointProbe(
    keyOrProgramSlug: string,
    actionSlugOrOpts?: string | { atMs?: number; persist?: boolean },
    maybeOpts?: { atMs?: number; persist?: boolean },
  ): boolean {
    const key =
      typeof actionSlugOrOpts === 'string'
        ? `${keyOrProgramSlug}/${actionSlugOrOpts}`
        : keyOrProgramSlug
    const opts = typeof actionSlugOrOpts === 'string' ? maybeOpts : actionSlugOrOpts
    const rec = this.records.get(key)
    if (!rec) return false

    const hitMs = opts?.atMs ?? this.now()
    const hitIso = new Date(hitMs).toISOString()
    const becameSticky = !rec.sticky
    rec.probeHits = (rec.probeHits ?? 0) + 1
    rec.sticky = true
    rec.lastHitAt = hitIso
    rec.lastSeenAt = hitIso
    rec.updatedAt = hitIso
    this.upsertRecordSqlite(rec)

    if (opts?.persist !== false && (becameSticky || hitMs - this.lastProbePersistAt >= 30_000)) {
      this.lastProbePersistAt = hitMs
      this.saveToDisk()
    }
    return true
  }

  /**
   * Records an external or settled execution hit against an active dynamic endpoint so
   * usage-based pruning protects paid and recently-hit endpoints.
   */
  public recordEndpointHit(
    keyOrProgramSlug: string,
    actionSlugOrOpts?:
      | string
      | { settled?: boolean; revenueUsdcMicro?: number; atMs?: number; persist?: boolean },
    maybeOpts?: { settled?: boolean; revenueUsdcMicro?: number; atMs?: number; persist?: boolean },
  ): boolean {
    const key =
      typeof actionSlugOrOpts === 'string'
        ? `${keyOrProgramSlug}/${actionSlugOrOpts}`
        : keyOrProgramSlug
    const opts = typeof actionSlugOrOpts === 'string' ? maybeOpts : actionSlugOrOpts
    const rec = this.records.get(key)
    if (!rec) return false

    const hitMs = opts?.atMs ?? this.now()
    const hitIso = new Date(hitMs).toISOString()
    rec.callsServed = (rec.callsServed ?? 0) + 1
    rec.sticky = true
    if (opts?.settled || (opts?.revenueUsdcMicro ?? 0) > 0) {
      rec.settled = (rec.settled ?? 0) + 1
      const delta =
        typeof opts?.revenueUsdcMicro === 'number' && Number.isFinite(opts.revenueUsdcMicro) && opts.revenueUsdcMicro > 0
          ? Math.floor(opts.revenueUsdcMicro)
          : rec.priceMicroUsdc
      rec.revenueUsdcMicro = (rec.revenueUsdcMicro ?? 0) + delta
    }
    rec.lastHitAt = hitIso
    rec.lastCalledAt = hitIso
    rec.lastSeenAt = hitIso
    rec.updatedAt = hitIso
    this.upsertRecordSqlite(rec)
    if (opts?.persist !== false) {
      this.saveToDisk()
    }
    return true
  }

  public clear(opts?: { persist?: boolean }): void {
    this.records.clear()
    this.dormantRecords.clear()
    this.lastDiscoveryRefreshByOrigin.clear()
    this.lastSweepAt = 0
    this.prunedUnusedCount = 0
    this.rehydratedCount = 0
    this.resurrectedCount = 0
    this.lastPrunedAt = null
    if (this.sqliteDb) {
      try {
        this.sqliteDb.exec('DELETE FROM spawned_x402_endpoints')
      } catch {}
    }
    if (opts?.persist) this.saveToDisk()
  }

  /**
   * Alias matching `api.ts`'s `onLearn` callback (`x402Spawner.recordDiscovery(learned)`).
   */
  public recordDiscovery(
    learned: ComposerLearnedResult,
    opts?: { persist?: boolean; notifyOrigin?: string | false },
  ): RecordDiscoveryResult {
    return this.recordComposerDiscovery(learned, opts)
  }

  private isPaidProtected(rec: SpawnedX402EndpointRecord): boolean {
    return (rec.revenueUsdcMicro ?? 0) > 0 || (rec.settled ?? 0) > 0
  }

  private isRecentHitProtected(rec: SpawnedX402EndpointRecord, nowMs: number): boolean {
    const hitIso = rec.lastHitAt ?? rec.lastCalledAt
    if (hitIso) {
      const hitMs = Date.parse(hitIso)
      if (Number.isFinite(hitMs) && nowMs - hitMs <= this.recentHitWindowMs) {
        return true
      }
    }
    return false
  }

  private isStickyOrProtected(rec: SpawnedX402EndpointRecord, nowMs: number): boolean {
    if (rec.sticky) return true
    if (this.isPaidProtected(rec)) return true
    if (this.isRecentHitProtected(rec, nowMs)) return true
    if ((rec.callsServed ?? 0) > 0 || (rec.probeHits ?? 0) > 0) return true
    if (typeof this.isProgramActiveOnFirehose === 'function') {
      try {
        if (this.isProgramActiveOnFirehose(rec.programId)) return true
      } catch {}
    }
    return false
  }

  private getLastTouchMs(rec: SpawnedX402EndpointRecord): number {
    const times = [rec.lastHitAt, rec.lastCalledAt, rec.lastSeenAt, rec.spawnedAt]
      .filter((t): t is string => typeof t === 'string' && t.length > 0)
      .map((t) => Date.parse(t))
      .filter((n) => Number.isFinite(n))
    return times.length ? Math.max(...times) : 0
  }

  private rankScore(rec: SpawnedX402EndpointRecord): number {
    const nowMs = this.now()
    const lastMs = this.getLastTouchMs(rec) || nowMs
    const ageHours = Math.max(0, (nowMs - lastMs) / 3_600_000)
    const recencyBoost = 1 / (1 + ageHours / 24)
    const sourceBonus = rec.source === 'hybrid' ? 0.35 : rec.source === 'idl' ? 0.2 : 0.1
    const compositeBonus = rec.isComposite ? 0.15 : 0
    const paidBonus = this.isPaidProtected(rec)
      ? 10.0 + Math.log1p((rec.settled ?? 0) * 5 + (rec.revenueUsdcMicro ?? 0) / 500)
      : 0
    const recentHitBonus = this.isRecentHitProtected(rec, nowMs)
      ? 4.0 + Math.log1p((rec.callsServed + (rec.probeHits ?? 0)) * 2)
      : 0
    const stickyBonus = rec.sticky ? 1.5 : 0
    const activityScore = Math.log1p(rec.callsServed * 3 + (rec.probeHits ?? 0) + rec.txSamples) * 0.45
    return (
      rec.confidence * 2.0 +
      activityScore +
      recencyBoost * 0.6 +
      sourceBonus +
      compositeBonus +
      paidBonus +
      recentHitBonus +
      stickyBonus
    )
  }

  /**
   * Generous soft-dormancy pass (never headcount-based, never hard-deletes):
   * Marks ONLY genuinely unused, 0-hit, non-sticky, zero-firehose-activity endpoints
   * whose idle time exceeds `idlePruneMs` (default 14 days) as `dormant` in memory + SQLite.
   * Any subsequent hit transparently rehydrates the dormant endpoint with zero 404s.
   */
  public pruneUnusedEndpoints(opts?: { persist?: boolean }): PruneResult {
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const prunedKeys: string[] = []

    for (const [key, rec] of [...this.records.entries()]) {
      if (this.isStickyOrProtected(rec, nowMs)) continue

      const lastTouchMs = this.getLastTouchMs(rec)
      const idleMs = lastTouchMs > 0 ? Math.max(0, nowMs - lastTouchMs) : this.idlePruneMs
      if (idleMs >= this.idlePruneMs) {
        rec.status = 'dormant'
        rec.dormantAt = nowIso
        rec.updatedAt = nowIso
        this.records.delete(key)
        this.dormantRecords.set(key, rec)
        this.upsertRecordSqlite(rec)
        prunedKeys.push(key)
        this.prunedUnusedCount += 1
        this.lastPrunedAt = nowIso
      }
    }

    if (opts?.persist !== false && prunedKeys.length > 0) {
      this.saveToDisk()
    }

    return {
      prunedCount: prunedKeys.length,
      prunedKeys,
      activeCount: this.records.size,
      dormantCount: this.dormantRecords.size,
      prunedUnusedCount: this.prunedUnusedCount,
      lastPrunedAt: this.lastPrunedAt,
    }
  }

  /**
   * Back-compat alias for `pruneUnusedEndpoints`.
   */
  public pruneStaleEndpoints(opts?: { persist?: boolean }): PruneResult {
    return this.pruneUnusedEndpoints(opts)
  }

  /**
   * Starts an optional unref'd periodic usage-pruning timer (returns a stop function).
   */
  public startPeriodicPruning(intervalMs = 60 * 60_000): () => void {
    const safeMs = Math.max(10_000, Math.floor(intervalMs))
    const timer = setInterval(() => {
      try {
        this.pruneUnusedEndpoints({ persist: true })
      } catch {}
    }, safeMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }

  private isDeprecatedLegacyEntry(item: Record<string, unknown>): boolean {
    const fields = [item.key, item.programSlug, item.actionSlug, item.summary, item.description, item.programId]
    return fields.some((f) => typeof f === 'string' && DEPRECATED_LEGACY_PATTERN.test(f))
  }

  private normalizeHydratedRecord(
    item: Record<string, unknown>,
    defaultStatus: 'active' | 'dormant' = 'active',
  ): SpawnedX402EndpointRecord | null {
    if (this.isDeprecatedLegacyEntry(item)) return null
    const programId = typeof item.programId === 'string' ? item.programId : ''
    const programSlug = typeof item.programSlug === 'string' ? item.programSlug : ''
    const actionSlug = typeof item.actionSlug === 'string' ? item.actionSlug : ''
    if (this.isDisallowedProgram(programId)) return null
    if (!SLUG_REGEX.test(programSlug) || !SLUG_REGEX.test(actionSlug)) return null
    const confidence = Number(item.confidence ?? 0)
    const hasVerifiedIdl = Boolean(item.hasVerifiedIdl)
    const txSamples = Math.max(0, Math.floor(Number(item.txSamples ?? 0)))
    if (!hasVerifiedIdl && (txSamples < MIN_TX_SAMPLES_WITHOUT_IDL || confidence < MIN_CONFIDENCE_TO_GRADUATE)) {
      return null
    }
    const callsServed = Math.max(0, Math.floor(Number(item.callsServed ?? 0)))
    const settled = Math.max(0, Math.floor(Number(item.settled ?? 0)))
    const revenueUsdcMicro = Math.max(0, Math.floor(Number(item.revenueUsdcMicro ?? 0)))
    const probeHits = Math.max(0, Math.floor(Number(item.probeHits ?? 0)))
    const lastCalledAt = typeof item.lastCalledAt === 'string' ? item.lastCalledAt : null
    const lastHitAt = typeof item.lastHitAt === 'string' ? item.lastHitAt : lastCalledAt
    const sticky = Boolean(
      item.sticky || callsServed > 0 || settled > 0 || revenueUsdcMicro > 0 || probeHits > 0,
    )
    const status: 'active' | 'dormant' =
      item.status === 'dormant' ? 'dormant' : item.status === 'active' ? 'active' : defaultStatus
    const dormantAt = status === 'dormant' && typeof item.dormantAt === 'string' ? item.dormantAt : null
    const rec: SpawnedX402EndpointRecord = {
      ...(item as unknown as SpawnedX402EndpointRecord),
      callsServed,
      settled,
      revenueUsdcMicro,
      probeHits,
      sticky,
      status,
      dormantAt,
      lastHitAt,
      lastCalledAt,
    }
    const spec = this.toEndpointSpec(rec)
    if (validateEndpointSpec(spec, this.publicOrigin).length > 0) return null
    return rec
  }

  private loadFromDisk(): void {
    let dirty = false
    const candidates = [this.persistPath]
    if (this.fallbackPersistPath && this.fallbackPersistPath !== this.persistPath) {
      candidates.push(this.fallbackPersistPath)
    }
    for (const filePath of candidates) {
      try {
        if (!fs.existsSync(filePath)) continue
        const raw = fs.readFileSync(filePath, 'utf8')
        const parsed = JSON.parse(raw)
        if (isPlainObject(parsed)) {
          this.prunedUnusedCount = Math.max(
            0,
            Math.floor(Number(parsed.prunedUnusedCount ?? parsed.evictedCount ?? 0)),
          )
          this.rehydratedCount = Math.max(0, Math.floor(Number(parsed.rehydratedCount ?? 0)))
          this.resurrectedCount = Math.max(0, Math.floor(Number(parsed.resurrectedCount ?? 0)))
          this.lastPrunedAt =
            typeof parsed.lastPrunedAt === 'string'
              ? parsed.lastPrunedAt
              : typeof parsed.lastEvictedAt === 'string'
                ? parsed.lastEvictedAt
                : null
        }
        const list = Array.isArray(parsed?.endpoints) ? parsed.endpoints : Array.isArray(parsed) ? parsed : []
        for (const item of list) {
          if (!isPlainObject(item)) continue
          if (this.isDeprecatedLegacyEntry(item)) {
            dirty = true
            continue
          }
          const rec = this.normalizeHydratedRecord(item, 'active')
          if (rec) {
            if (rec.status === 'dormant') this.dormantRecords.set(rec.key, rec)
            else this.records.set(rec.key, rec)
          }
        }
        const dormantList = Array.isArray(parsed?.dormantEndpoints) ? parsed.dormantEndpoints : []
        for (const item of dormantList) {
          if (!isPlainObject(item)) continue
          if (this.isDeprecatedLegacyEntry(item)) {
            dirty = true
            continue
          }
          const rec = this.normalizeHydratedRecord(item, 'dormant')
          if (rec && !this.records.has(rec.key)) {
            rec.status = 'dormant'
            this.dormantRecords.set(rec.key, rec)
          }
        }
        // Immediately promote all legacy persisted candidateQueue entries into active live routes!
        const legacyQueued = Array.isArray(parsed?.candidateQueue) ? parsed.candidateQueue : []
        if (legacyQueued.length > 0) dirty = true
        for (const item of legacyQueued) {
          if (!isPlainObject(item)) continue
          const rec = this.normalizeHydratedRecord(item, 'active')
          if (rec && !this.records.has(rec.key)) {
            rec.status = 'active'
            rec.dormantAt = null
            this.records.set(rec.key, rec)
          }
        }
        this.activePersistPath = filePath
        break
      } catch {
        // Ignore corrupt or unreadable file and try fallback.
      }
    }

    // Merge any records stored in SQLite (active or soft-dormant)
    if (this.sqliteDb) {
      try {
        const rows = this.sqliteDb
          .prepare('SELECT status, record_json FROM spawned_x402_endpoints')
          .all() as Array<{ status?: string; record_json?: string }>
        for (const row of rows) {
          if (!row?.record_json) continue
          try {
            const parsed = JSON.parse(row.record_json)
            if (!isPlainObject(parsed)) continue
            const rec = this.normalizeHydratedRecord(
              parsed,
              row.status === 'dormant' ? 'dormant' : 'active',
            )
            if (!rec) continue
            if (rec.status === 'dormant') {
              if (!this.records.has(rec.key) && !this.dormantRecords.has(rec.key)) {
                this.dormantRecords.set(rec.key, rec)
              }
            } else if (!this.records.has(rec.key)) {
              this.dormantRecords.delete(rec.key)
              this.records.set(rec.key, rec)
            }
          } catch {}
        }
      } catch {}
      this.syncAllToSqlite()
    }

    if (dirty) this.saveToDisk()
  }

  public saveToDisk(): string | null {
    this.syncAllToSqlite()
    const payload = JSON.stringify(
      {
        version: 5,
        uncapped: true,
        updatedAt: new Date(this.now()).toISOString(),
        count: this.records.size,
        activeCount: this.records.size,
        dormantCount: this.dormantRecords.size,
        rehydratedCount: this.rehydratedCount,
        resurrectedCount: this.resurrectedCount,
        prunedUnusedCount: this.prunedUnusedCount,
        lastPrunedAt: this.lastPrunedAt,
        idlePruneMs: this.idlePruneMs,
        recentHitWindowMs: this.recentHitWindowMs,
        endpoints: this.listRecords(),
        dormantEndpoints: this.listDormantRecords(),
      },
      null,
      2,
    )

    const targets = [this.persistPath]
    if (this.fallbackPersistPath && this.fallbackPersistPath !== this.persistPath) {
      targets.push(this.fallbackPersistPath)
    }

    for (const target of targets) {
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o644 })
        fs.renameSync(tmp, target)
        this.activePersistPath = target
        return target
      } catch {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
        } catch {}
      }
    }
    return null
  }

  /**
   * Greedily clusters and graduates discovered instructions (and recurring
   * multi-program CPI chains) from a Composer `learnProgram()` result.
   */
  public recordComposerDiscovery(
    learned: ComposerLearnedResult,
    opts?: { persist?: boolean; notifyOrigin?: string | false },
  ): RecordDiscoveryResult {
    const programId = String(learned?.address ?? learned?.programId ?? '').trim()
    const rejectDiscovery = (rejectedReason: string): RecordDiscoveryResult => ({
      programId,
      programSlug: null,
      accepted: false,
      rejectedReason,
      graduated: [],
      updated: [],
      skipped: [],
      activeCount: this.records.size,
      prunedKeys: [],
      prunedUnusedCount: this.prunedUnusedCount,
      lastPrunedAt: this.lastPrunedAt,
    })

    if (!validPublicKey(programId)) {
      return rejectDiscovery('invalid_program_id')
    }
    if (this.isDisallowedProgram(programId)) {
      const isSelf = programId === LP_ZAP_DECLARED_PROGRAM_ID || programId === this.composerProgramId
      return rejectDiscovery(isSelf ? 'self_compose_disallowed' : 'trivial_core_program_disallowed')
    }
    if (learned?.program && (learned.program.exists === false || learned.program.executable === false)) {
      return rejectDiscovery('program_not_executable')
    }

    const programSlug = deriveProgramSlug(programId, learned)
    if (!SLUG_REGEX.test(programSlug)) {
      return rejectDiscovery('invalid_program_slug')
    }

    const oneByteTag = ONE_BYTE_TAG_PROGRAMS.has(programId)
    const nowIso = new Date(this.now()).toISOString()

    // Build IDL instruction lookup map from learned.idl, learned.idlSummary, and shipped venue specs
    const idlByDisc = new Map<string, { name: string; disc: number[]; accounts: SpawnedAccountTemplate[]; hasArgs: boolean }>()
    const idlByBase = new Map<string, { name: string; disc: number[]; accounts: SpawnedAccountTemplate[]; hasArgs: boolean }>()

    const registerIdlIx = (name: string, discInput: number[] | undefined, rawAccounts: LearnedAccountMeta[], hasArgs: boolean) => {
      const base = normalizeActionBase(name)
      if (!base || IGNORED_ACTION_NAMES.has(base)) return
      const { bytes, hex } = parseDiscriminator(discInput, undefined, name, oneByteTag)
      if (!hex || IGNORED_DISCRIMINATORS.has(hex)) return
      const accounts: SpawnedAccountTemplate[] = rawAccounts.slice(0, 32).map((a, idx) => {
        const nm = normalizeActionBase(a.name || `acct_${idx}`) || `acct_${idx}`
        const constAddr =
          (typeof a.address === 'string' && validPublicKey(a.address) ? a.address : undefined) ??
          WELL_KNOWN_CONSTANTS[nm]
        const signer = Boolean(a.signer)
        return {
          name: nm,
          signer,
          writable: Boolean(a.writable ?? a.isMut),
          ...(constAddr ? { constantAddress: constAddr } : {}),
          role: inferAccountRole(nm, signer, constAddr),
        }
      })
      const entry = { name, disc: bytes, accounts, hasArgs }
      idlByDisc.set(hex, entry)
      idlByBase.set(base, entry)
    }

    if (Array.isArray(learned.idl?.instructions)) {
      for (const ix of learned.idl.instructions) {
        if (ix && typeof ix.name === 'string') {
          registerIdlIx(
            ix.name,
            Array.isArray(ix.discriminator) ? ix.discriminator : undefined,
            flattenIdlAccounts(ix.accounts),
            Array.isArray(ix.args) && ix.args.length > 0,
          )
        }
      }
    }
    if (Array.isArray(learned.idlSummary?.instructions)) {
      for (const ix of learned.idlSummary.instructions) {
        if (ix && typeof ix.name === 'string' && !idlByBase.has(normalizeActionBase(ix.name))) {
          const placeholderAccts: LearnedAccountMeta[] = Array.from(
            { length: Math.min(16, Math.max(0, Number(ix.accountCount ?? 0))) },
            (_, i) => ({ name: i === 0 ? 'wallet' : `acct_${i}`, signer: i === 0, writable: true }),
          )
          registerIdlIx(ix.name, ix.discriminator, placeholderAccts, Number(ix.argCount ?? 0) > 0)
        }
      }
    }
    const shippedMap = SHIPPED_VENUE_SPECS.get(programId)
    if (shippedMap) {
      for (const [discHex, spec] of shippedMap.entries()) {
        if (!idlByDisc.has(discHex)) {
          const discBytes = [...Buffer.from(discHex, 'hex')]
          const accts: LearnedAccountMeta[] = spec.accounts.map((nm) => ({
            name: nm,
            signer: /(payer|owner|user|authority)/.test(nm),
            writable: !/(program|mint|rent|config)/.test(nm),
          }))
          registerIdlIx(spec.name, discBytes, accts, true)
        }
      }
    }

    // Collect candidate action clusters (single-program observed + IDL + multi-program CPI composites)
    interface CandidateCluster {
      actionName: string
      actionSlug: string
      aliases: Set<string>
      disc: number[]
      discHex: string
      accounts: SpawnedAccountTemplate[]
      accountSignature: string
      defaultArgsHex: string
      hasVerifiedIdl: boolean
      txSamples: number
      signatures: Set<string>
      mints: Set<string>
      cpiProvenance: CpiProvenanceStep[]
      isComposite: boolean
      accountConsistency: number
    }

    const clusters: CandidateCluster[] = []
    const skipped: Array<{ action: string; reason: string; confidence?: number; txSamples?: number }> = []
    const baseMints = new Set<string>((learned.mintsObserved ?? []).filter((m) => typeof m === 'string' && validPublicKey(m)))

    const mergeOrAddCluster = (cand: CandidateCluster) => {
      const existing = clusters.find(
        (c) =>
          c.isComposite === cand.isComposite &&
          ((c.discHex && cand.discHex && c.discHex === cand.discHex) ||
            (c.actionSlug === cand.actionSlug && accountSignaturesCompatible(c.accountSignature, cand.accountSignature))),
      )
      if (!existing) {
        clusters.push(cand)
        return
      }
      // Merge duplicate/alias cluster greedily
      for (const a of cand.aliases) existing.aliases.add(a)
      existing.aliases.add(cand.actionName)
      const prevSigSize = existing.signatures.size
      for (const sig of cand.signatures) existing.signatures.add(sig)
      if (cand.signatures.size > 0 && existing.signatures.size > prevSigSize) {
        existing.txSamples = Math.max(existing.txSamples, existing.signatures.size)
      } else {
        existing.txSamples += cand.txSamples
      }
      for (const m of cand.mints) existing.mints.add(m)
      if (cand.hasVerifiedIdl && !existing.hasVerifiedIdl) {
        existing.hasVerifiedIdl = true
        existing.actionName = cand.actionName
        existing.actionSlug = cand.actionSlug
        if (cand.accounts.length >= existing.accounts.length) {
          existing.accounts = cand.accounts
          existing.accountSignature = cand.accountSignature
        }
      }
      if (!existing.defaultArgsHex && cand.defaultArgsHex) existing.defaultArgsHex = cand.defaultArgsHex
      existing.accountConsistency = Math.max(existing.accountConsistency, cand.accountConsistency)
    }

    const rawInstructions = Array.isArray(learned.instructions) ? learned.instructions : []
    for (const ix of rawInstructions) {
      if (!ix || typeof ix !== 'object') continue
      const rawName = typeof ix.name === 'string' ? ix.name.trim() : ''
      const baseName = normalizeActionBase(rawName)
      const { bytes: discBytes, hex: discHex } = parseDiscriminator(
        ix.discriminator,
        ix.discriminatorHex,
        rawName || undefined,
        oneByteTag,
      )
      if (!discHex || IGNORED_DISCRIMINATORS.has(discHex) || IGNORED_ACTION_NAMES.has(baseName)) {
        skipped.push({ action: rawName || discHex || 'unnamed', reason: 'ignored_event_or_noop' })
        continue
      }

      const idlMatch = idlByDisc.get(discHex) ?? (baseName ? idlByBase.get(baseName) : undefined)
      const hasVerifiedIdl =
        Boolean(idlMatch) ||
        (Boolean(learned.hasPublishedIdl) && ix.nameSource === 'idl' && Boolean(baseName) && !/^ix_\d+_/.test(baseName))

      const canonicalName = idlMatch?.name ?? (rawName || `action_${discHex.slice(0, 8)}`)
      const actionSlug = normalizeSlug(normalizeActionBase(canonicalName) || canonicalName)
      if (!actionSlug || !SLUG_REGEX.test(actionSlug)) {
        skipped.push({ action: canonicalName, reason: 'invalid_action_slug' })
        continue
      }

      // Build account templates & measure account-role consistency from observed samples
      const observedAccounts = Array.isArray(ix.accounts) ? ix.accounts : []
      let consistencySum = 0
      let consistencyCount = 0
      const builtAccounts: SpawnedAccountTemplate[] = (
        idlMatch && idlMatch.accounts.length > 0 ? idlMatch.accounts : observedAccounts
      )
        .slice(0, 32)
        .map((acc: any, idx: number) => {
          const obs = observedAccounts[idx]
          const nm = normalizeActionBase(acc.name || obs?.name || `acct_${idx}`) || `acct_${idx}`
          const constAddr =
            (typeof acc.constantAddress === 'string' && validPublicKey(acc.constantAddress)
              ? acc.constantAddress
              : undefined) ??
            (typeof acc.address === 'string' && validPublicKey(acc.address) ? acc.address : undefined) ??
            (typeof obs?.address === 'string' && validPublicKey(obs.address) ? obs.address : undefined) ??
            WELL_KNOWN_CONSTANTS[nm]
          const signer = Boolean(acc.signer || obs?.signer)
          const writable = Boolean(acc.writable || acc.isMut || obs?.writable)

          if (obs) {
            consistencyCount++
            if (constAddr) {
              consistencySum += 1
            } else if (typeof obs.evidence === 'string') {
              const m = obs.evidence.match(/observed\s+(\d+)\/(\d+)x/i)
              if (m && Number(m[2]) > 0) {
                // Dynamic wallets/pools vary across txs, which is expected; consistent role flags still count.
                const ratio = Number(m[1]) / Number(m[2])
                consistencySum += signer ? 0.9 : Math.max(0.75, ratio)
              } else {
                consistencySum += 0.85
              }
            } else {
              consistencySum += 0.85
            }
          }
          return {
            name: nm,
            signer,
            writable,
            ...(constAddr ? { constantAddress: constAddr } : {}),
            role: inferAccountRole(nm, signer, constAddr),
          }
        })

      const txSamples = Math.max(0, Math.floor(Number(ix.observedIn ?? ix.exampleSignatures?.length ?? 0)))
      const sigs = new Set<string>(
        (Array.isArray(ix.exampleSignatures) ? ix.exampleSignatures : []).filter((s) => typeof s === 'string' && s.length >= 20),
      )
      const mints = new Set<string>([
        ...baseMints,
        ...(Array.isArray(ix.mints) ? ix.mints.filter((m) => typeof m === 'string' && validPublicKey(m)) : []),
      ])
      const argsHex =
        Array.isArray(ix.argsHex) && typeof ix.argsHex[0] === 'string' && /^([0-9a-f]{2})*$/i.test(ix.argsHex[0])
          ? ix.argsHex[0].slice(0, 512)
          : ''

      const accountConsistency =
        builtAccounts.length === 0
          ? 0.4
          : consistencyCount > 0
            ? consistencySum / consistencyCount
            : hasVerifiedIdl
              ? 0.95
              : 0.8

      // 1. Primary single-program action cluster
      mergeOrAddCluster({
        actionName: canonicalName,
        actionSlug,
        aliases: new Set([rawName, canonicalName].filter(Boolean)),
        disc: discBytes,
        discHex,
        accounts: builtAccounts,
        accountSignature: computeAccountSignature(builtAccounts),
        defaultArgsHex: argsHex,
        hasVerifiedIdl,
        txSamples,
        signatures: sigs,
        mints,
        cpiProvenance: [
          {
            programId,
            programSlug,
            name: learned.recognizedAs ?? venueOf.get(programId) ?? null,
            action: actionSlug,
            role: 'primary',
          },
        ],
        isComposite: false,
        accountConsistency,
      })

      // 2. Multi-program recurring CPI chain clustering (when primary instruction
      //    invokes 1+ non-trivial downstream DEX/DeFi programs via CPI)
      const rawCallees = Array.isArray(ix.cpiCallees) ? ix.cpiCallees : []
      const nonTrivialCallees: CpiProvenanceStep[] = []
      const seenCalleeIds = new Set<string>([programId])
      for (const c of rawCallees) {
        const calleeId = typeof c === 'string' ? c.trim() : typeof c?.program === 'string' ? c.program.trim() : ''
        if (!calleeId || seenCalleeIds.has(calleeId) || this.isDisallowedProgram(calleeId)) continue
        seenCalleeIds.add(calleeId)
        const calleeName = typeof c === 'object' && c ? c.name ?? venueOf.get(calleeId) ?? null : venueOf.get(calleeId) ?? null
        const calleeSlug = deriveCalleeSlug(calleeId, calleeName)
        if (!calleeSlug) continue
        nonTrivialCallees.push({
          programId: calleeId,
          programSlug: calleeSlug,
          name: calleeName,
          action: typeof c === 'object' && c?.action ? normalizeSlug(c.action) || undefined : undefined,
          role: 'cpi-callee',
        })
      }

      if (nonTrivialCallees.length >= 1 && (txSamples >= MIN_TX_SAMPLES_WITHOUT_IDL || (hasVerifiedIdl && txSamples >= 1))) {
        const targetPart = nonTrivialCallees
          .slice(0, 2)
          .map((c) => (c.action ? `${c.programSlug}-${c.action}` : c.programSlug))
          .join('-')
        const compositeSlug = normalizeSlug(`${actionSlug}-via-${targetPart}`)
        if (compositeSlug && SLUG_REGEX.test(compositeSlug)) {
          mergeOrAddCluster({
            actionName: `${canonicalName}->${nonTrivialCallees.map((c) => c.programSlug).join('+')}`,
            actionSlug: compositeSlug,
            aliases: new Set([`${canonicalName}_composite`]),
            disc: discBytes,
            discHex: `${discHex}:cpi:${nonTrivialCallees.map((c) => c.programSlug).join('+')}`,
            accounts: builtAccounts,
            accountSignature: computeAccountSignature(builtAccounts),
            defaultArgsHex: argsHex,
            hasVerifiedIdl,
            txSamples,
            signatures: new Set(sigs),
            mints: new Set(mints),
            cpiProvenance: [
              {
                programId,
                programSlug,
                name: learned.recognizedAs ?? venueOf.get(programId) ?? null,
                action: actionSlug,
                role: 'primary',
              },
              ...nonTrivialCallees,
            ],
            isComposite: true,
            accountConsistency,
          })
        }
      }
    }

    // Also process explicit multi-program `compositeChains` if supplied by Composer learner
    if (Array.isArray(learned.compositeChains)) {
      for (const chain of learned.compositeChains) {
        if (!chain || !Array.isArray(chain.steps) || chain.steps.length < 2) continue
        const validSteps = chain.steps.filter((s) => s && !this.isDisallowedProgram(s.programId))
        if (validSteps.length < 2) continue
        const first = validSteps[0]
        const rawSlug =
          chain.actionName ||
          validSteps
            .slice(0, 3)
            .map((s) => normalizeSlug(s.actionName) || 'step')
            .join('-to-')
        const compositeSlug = normalizeSlug(rawSlug)
        if (!compositeSlug || !SLUG_REGEX.test(compositeSlug)) continue
        const { bytes: discBytes, hex: discHex } = parseDiscriminator(
          first.discriminator,
          undefined,
          first.actionName,
          ONE_BYTE_TAG_PROGRAMS.has(first.programId),
        )
        const accounts: SpawnedAccountTemplate[] = (first.accounts ?? []).slice(0, 32).map((a, idx) => {
          const nm = normalizeActionBase(a.name || `acct_${idx}`) || `acct_${idx}`
          const constAddr =
            (typeof a.address === 'string' && validPublicKey(a.address) ? a.address : undefined) ??
            WELL_KNOWN_CONSTANTS[nm]
          const signer = Boolean(a.signer)
          return {
            name: nm,
            signer,
            writable: Boolean(a.writable ?? a.isMut),
            ...(constAddr ? { constantAddress: constAddr } : {}),
            role: inferAccountRole(nm, signer, constAddr),
          }
        })
        const provenance: CpiProvenanceStep[] = validSteps.map((s, idx) => ({
          programId: s.programId,
          programSlug: deriveCalleeSlug(s.programId, s.programName),
          name: s.programName ?? venueOf.get(s.programId) ?? null,
          action: normalizeSlug(s.actionName) || undefined,
          role: idx === 0 ? 'primary' : 'cpi-callee',
        }))
        const txSamples = Math.max(0, Math.floor(Number(chain.observedIn ?? chain.exampleSignatures?.length ?? 0)))
        const sigs = new Set<string>((chain.exampleSignatures ?? []).filter((s) => typeof s === 'string'))
        const mints = new Set<string>([
          ...baseMints,
          ...(chain.mints ?? []).filter((m) => typeof m === 'string' && validPublicKey(m)),
        ])
        mergeOrAddCluster({
          actionName: validSteps.map((s) => s.actionName).join('->'),
          actionSlug: compositeSlug,
          aliases: new Set([compositeSlug]),
          disc: discBytes,
          discHex: `${discHex}:chain:${provenance.map((p) => p.programSlug).join('>')}`,
          accounts: accounts.length
            ? accounts
            : [
                { name: 'wallet', signer: true, writable: true, role: 'wallet' },
                { name: 'pool', signer: false, writable: true, role: 'pool' },
              ],
          accountSignature: computeAccountSignature(accounts),
          defaultArgsHex: '',
          hasVerifiedIdl: Boolean(learned.hasPublishedIdl),
          txSamples,
          signatures: sigs,
          mints,
          cpiProvenance: provenance,
          isComposite: true,
          accountConsistency: 0.9,
        })
      }
    }

    // If program has verified IDL instructions not yet observed in live txs, greedily
    // seed top high-value DEX/DeFi instructions (swap/liquidity/deposit/withdraw/create).
    const HIGH_VALUE_IDL_RE =
      /^(swap|swap_v2|add_liquidity|remove_liquidity|increase_liquidity|decrease_liquidity|deposit|withdraw|create_pool|initialize_pool|open_position|close_position|buy|sell)/
    let idlSeeded = 0
    for (const [discHex, idlIx] of idlByDisc.entries()) {
      if (idlSeeded >= 4) break
      const base = normalizeActionBase(idlIx.name)
      if (!HIGH_VALUE_IDL_RE.test(base)) continue
      if (clusters.some((c) => !c.isComposite && c.discHex === discHex)) continue
      const actionSlug = normalizeSlug(base)
      if (!actionSlug || !SLUG_REGEX.test(actionSlug)) continue
      idlSeeded++
      mergeOrAddCluster({
        actionName: idlIx.name,
        actionSlug,
        aliases: new Set([idlIx.name]),
        disc: idlIx.disc,
        discHex,
        accounts: idlIx.accounts,
        accountSignature: computeAccountSignature(idlIx.accounts),
        defaultArgsHex: '',
        hasVerifiedIdl: true,
        txSamples: 0,
        signatures: new Set(),
        mints: new Set(baseMints),
        cpiProvenance: [
          {
            programId,
            programSlug,
            name: learned.recognizedAs ?? venueOf.get(programId) ?? null,
            action: actionSlug,
            role: 'primary',
          },
        ],
        isComposite: false,
        accountConsistency: 0.95,
      })
    }

    const graduated: SpawnedX402EndpointRecord[] = []
    const updated: SpawnedX402EndpointRecord[] = []

    for (const cluster of clusters) {
      const key = `${programSlug}/${cluster.actionSlug}`
      const existing = this.records.get(key) ?? this.dormantRecords.get(key)

      // Compute combined sample count & confidence
      const mergedSigs = new Set<string>([...(existing?.sampleSignatures ?? []), ...cluster.signatures])
      const txSamples = existing
        ? Math.max(existing.txSamples + (cluster.signatures.size === 0 ? cluster.txSamples : 0), mergedSigs.size, cluster.txSamples)
        : Math.max(cluster.txSamples, mergedSigs.size)
      const hasVerifiedIdl = Boolean(existing?.hasVerifiedIdl || cluster.hasVerifiedIdl)

      let source: DiscoverySource
      let confidence: number
      if (hasVerifiedIdl && txSamples > 0) {
        source = 'hybrid'
        confidence = Math.min(0.99, Number((0.86 + Math.min(0.13, txSamples * 0.02)).toFixed(3)))
      } else if (hasVerifiedIdl) {
        source = 'idl'
        confidence = cluster.accounts.length > 0 ? 0.85 : 0.8
      } else {
        source = 'mainnet-tx'
        // Must have >= 3 live mainnet samples + consistent discriminator & accounts for >= 0.75
        const sampleFactor = Math.min(0.55, txSamples * 0.14)
        const discFactor = cluster.disc.length >= 8 ? 0.15 : cluster.disc.length === 1 && oneByteTag ? 0.12 : 0.05
        const acctFactor = cluster.accounts.length > 0 ? cluster.accountConsistency * 0.28 : 0.05
        confidence = Math.min(0.95, Number((sampleFactor + discFactor + acctFactor).toFixed(3)))
      }

      // Graduation gate enforcement
      if (!hasVerifiedIdl && txSamples < MIN_TX_SAMPLES_WITHOUT_IDL) {
        skipped.push({
          action: cluster.actionName,
          reason: `insufficient_tx_samples (${txSamples} < ${MIN_TX_SAMPLES_WITHOUT_IDL})`,
          confidence,
          txSamples,
        })
        continue
      }
      if (confidence < MIN_CONFIDENCE_TO_GRADUATE) {
        skipped.push({
          action: cluster.actionName,
          reason: `low_confidence (${confidence} < ${MIN_CONFIDENCE_TO_GRADUATE})`,
          confidence,
          txSamples,
        })
        continue
      }
      if (!cluster.disc.length) {
        skipped.push({ action: cluster.actionName, reason: 'missing_discriminator', confidence, txSamples })
        continue
      }

      const mintsObserved = [...new Set([...(existing?.mintsObserved ?? []), ...cluster.mints])].slice(0, 8)
      const cpiPrograms = [...new Set(cluster.cpiProvenance.map((p) => p.programId))]
      const { requiresPool, requiresMint, requiresAmount } = inferSemanticRequirements(
        cluster.actionSlug,
        cluster.accounts,
        mintsObserved,
        cluster.isComposite,
      )
      const summary = buildCompliantSummary(programSlug, cluster.actionSlug, cluster.isComposite)
      const priceMicroUsdc = inferPriceMicroUsdc(cluster.actionSlug, cluster.accounts.length, cluster.isComposite)
      const id = makeEndpointId(programSlug, cluster.actionSlug)
      const mcpToolName = makeMcpToolName(programSlug, cluster.actionSlug)
      const { inputSchema, outputSchema, inputExample, outputExample } = buildSchemasAndExamples({
        programId,
        programSlug,
        actionSlug: cluster.actionSlug,
        actionName: cluster.actionName,
        requiresPool,
        requiresMint,
        requiresAmount,
        mintsObserved,
        isComposite: cluster.isComposite,
        cpiPrograms,
      })

      const description = cluster.isComposite
        ? `Auto-spawned multi-program Composer x402 endpoint for ${programSlug} (${programId}) chaining CPIs across ${cluster.cpiProvenance.map((p) => p.programSlug).join(' -> ')}. Builds and simulates an unsigned atomic Solana transaction via lp-zap v4 and Holosol RPC (0 SOL gas via x402 USDC).`
        : `Auto-spawned Composer x402 endpoint for ${programSlug} (${programId}) instruction ${cluster.actionName}. Builds and simulates an unsigned atomic Solana transaction via lp-zap v4 and Holosol RPC (0 SOL gas via x402 USDC).`

      const tags = [
        'dynamic',
        'composer',
        programSlug,
        ...(cluster.isComposite ? ['composite', 'cpi-chain'] : ['solana']),
      ]

      const record: SpawnedX402EndpointRecord = {
        key,
        id,
        path: `/api/x402/d/${programSlug}/${cluster.actionSlug}`,
        aliasPath: `/api/x402/discovered/${programSlug}/${cluster.actionSlug}`,
        method: 'POST',
        programId,
        programSlug,
        actionSlug: cluster.actionSlug,
        actionName: cluster.actionName,
        aliases: [...new Set([...(existing?.aliases ?? []), ...cluster.aliases])].slice(0, 12),
        discriminator: cluster.disc,
        discriminatorHex: Buffer.from(cluster.disc).toString('hex'),
        accountSignature: cluster.accountSignature,
        accounts: cluster.accounts.length ? cluster.accounts : existing?.accounts ?? [],
        defaultArgsHex: cluster.defaultArgsHex || existing?.defaultArgsHex || '',
        source,
        hasVerifiedIdl,
        txSamples,
        sampleSignatures: [...mergedSigs].slice(0, 8),
        confidence,
        priceMicroUsdc,
        priceUsd: formatUsdPrice(priceMicroUsdc),
        summary,
        description,
        tags,
        mcpToolName,
        inputSchema,
        outputSchema,
        inputExample,
        outputExample,
        requiresPool,
        requiresMint,
        requiresAmount,
        isComposite: cluster.isComposite,
        cpiPrograms,
        cpiProvenance: cluster.cpiProvenance,
        mintsObserved,
        callsServed: existing?.callsServed ?? 0,
        settled: existing?.settled ?? 0,
        revenueUsdcMicro: existing?.revenueUsdcMicro ?? 0,
        probeHits: existing?.probeHits ?? 0,
        sticky: Boolean(
          existing?.sticky ||
            (existing?.callsServed ?? 0) > 0 ||
            (existing?.settled ?? 0) > 0 ||
            (existing?.revenueUsdcMicro ?? 0) > 0 ||
            (existing?.probeHits ?? 0) > 0,
        ),
        status: 'active',
        dormantAt: null,
        lastHitAt: existing?.lastHitAt ?? existing?.lastCalledAt ?? null,
        spawnedAt: existing?.spawnedAt ?? nowIso,
        updatedAt: nowIso,
        lastSeenAt: nowIso,
        lastCalledAt: existing?.lastCalledAt ?? null,
      }

      // Final fail-closed validation against paywall.ts + pay v0.30.0 + <=12 KiB PAYMENT-REQUIRED
      const spec = this.toEndpointSpec(record)
      const specIssues = validateEndpointSpec(spec, this.publicOrigin)
      if (specIssues.length > 0) {
        skipped.push({
          action: cluster.actionName,
          reason: `spec_validation_failed: ${specIssues.map((i) => `${i.field}:${i.message}`).join('; ')}`,
          confidence,
          txSamples,
        })
        continue
      }

      // Uncapped immediate graduation (also auto-resurrects if previously dormant)!
      const wasActive = this.records.has(key)
      this.dormantRecords.delete(key)
      this.records.set(key, record)
      this.upsertRecordSqlite(record)
      if (wasActive) updated.push(record)
      else graduated.push(record)
    }

    const pruneRes = this.pruneUnusedEndpoints({ persist: false })

    if (
      opts?.persist !== false &&
      (graduated.length > 0 || updated.length > 0 || pruneRes.prunedCount > 0)
    ) {
      this.saveToDisk()
    }
    if (graduated.length > 0 && opts?.notifyOrigin !== false) {
      const origin = typeof opts?.notifyOrigin === 'string' ? opts.notifyOrigin : this.publicOrigin
      // Fire-and-forget fail-open notification when newly graduated endpoints appear
      void this.notifyDiscoveryRefresh(origin).catch(() => {})
    }

    return {
      programId,
      programSlug,
      accepted: true,
      graduated,
      updated,
      skipped,
      activeCount: this.records.size,
      prunedKeys: pruneRes.prunedKeys,
      prunedUnusedCount: this.prunedUnusedCount,
      lastPrunedAt: this.lastPrunedAt,
    }
  }

  /**
   * Executes a single materialized dynamic x402 endpoint: validates inputs,
   * constructs the grouped atomic Solana transaction (via lp-zap v4 when enabled),
   * and simulates it invisibly through Holosol RPC.
   */
  public async executeEndpoint(
    record: SpawnedX402EndpointRecord,
    body: Record<string, unknown>,
    runtimeOpts?: {
      rpcUrl?: string
      rpcFetch?: typeof fetch
      composerProgramId?: string
      persist?: boolean
      payment?: X402HandlerContext['payment']
    },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!isPlainObject(body)) {
      return { status: 400, body: { ok: false, error: 'Request body must be a JSON object', code: 'invalid_body' } }
    }
    if (hasForbiddenProtoKey(body)) {
      return { status: 400, body: { ok: false, error: 'Forbidden property key in request body', code: 'invalid_body' } }
    }

    const walletRaw = typeof body.wallet === 'string' ? body.wallet.trim() : typeof body.payer === 'string' ? body.payer.trim() : ''
    if (!validPublicKey(walletRaw)) {
      return {
        status: 400,
        body: { ok: false, error: 'wallet (or payer) must be a valid base58 Solana public key', code: 'invalid_wallet' },
      }
    }

    const poolRaw = typeof body.pool === 'string' ? body.pool.trim() : ''
    if (poolRaw && !validPublicKey(poolRaw)) {
      return { status: 400, body: { ok: false, error: 'pool must be a valid base58 Solana public key', code: 'invalid_pool' } }
    }
    if (record.requiresPool && !poolRaw && !isPlainObject(body.accounts)) {
      return { status: 400, body: { ok: false, error: 'pool is required for this endpoint', code: 'missing_pool' } }
    }

    const mintRaw = typeof body.mint === 'string' ? body.mint.trim() : ''
    if (mintRaw && !validPublicKey(mintRaw)) {
      return { status: 400, body: { ok: false, error: 'mint must be a valid base58 Solana public key', code: 'invalid_mint' } }
    }
    if (record.requiresMint && !mintRaw && !record.mintsObserved[0] && !isPlainObject(body.accounts)) {
      return { status: 400, body: { ok: false, error: 'mint is required for this endpoint', code: 'missing_mint' } }
    }

    let amountBig: bigint | null = null
    if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
      const s = String(body.amount).trim()
      if (!/^[0-9]{1,20}$/.test(s)) {
        return { status: 400, body: { ok: false, error: 'amount must be a non-negative integer string', code: 'invalid_amount' } }
      }
      const parsed = BigInt(s)
      if (parsed < 0n || parsed > 18_446_744_073_709_551_615n) {
        return { status: 400, body: { ok: false, error: 'amount exceeds u64 bounds', code: 'invalid_amount' } }
      }
      amountBig = parsed
    } else if (record.requiresAmount && body.argsHex === undefined) {
      return { status: 400, body: { ok: false, error: 'amount is required for this endpoint', code: 'missing_amount' } }
    }

    let argsBuf: Buffer
    if (body.argsHex !== undefined) {
      if (typeof body.argsHex !== 'string' || !/^([0-9a-f]{2})*$/i.test(body.argsHex) || body.argsHex.length > 2048) {
        return { status: 400, body: { ok: false, error: 'argsHex must be valid even-length hex <= 1024 bytes', code: 'invalid_args' } }
      }
      argsBuf = Buffer.from(body.argsHex, 'hex')
    } else if (amountBig !== null) {
      argsBuf = Buffer.alloc(8)
      argsBuf.writeBigUInt64LE(amountBig, 0)
    } else if (record.defaultArgsHex && /^([0-9a-f]{2})*$/i.test(record.defaultArgsHex)) {
      argsBuf = Buffer.from(record.defaultArgsHex, 'hex')
    } else {
      argsBuf = Buffer.alloc(0)
    }

    const userAccounts: Record<string, string> = {}
    if (body.accounts !== undefined) {
      if (!isPlainObject(body.accounts)) {
        return { status: 400, body: { ok: false, error: 'accounts must be an object mapping account names to base58 pubkeys', code: 'invalid_accounts' } }
      }
      const entries = Object.entries(body.accounts)
      if (entries.length > 48) {
        return { status: 400, body: { ok: false, error: 'accounts exceeds maximum of 48 entries', code: 'invalid_accounts' } }
      }
      for (const [k, v] of entries) {
        if (typeof v !== 'string' || !validPublicKey(v.trim())) {
          return { status: 400, body: { ok: false, error: `Invalid pubkey for account ${k}`, code: 'invalid_accounts' } }
        }
        userAccounts[k] = v.trim()
        userAccounts[normalizeActionBase(k)] = v.trim()
      }
    }

    let computeUnitLimit = record.isComposite ? 600_000 : 400_000
    if (body.computeUnitLimit !== undefined) {
      const cu = Number(body.computeUnitLimit)
      if (!Number.isInteger(cu) || cu < 50_000 || cu > 1_400_000) {
        return { status: 400, body: { ok: false, error: 'computeUnitLimit must be an integer between 50000 and 1400000', code: 'invalid_cu' } }
      }
      computeUnitLimit = cu
    }

    const composerProgramId = runtimeOpts?.composerProgramId ?? this.composerProgramId
    if (record.programId === composerProgramId || record.programId === LP_ZAP_DECLARED_PROGRAM_ID) {
      return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed', code: 'self_compose_disallowed' } }
    }

    const payer = new PublicKey(walletRaw)
    const targetMint = mintRaw || record.mintsObserved[0] || SAMPLE_MINT
    const targetPool = poolRaw || SAMPLE_POOL

    // Resolve accounts cleanly in template order
    const keys: Array<{ pubkey: PublicKey; isSigner: boolean; isWritable: boolean; name: string }> = []
    const templates = record.accounts.length > 0
      ? record.accounts
      : [
          { name: 'wallet', signer: true, writable: true, role: 'wallet' as const },
          ...(record.requiresPool ? [{ name: 'pool', signer: false, writable: true, role: 'pool' as const }] : []),
          ...(record.requiresMint ? [{ name: 'mint', signer: false, writable: false, role: 'mint' as const }] : []),
        ]

    for (const tmpl of templates.slice(0, 48)) {
      const override = userAccounts[tmpl.name] ?? userAccounts[normalizeActionBase(tmpl.name)]
      let resolved: string | undefined = override ?? tmpl.constantAddress
      if (!resolved) {
        if (tmpl.role === 'wallet' || tmpl.signer) resolved = walletRaw
        else if (tmpl.role === 'pool') resolved = targetPool
        else if (tmpl.role === 'mint') resolved = targetMint
        else if (tmpl.role === 'program') resolved = '11111111111111111111111111111111'
        else resolved = poolRaw || mintRaw || walletRaw
      }
      if (!validPublicKey(resolved)) continue
      keys.push({
        name: tmpl.name,
        pubkey: new PublicKey(resolved),
        isSigner: resolved === walletRaw ? tmpl.signer : false,
        isWritable: tmpl.writable,
      })
    }

    // Ensure at least payer is present
    if (!keys.length) {
      keys.push({ name: 'wallet', pubkey: payer, isSigner: true, isWritable: true })
    }

    const primaryIx = new TransactionInstruction({
      programId: new PublicKey(record.programId),
      keys: keys.map((k) => ({ pubkey: k.pubkey, isSigner: k.isSigner, isWritable: k.isWritable })),
      data: Buffer.concat([Buffer.from(record.discriminator), argsBuf]),
    })

    const wantCompose = body.compose !== false
    let finalInstructions: TransactionInstruction[] = [primaryIx]
    let composed = false
    if (wantCompose && validPublicKey(composerProgramId)) {
      try {
        const composeIx = await buildComposeInstruction(new PublicKey(composerProgramId), payer, [primaryIx])
        finalInstructions = [composeIx]
        composed = true
      } catch {
        // Fallback to direct unsigned instruction if step exceeds compose limits
        finalInstructions = [primaryIx]
        composed = false
      }
    }

    const rpcUrl = runtimeOpts?.rpcUrl ?? this.rpcUrl ?? DEFAULT_HOLOSOL_RPC_URL
    const fetcher = runtimeOpts?.rpcFetch ?? this.rpcFetch

    const rpcCall = async (method: string, params: unknown[]): Promise<any> => {
      const resp = await fetcher(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!resp.ok) throw new Error(`RPC HTTP ${resp.status}`)
      const json = (await resp.json()) as any
      if (json?.error) throw new Error(typeof json.error?.message === 'string' ? json.error.message : 'RPC error')
      return json?.result
    }

    try {
      const bhRes = await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])
      const bhVal = bhRes?.value ?? bhRes
      if (!bhVal?.blockhash || typeof bhVal.blockhash !== 'string') {
        throw new Error('Could not obtain fresh blockhash')
      }
      const blockhash = bhVal.blockhash
      const lastValidBlockHeight = Number(bhVal.lastValidBlockHeight ?? 0)

      const allIxs = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
        ...finalInstructions,
      ]
      const msg = new TransactionMessage({
        payerKey: payer,
        recentBlockhash: blockhash,
        instructions: allIxs,
      }).compileToV0Message()
      const tx = new VersionedTransaction(msg)
      const raw = Buffer.from(tx.serialize())
      const txBase64 = raw.toString('base64')

      const shouldSim = body.simulate !== false
      let simulation = { ok: true, err: null as unknown, logs: [] as string[], unitsConsumed: null as number | null }
      if (shouldSim) {
        const simRes = await rpcCall('simulateTransaction', [
          txBase64,
          { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
        ])
        const simVal = simRes?.value ?? {}
        simulation = {
          ok: simVal.err === null || simVal.err === undefined,
          err: simVal.err ?? null,
          logs: Array.isArray(simVal.logs) ? simVal.logs.slice(0, 64).map(String) : [],
          unitsConsumed: typeof simVal.unitsConsumed === 'number' ? simVal.unitsConsumed : null,
        }
      }

      const nowMs = this.now()
      const hitIso = new Date(nowMs).toISOString()
      record.callsServed += 1
      record.sticky = true
      record.status = 'active'
      record.dormantAt = null
      record.lastHitAt = hitIso
      record.lastCalledAt = hitIso
      record.lastSeenAt = hitIso
      record.updatedAt = hitIso
      if (runtimeOpts?.payment) {
        const authKind = runtimeOpts.payment.authKind
        if (authKind === 'x402' || authKind === 'holosol-session') {
          record.settled = (record.settled ?? 0) + 1
          const amt = Number(runtimeOpts.payment.amount ?? record.priceMicroUsdc)
          record.revenueUsdcMicro =
            (record.revenueUsdcMicro ?? 0) + (Number.isFinite(amt) && amt > 0 ? Math.floor(amt) : record.priceMicroUsdc)
        }
      }
      this.upsertRecordSqlite(record)
      if (runtimeOpts?.persist !== false) {
        this.saveToDisk()
      }

      const accountsUsed = keys.map((k) => ({
        name: k.name,
        pubkey: k.pubkey.toBase58(),
        signer: k.isSigner,
        writable: k.isWritable,
      }))

      return {
        status: 200,
        body: {
          ok: true,
          endpoint: record.path,
          programId: record.programId,
          programSlug: record.programSlug,
          actionSlug: record.actionSlug,
          actionName: record.actionName,
          source: record.source,
          confidence: record.confidence,
          isComposite: record.isComposite,
          cpiPrograms: record.cpiPrograms,
          cpiProvenance: record.cpiProvenance,
          simOk: simulation.ok,
          blockhash,
          lastValidBlockHeight,
          builtAtMs: nowMs,
          expiresAtMs: nowMs + 60_000,
          txBase64,
          bytes: raw.length,
          composed,
          composerProgramId: composed ? composerProgramId : null,
          composerFeeBps: composed ? Number(FEE_BPS) : 0,
          composerFeeRecipient: composed ? FEE_RECIPIENT_STR : null,
          accountsUsed,
          holosolRpcHandled: true,
          unsigned: true,
          signers: [walletRaw],
          simulation,
        },
      }
    } catch (err) {
      return {
        status: 502,
        body: {
          ok: false,
          error: sanitizePublicText(err, 'Upstream Solana RPC simulation failed'),
          code: 'rpc_simulation_error',
          holosolRpcHandled: true,
        },
      }
    }
  }

  public toEndpointSpec(
    record: SpawnedX402EndpointRecord,
    runtimeDeps?: Pick<DynamicSpawnerDeps, 'rpcUrl' | 'rpcFetch' | 'composerProgramId'>,
  ): X402EndpointSpec {
    return {
      id: record.id,
      path: record.path,
      method: 'POST',
      priceUsdcMicro: record.priceMicroUsdc,
      summary: record.summary,
      description: record.description,
      tags: [...record.tags],
      inputExample: { ...record.inputExample },
      outputExample: { ...record.outputExample },
      inputSchema: record.inputSchema,
      outputSchema: record.outputSchema,
      handler: async (body, ctx) => {
        const services = isPlainObject(ctx?.services) ? ctx.services : {}
        return await this.executeEndpoint(record, body, {
          rpcUrl:
            runtimeDeps?.rpcUrl ??
            (typeof services.rpcUrl === 'string' ? services.rpcUrl : undefined) ??
            this.rpcUrl,
          rpcFetch:
            runtimeDeps?.rpcFetch ??
            (typeof services.rpcFetch === 'function' ? (services.rpcFetch as typeof fetch) : undefined) ??
            this.rpcFetch,
          composerProgramId:
            runtimeDeps?.composerProgramId ??
            (typeof services.composerProgramId === 'string' ? services.composerProgramId : undefined) ??
            this.composerProgramId,
          payment: ctx?.payment,
        })
      },
    }
  }

  public getCatalogEntries(
    runtimeDeps?: Pick<DynamicSpawnerDeps, 'rpcUrl' | 'rpcFetch' | 'composerProgramId'>,
  ): DynamicX402CatalogEntry[] {
    return this.listRecords().map((rec) => {
      const spec = this.toEndpointSpec(rec, runtimeDeps)
      return {
        id: rec.id,
        path: rec.path,
        aliasPath: rec.aliasPath,
        method: 'POST',
        summary: rec.summary,
        description: rec.description,
        priceMicroUsdc: rec.priceMicroUsdc,
        priceUsdcMicro: rec.priceMicroUsdc,
        priceUsd: rec.priceUsd,
        tags: [...rec.tags],
        inputSchema: rec.inputSchema,
        outputSchema: rec.outputSchema,
        inputExample: rec.inputExample,
        outputExample: rec.outputExample,
        mcpToolName: rec.mcpToolName,
        programId: rec.programId,
        programSlug: rec.programSlug,
        actionSlug: rec.actionSlug,
        source: rec.source,
        txSamples: rec.txSamples,
        confidence: rec.confidence,
        callsServed: rec.callsServed,
        settled: rec.settled ?? 0,
        revenueUsdcMicro: rec.revenueUsdcMicro ?? 0,
        probeHits: rec.probeHits ?? 0,
        sticky: Boolean(rec.sticky),
        status: rec.status ?? 'active',
        lastHitAt: rec.lastHitAt ?? rec.lastCalledAt ?? null,
        spawnedAt: rec.spawnedAt,
        isComposite: rec.isComposite,
        cpiPrograms: [...rec.cpiPrograms],
        cpiProvenance: rec.cpiProvenance.map((p) => ({ ...p })),
        handler: spec.handler,
      }
    })
  }

  /**
   * Builds a per-group Discoverability++ manifest card for
   * `GET /api/x402/d/:programSlug/:actionSlug` (and `/discovered/:programSlug/:actionSlug`).
   */
  public buildManifestCard(record: SpawnedX402EndpointRecord, originOverride?: string): Record<string, unknown> {
    const origin = normalizeOrigin(originOverride ?? this.publicOrigin)
    const spec = this.toEndpointSpec(record)
    const challenge = buildPaymentRequiredChallenge(spec, { publicOrigin: origin })
    const operationId = `dynamic_${record.programSlug}_${record.actionSlug}`.replace(/[^a-zA-Z0-9]+/g, '_')

    return {
      ok: true,
      id: record.id,
      path: record.path,
      aliasPath: record.aliasPath,
      url: `${origin}${record.path}`,
      method: 'POST',
      summary: record.summary,
      description: record.description,
      programId: record.programId,
      programSlug: record.programSlug,
      actionSlug: record.actionSlug,
      actionName: record.actionName,
      source: record.source,
      txSamples: record.txSamples,
      confidence: record.confidence,
      callsServed: record.callsServed,
      spawnedAt: record.spawnedAt,
      isComposite: record.isComposite,
      cpiPrograms: record.cpiPrograms,
      cpiProvenance: record.cpiProvenance,
      pricing: {
        priceMicroUsdc: record.priceMicroUsdc,
        priceUsd: record.priceUsd,
        asset: SOLANA_USDC_MINT,
        network: SOLANA_MAINNET_CAIP2,
        payTo: FTL_PAY_TO_OWNER,
        payToAta: FTL_PAY_TO_USDC_ATA,
        gasCostSol: 0,
        facilitators: PINNED_FACILITATORS.map((f) => ({
          id: f.id,
          name: f.name,
          url: f.url,
          feePayer: f.feePayer,
        })),
      },
      x402: {
        x402Version: 2,
        paymentRequiredHeaderBytes: challenge.headerBytes,
        maxHeaderBytes: PAYMENT_REQUIRED_HEADER_MAX_BYTES,
        bazaar: challenge.paymentRequired.extensions.bazaar,
      },
      mcp: {
        toolName: record.mcpToolName,
        endpoint: `${origin}/mcp`,
        inputSchema: record.inputSchema,
      },
      openapiFragment: {
        openapi: '3.1.0',
        paths: {
          [record.path]: {
            post: {
              operationId,
              summary: record.summary,
              description: record.description,
              tags: record.tags,
              'x-payment-info': {
                x402Version: 2,
                priceMicroUsdc: record.priceMicroUsdc,
                priceUsd: record.priceUsd,
                network: SOLANA_MAINNET_CAIP2,
                asset: SOLANA_USDC_MINT,
                gasCostSol: 0,
              },
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: record.inputSchema,
                    example: record.inputExample,
                  },
                },
              },
              responses: {
                '200': {
                  description: 'Simulated unsigned atomic Solana transaction',
                  content: {
                    'application/json': {
                      schema: record.outputSchema,
                      example: record.outputExample,
                    },
                  },
                },
                '402': {
                  description: 'x402 v2 Payment Required',
                },
              },
            },
          },
        },
      },
      discovery: {
        x402: `${origin}/.well-known/x402.json`,
        openapi: `${origin}/openapi.json`,
        swagger: `${origin}/swagger.json`,
        mcp: `${origin}/.well-known/mcp.json`,
        agentCard: `${origin}/.well-known/agent-card.json`,
        llmsTxt: `${origin}/llms.txt`,
      },
    }
  }

  /**
   * Rate-limited (max 1 call/hr per origin), fail-open x402scan refresh ping.
   * Automatically disabled when `FTL_DISABLE_X402SCAN_PING=1`.
   */
  public async notifyDiscoveryRefresh(
    originInput?: string,
    opts?: { fetch?: typeof fetch; disablePing?: boolean; force?: boolean },
  ): Promise<DiscoveryRefreshResult> {
    const origin = normalizeOrigin(originInput ?? this.publicOrigin)
    if (
      opts?.disablePing ||
      this.disableDiscoveryPing ||
      process.env.FTL_DISABLE_X402SCAN_PING === '1'
    ) {
      return { attempted: false, ok: false, origin, skippedReason: 'disabled_by_env' }
    }

    const nowMs = this.now()
    const last = this.lastDiscoveryRefreshByOrigin.get(origin) ?? 0
    if (!opts?.force && last > 0 && nowMs - last < this.refreshCooldownMs) {
      return {
        attempted: false,
        ok: false,
        origin,
        skippedReason: 'rate_limited',
        nextAllowedAt: new Date(last + this.refreshCooldownMs).toISOString(),
      }
    }

    this.lastDiscoveryRefreshByOrigin.set(origin, nowMs)
    const fetcher = opts?.fetch ?? this.outerFetch
    try {
      const resp = await fetcher(this.x402ScanRegisterUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: { origin }, origin }),
        signal: AbortSignal.timeout(8_000),
      })
      return {
        attempted: true,
        ok: resp.ok,
        origin,
        status: resp.status,
        nextAllowedAt: new Date(nowMs + this.refreshCooldownMs).toISOString(),
      }
    } catch {
      return {
        attempted: true,
        ok: false,
        origin,
        skippedReason: 'network_error_fail_open',
        nextAllowedAt: new Date(nowMs + this.refreshCooldownMs).toISOString(),
      }
    }
  }

  /**
   * Opportunistic bounded sweep over FTL's live LP firehose programs + 37 DEX programs.
   * Idempotent, rate-limited, and fail-open on individual program errors.
   */
  public async runOpportunisticSweep(
    deps: DynamicSpawnerDeps & {
      programs?: string[]
      maxPrograms?: number
      sampleLimit?: number
      force?: boolean
    } = {},
  ): Promise<SweepResult> {
    const nowMs = this.now()
    const cooldown = deps.sweepCooldownMs ?? this.sweepCooldownMs
    if (!deps.force && this.lastSweepAt > 0 && nowMs - this.lastSweepAt < cooldown) {
      return {
        ok: false,
        rateLimited: true,
        nextAllowedAt: new Date(this.lastSweepAt + cooldown).toISOString(),
        scannedPrograms: [],
        graduatedCount: 0,
        updatedCount: 0,
        activeCount: this.records.size,
        prunedCount: 0,
        prunedUnusedCount: this.prunedUnusedCount,
        lastPrunedAt: this.lastPrunedAt,
        errors: [],
      }
    }
    this.lastSweepAt = nowMs

    const maxPrograms = Math.max(
      1,
      Math.min(37, Math.floor(Number(deps.maxPrograms ?? MAX_SWEEP_PROGRAMS_PER_RUN))),
    )
    const sampleLimit = Math.max(3, Math.min(20, Math.floor(Number(deps.sampleLimit ?? 8))))

    const candidateSet = new Set<string>()
    const addCandidate = (pid: string) => {
      if (candidateSet.size >= maxPrograms) return
      const clean = String(pid ?? '').trim()
      if (!this.isDisallowedProgram(clean)) candidateSet.add(clean)
    }

    if (Array.isArray(deps.programs) && deps.programs.length > 0) {
      for (const p of deps.programs) addCandidate(p)
    } else {
      if (typeof deps.getFirehosePrograms === 'function') {
        try {
          const firehose = await deps.getFirehosePrograms(maxPrograms)
          for (const p of firehose ?? []) addCandidate(p)
        } catch {}
      }
      for (const p of SOLANA_DEX_PROGRAM_IDS) addCandidate(p)
    }

    let composer: DynamicSpawnerComposerBridge | undefined = deps.composer
    if (!composer) {
      const mod = await import('../solana/composer-service.ts')
      composer = mod.createComposerServiceHandler({
        rpcUrl: deps.rpcUrl ?? this.rpcUrl,
        fetch: deps.rpcFetch ?? this.rpcFetch,
        composerProgramId: deps.composerProgramId ?? this.composerProgramId,
      })
    }

    const scannedPrograms = [...candidateSet]
    const errors: Array<{ programId: string; error: string }> = []
    let graduatedCount = 0
    let updatedCount = 0

    // Bounded concurrency = 2 so live server is never saturated
    let cursor = 0
    const workerCount = Math.min(2, scannedPrograms.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < scannedPrograms.length) {
          const pid = scannedPrograms[cursor++]
          try {
            const learned = await composer.learnProgram(pid, sampleLimit)
            const idl = !learned.idl && composer.fetchIdl ? await composer.fetchIdl(pid).catch(() => null) : learned.idl
            const res = this.recordComposerDiscovery(
              { ...learned, address: learned.address ?? pid, ...(idl ? { idl } : {}) },
              { persist: false, notifyOrigin: false },
            )
            graduatedCount += res.graduated.length
            updatedCount += res.updated.length
          } catch (err) {
            errors.push({ programId: pid, error: sanitizePublicText(err, 'sweep_learn_failed') })
          }
        }
      }),
    )

    const prune = this.pruneUnusedEndpoints({ persist: false })

    if (graduatedCount > 0 || updatedCount > 0 || prune.prunedCount > 0) {
      this.saveToDisk()
    }

    let discoveryRefresh: DiscoveryRefreshResult | undefined
    if (graduatedCount > 0) {
      discoveryRefresh = await this.notifyDiscoveryRefresh(deps.publicOrigin ?? this.publicOrigin, {
        fetch: deps.fetch ?? this.outerFetch,
        disablePing: deps.disableDiscoveryPing,
      })
    }

    return {
      ok: true,
      scannedPrograms,
      graduatedCount,
      updatedCount,
      activeCount: this.records.size,
      prunedCount: prune.prunedCount,
      prunedUnusedCount: this.prunedUnusedCount,
      lastPrunedAt: this.lastPrunedAt,
      errors,
      ...(discoveryRefresh ? { discoveryRefresh } : {}),
    }
  }
}

// ---- Default Singleton & Public Module Exports ------------------------------

let defaultSpawner: DynamicX402Spawner | null = null
let defaultPaywall: X402Paywall | null = null

export function getDefaultDynamicSpawner(): DynamicX402Spawner {
  if (!defaultSpawner) {
    defaultSpawner = new DynamicX402Spawner()
  }
  return defaultSpawner
}

export function resetDefaultDynamicSpawner(options?: DynamicX402SpawnerOptions): DynamicX402Spawner {
  defaultSpawner = new DynamicX402Spawner(options)
  defaultPaywall = null
  return defaultSpawner
}

export function createDynamicX402Spawner(options?: DynamicX402SpawnerOptions): DynamicX402Spawner {
  return new DynamicX402Spawner(options)
}

export function recordComposerDiscovery(
  learnedProgramResult: ComposerLearnedResult,
  opts?: { spawner?: DynamicX402Spawner; persist?: boolean; notifyOrigin?: string | false },
): RecordDiscoveryResult {
  const spawner = opts?.spawner ?? getDefaultDynamicSpawner()
  return spawner.recordComposerDiscovery(learnedProgramResult, opts)
}

export function getDynamicX402CatalogEntries(
  deps?: Pick<DynamicSpawnerDeps, 'spawner' | 'rpcUrl' | 'rpcFetch' | 'composerProgramId'>,
): DynamicX402CatalogEntry[] {
  const spawner = deps?.spawner ?? getDefaultDynamicSpawner()
  return spawner.getCatalogEntries(deps)
}

export function getDynamicX402EndpointSpecs(
  deps?: Pick<DynamicSpawnerDeps, 'spawner' | 'rpcUrl' | 'rpcFetch' | 'composerProgramId'>,
): X402EndpointSpec[] {
  const spawner = deps?.spawner ?? getDefaultDynamicSpawner()
  return spawner.listRecords().map((r) => spawner.toEndpointSpec(r, deps))
}

export async function notifyDiscoveryRefresh(
  origin?: string,
  opts?: { spawner?: DynamicX402Spawner; fetch?: typeof fetch; disablePing?: boolean; force?: boolean },
): Promise<DiscoveryRefreshResult> {
  const spawner = opts?.spawner ?? getDefaultDynamicSpawner()
  return await spawner.notifyDiscoveryRefresh(origin, opts)
}

/**
 * Dispatches a dynamic MCP `tools/call` invocation by `mcpToolName` through
 * the x402 paywall (never bypassing payment unless fleet/session/x402 valid).
 */
export async function dispatchDynamicMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  reqHeaders: Record<string, string | string[] | undefined>,
  deps: DynamicSpawnerDeps = {},
): Promise<X402HttpResult | null> {
  const spawner = deps.spawner ?? getDefaultDynamicSpawner()
  const record = spawner.getRecordByMcpToolName(toolName) ?? spawner.rehydrateByMcpToolName(toolName)
  if (!record) return null
  spawner.recordEndpointProbe(record.key)
  const paywall =
    deps.paywall ??
    createX402Paywall({
      publicOrigin: deps.publicOrigin,
      fetch: deps.fetch,
      ...deps.paywallOptions,
    })
  const spec = spawner.toEndpointSpec(record, deps)
  return await paywall.handleRequest(spec, {
    method: 'POST',
    url: record.path,
    headers: normalizeHeaders(reqHeaders),
    rawBody: JSON.stringify(args ?? {}),
  })
}

/**
 * Primary route handler exported for `api.ts` and direct testing:
 * - `GET /api/x402/discovered`
 * - `GET|HEAD /api/x402/d/:programSlug/:actionSlug` (and `/api/x402/discovered/:programSlug/:actionSlug`)
 * - `POST /api/x402/d/:programSlug/:actionSlug` (and `/api/x402/discovered/:programSlug/:actionSlug`, plus `/s/:token/...`)
 * - `POST /api/x402/spawn/sweep`
 *
 * Returns `null` when the pathname does not belong to the dynamic spawner.
 * When `deps.res` is provided, also writes the HTTP response directly.
 */
const TRUSTED_DYNAMIC_HOSTS = new Set([
  'ftl.holosol.xyz',
  'ftl.lping.fun',
  'liquidityxyz.fun',
  'www.liquidityxyz.fun',
])

const discoveredJsonCache = new WeakMap<DynamicX402Spawner, Map<string, { at: number; count: number; json: string }>>()

function resolveDynamicOrigin(req: IncomingMessage | DynamicRouteRequestLike, fallbackOrigin: string): string {
  const headers = (req as any)?.headers ?? {}
  const xfh = headers['x-forwarded-host']
  const host = headers.host
  const raw = (Array.isArray(xfh) ? xfh[0] : xfh) ?? (Array.isArray(host) ? host[0] : host) ?? ''
  const cleaned = String(raw).split(',')[0].trim().toLowerCase().replace(/:\d+$/, '')
  if (cleaned && TRUSTED_DYNAMIC_HOSTS.has(cleaned)) return `https://${cleaned}`
  return fallbackOrigin
}

export async function handleDynamicX402Route(
  req: IncomingMessage | DynamicRouteRequestLike,
  urlInput: URL | string,
  deps: DynamicSpawnerDeps = {},
): Promise<DynamicRouteResponse | null> {
  const spawner = deps.spawner ?? getDefaultDynamicSpawner()
  const origin = resolveDynamicOrigin(req, normalizeOrigin(deps.publicOrigin))
  const url = typeof urlInput === 'string' ? new URL(urlInput, origin) : urlInput
  const method = String(req.method ?? 'GET').toUpperCase()
  const rawPath = url.pathname.replace(/\/+$/, '') || '/'
  const { normalizedPath } = extractSessionFromPath(rawPath)
  const cleanPath = normalizedPath.replace(/\/+$/, '') || '/'
  const headers = normalizeHeaders(req.headers)
  const discoveryHeaders = buildDiscoveryHeaders(origin)

  const emit = (response: DynamicRouteResponse): DynamicRouteResponse => {
    if (deps.res) {
      if (response.status === 204) {
        deps.res.writeHead(204, response.headers).end()
      } else if (typeof response.body === 'string') {
        deps.res.writeHead(response.status, response.headers).end(response.body)
      } else {
        deps.res.writeHead(response.status, response.headers).end(JSON.stringify(response.body))
      }
    }
    return response
  }

  // 1. Free read catalog: GET /api/x402/discovered
  if ((method === 'GET' || method === 'HEAD') && cleanPath === '/api/x402/discovered') {
    const records = spawner.listRecords()
    if (deps.res) {
      let byOrigin = discoveredJsonCache.get(spawner)
      if (!byOrigin) {
        byOrigin = new Map()
        discoveredJsonCache.set(spawner, byOrigin)
      }
      const now = Date.now()
      const hit = byOrigin.get(origin)
      let cachedJson: string
      if (hit && hit.count === records.length && now - hit.at < 15_000) {
        cachedJson = hit.json
      } else {
        const usageStats = spawner.getUsageStats()
        cachedJson = JSON.stringify({
          ok: true,
          uncapped: true,
          count: records.length,
          activeCount: usageStats.activeCount,
          dormantCount: usageStats.dormantCount,
          stickyCount: usageStats.stickyCount,
          rehydratedCount: usageStats.rehydratedCount,
          resurrectedCount: usageStats.resurrectedCount,
          prunedUnusedCount: usageStats.prunedUnusedCount,
          lastPrunedAt: usageStats.lastPrunedAt,
          idlePruneMs: usageStats.idlePruneMs,
          recentHitWindowMs: usageStats.recentHitWindowMs,
          origin,
          endpoints: records.map((r) => ({
            id: r.id,
            path: r.path,
            aliasPath: r.aliasPath,
            method: r.method,
            programId: r.programId,
            programSlug: r.programSlug,
            actionSlug: r.actionSlug,
            actionName: r.actionName,
            source: r.source,
            txSamples: r.txSamples,
            confidence: r.confidence,
            priceMicroUsdc: r.priceMicroUsdc,
            priceUsd: r.priceUsd,
            summary: r.summary,
            mcpToolName: r.mcpToolName,
            isComposite: r.isComposite,
            cpiPrograms: r.cpiPrograms,
            cpiProvenance: r.cpiProvenance,
            callsServed: r.callsServed,
            settled: r.settled ?? 0,
            revenueUsdcMicro: r.revenueUsdcMicro ?? 0,
            probeHits: r.probeHits ?? 0,
            sticky: Boolean(r.sticky),
            status: r.status ?? 'active',
            lastHitAt: r.lastHitAt ?? r.lastCalledAt ?? null,
            spawnedAt: r.spawnedAt,
          })),
        })
        byOrigin.set(origin, { at: now, count: records.length, json: cachedJson })
      }
      return emit({
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=15, stale-while-revalidate=30',
          'x-content-type-options': 'nosniff',
          ...discoveryHeaders,
        },
        body: method === 'HEAD' ? '' : cachedJson,
      })
    }
    const usageStats = spawner.getUsageStats()
    const body = {
      ok: true,
      uncapped: true,
      count: records.length,
      activeCount: usageStats.activeCount,
      dormantCount: usageStats.dormantCount,
      stickyCount: usageStats.stickyCount,
      rehydratedCount: usageStats.rehydratedCount,
      resurrectedCount: usageStats.resurrectedCount,
      prunedUnusedCount: usageStats.prunedUnusedCount,
      lastPrunedAt: usageStats.lastPrunedAt,
      idlePruneMs: usageStats.idlePruneMs,
      recentHitWindowMs: usageStats.recentHitWindowMs,
      origin,
      endpoints: records.map((r) => ({
        id: r.id,
        path: r.path,
        aliasPath: r.aliasPath,
        method: r.method,
        programId: r.programId,
        programSlug: r.programSlug,
        actionSlug: r.actionSlug,
        actionName: r.actionName,
        source: r.source,
        txSamples: r.txSamples,
        confidence: r.confidence,
        priceMicroUsdc: r.priceMicroUsdc,
        priceUsd: r.priceUsd,
        summary: r.summary,
        mcpToolName: r.mcpToolName,
        isComposite: r.isComposite,
        cpiPrograms: r.cpiPrograms,
        cpiProvenance: r.cpiProvenance,
        callsServed: r.callsServed,
        settled: r.settled ?? 0,
        revenueUsdcMicro: r.revenueUsdcMicro ?? 0,
        probeHits: r.probeHits ?? 0,
        sticky: Boolean(r.sticky),
        status: r.status ?? 'active',
        lastHitAt: r.lastHitAt ?? r.lastCalledAt ?? null,
        spawnedAt: r.spawnedAt,
      })),
    }
    return emit({
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...discoveryHeaders,
      },
      body: method === 'HEAD' ? '' : body,
    })
  }

  // 2. Opportunistic sweep: POST /api/x402/spawn/sweep
  if (method === 'POST' && cleanPath === '/api/x402/spawn/sweep') {
    const expectedToken = spawnAdminToken(deps)
    if (!expectedToken) {
      return emit({
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: { ok: false, error: 'Sweep is disabled', code: 'sweep_disabled' },
      })
    }
    const authRaw = headers['authorization']
    const auth = (Array.isArray(authRaw) ? authRaw[0] : authRaw) ?? ''
    const fleetRaw = headers['x-holosol-fleet-token']
    const fleet = (Array.isArray(fleetRaw) ? fleetRaw[0] : fleetRaw) ?? ''
    const presented = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : String(fleet).trim()
    if (!spawnTokenMatches(presented, expectedToken)) {
      return emit({
        status: 401,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'www-authenticate': 'Bearer',
        },
        body: { ok: false, error: 'Unauthorized', code: 'unauthorized' },
      })
    }
    let parsedBody: Record<string, unknown> = {}
    try {
      const raw = await readRequestRawBody(req)
      if (raw.trim()) {
        const j = JSON.parse(raw)
        if (!isPlainObject(j) || hasForbiddenProtoKey(j)) {
          return emit({
            status: 400,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            body: { ok: false, error: 'Invalid JSON body', code: 'invalid_body' },
          })
        }
        parsedBody = j
      }
    } catch {
      return emit({
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: { ok: false, error: 'Malformed JSON body', code: 'invalid_json' },
      })
    }

    const programs = Array.isArray(parsedBody.programs)
      ? parsedBody.programs.filter((p): p is string => typeof p === 'string').slice(0, 37)
      : undefined
    const maxPrograms =
      parsedBody.maxPrograms !== undefined ? Number(parsedBody.maxPrograms) : undefined
    const sampleLimit =
      parsedBody.sampleLimit !== undefined ? Number(parsedBody.sampleLimit) : undefined

    const sweep = await spawner.runOpportunisticSweep({
      ...deps,
      programs,
      maxPrograms: Number.isFinite(maxPrograms) ? maxPrograms : undefined,
      sampleLimit: Number.isFinite(sampleLimit) ? sampleLimit : undefined,
    })

    if (sweep.rateLimited) {
      return emit({
        status: 429,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': String(Math.max(1, Math.ceil((deps.sweepCooldownMs ?? DEFAULT_SWEEP_COOLDOWN_MS) / 1000))),
        },
        body: sweep as unknown as Record<string, unknown>,
      })
    }

    return emit({
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...discoveryHeaders,
      },
      body: sweep as unknown as Record<string, unknown>,
    })
  }

  // 3. Dynamic specialized x402 routes:
  //    /api/x402/d/:programSlug/:actionSlug
  //    /api/x402/discovered/:programSlug/:actionSlug
  const match = cleanPath.match(/^\/api\/x402\/(?:d|discovered)\/([^/]+)\/([^/]+)$/)
  if (!match) return null

  const programSlug = decodeURIComponent(match[1])
  const actionSlug = decodeURIComponent(match[2])
  if (!SLUG_REGEX.test(programSlug) || !SLUG_REGEX.test(actionSlug)) {
    return emit({
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      body: { ok: false, error: 'Invalid dynamic endpoint slug', code: 'invalid_slug' },
    })
  }

  const record = spawner.getRecord(programSlug, actionSlug) ?? spawner.rehydrateRecord(programSlug, actionSlug)
  if (!record) {
    return emit({
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      body: { ok: false, error: `Dynamic x402 endpoint ${programSlug}/${actionSlug} not found`, code: 'not_found' },
    })
  }

  // Any hit (GET manifest, x402scan discovery, 402 probe, or 200 execution) makes the endpoint sticky!
  spawner.recordEndpointProbe(record.key)

  // 3a. Per-group Discoverability++ manifest card: GET / HEAD
  if (method === 'GET' || method === 'HEAD') {
    const card = spawner.buildManifestCard(record, origin)
    const accept = getHeaderValue(headers, 'accept').toLowerCase()
    if (!accept.includes('text/html') && !accept.includes('application/json') && (accept.includes('text/markdown') || accept.includes('text/plain'))) {
      const md = [
        `# ${record.summary}`,
        '',
        `- Endpoint: \`POST ${origin}${record.path}\``,
        `- Program: \`${record.programId}\` (${record.programSlug})`,
        `- Action: \`${record.actionSlug}\` (source: ${record.source}, confidence: ${record.confidence})`,
        `- Price: $${record.priceUsd} USDC (${record.priceMicroUsdc} micro-USDC, 0 SOL gas via x402 v2)`,
        `- MCP Tool: \`${record.mcpToolName}\` via \`${origin}/mcp\``,
        ...(record.isComposite ? [`- CPI Chain: ${record.cpiProvenance.map((p) => `${p.programSlug} (${p.programId})`).join(' -> ')}`] : []),
      ].join('\n')
      return emit({
        status: 200,
        headers: {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'public, max-age=30',
          'x-content-type-options': 'nosniff',
          ...discoveryHeaders,
        },
        body: method === 'HEAD' ? '' : md,
      })
    }
    return emit({
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=30',
        'x-content-type-options': 'nosniff',
        ...discoveryHeaders,
      },
      body: method === 'HEAD' ? '' : card,
    })
  }

  // 3b. Paid x402 execution: POST (and OPTIONS via paywall)
  const paywall =
    deps.paywall ??
    (defaultPaywall ??= createX402Paywall({
      publicOrigin: origin,
      fetch: deps.fetch,
      ...deps.paywallOptions,
    }))

  const spec = spawner.toEndpointSpec(record, deps)
  let rawBody = ''
  if (method === 'POST') {
    try {
      rawBody = await readRequestRawBody(req)
    } catch {
      return emit({
        status: 413,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: { ok: false, error: 'Request body exceeds maximum allowed size', code: 'payload_too_large' },
      })
    }
  }

  const result = await paywall.handleRequest(spec, {
    method,
    url: rawPath,
    headers,
    rawBody,
  })

  return emit({
    status: result.status,
    headers: {
      ...discoveryHeaders,
      ...result.headers,
    },
    body: result.body,
  })
}

/**
 * Convenience Node HTTP adapter matching FTL `api.ts` `(req, res, url, rawBody) => Promise<boolean>`.
 */
export async function handleDynamicX402NodeHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rawBody: string,
  deps: Omit<DynamicSpawnerDeps, 'res'> = {},
): Promise<boolean> {
  const handled = await handleDynamicX402Route(
    { method: req.method, url: req.url, headers: req.headers, rawBody },
    url,
    { ...deps, res },
  )
  return handled !== null
}
