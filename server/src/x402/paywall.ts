// FTL x402 v2 Paywall Middleware & Funnel Telemetry (Slice 1: paywall-core).
//
// Features:
// - Empty/unpaid POST returns HTTP 402 with spec-compliant Bazaar v2 PAYMENT-REQUIRED
//   header (strictly <= 12,288 B) advertising PayAI, Kobaru, and Ultravioleta 0-SOL-gas
//   Solana USDC rails -> EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv
//   (USDC ATA GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK).
// - Verifies and settles via pinned facilitator allowlist using the exact x402 v2
//   envelope compatible with PayAI, Kobaru, and Ultravioleta (x402-rs v2).
// - Accepts HOLOSOL_FLEET_TOKEN internal bypass (constant-time comparison, tagged "stacc").
// - Accepts Holosol sessions (https://holosol.xyz/s/<token> or X-Holosol-Session), debiting the
//   endpoint price per call via POST /x402/session/charge (HOLOSOL_APP_CHARGE_TOKEN).
// - Emits Zero-SDK /x402/claim guidance in 402 error.message.
// - Tracks per-endpoint and per-facilitator conversion/revenue funnel stats.

import crypto from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  BASE_MAINNET_CAIP2,
  BASE_USDC_ADDRESS,
  FTL_PAY_TO_EVM,
  FTL_PAY_TO_OWNER,
  FTL_PAY_TO_USDC_ATA,
  FTL_PUBLIC_ORIGIN,
  HOLOSOL_CLAIM_URL,
  HOLOSOL_SESSION_BASE_URL,
  INTERNAL_BYPASS_TAG,
  MIN_PRICE_USDC_MICRO,
  PAYMENT_REQUIRED_HEADER_MAX_BYTES,
  PINNED_FACILITATORS,
  SOLANA_MAINNET_CAIP2,
  SOLANA_USDC_MINT,
  type FacilitatorConfig,
  type FacilitatorId,
  type X402BazaarExtension,
  type X402EndpointFunnelStats,
  type X402EndpointSpec,
  type X402FacilitatorEnvelope,
  type X402FacilitatorFunnelStats,
  type X402FunnelSnapshot,
  type X402HandlerContext,
  type X402HttpResult,
  type X402PaymentPayload,
  type X402PaymentReceipt,
  type X402PaymentRequired,
  type X402PaymentRequirements,
  type X402PaymentResponse,
  type X402PaywallOptions,
  type X402RequestInput,
  type X402Resource,
  type X402SessionCharger,
  HOLOSOL_SESSION_CHARGE_URL,
  type X402SettleResult,
  type X402ValidationIssue,
  type X402VerifyResult,
} from './types.ts'
import { CDP_FACILITATOR, cdpAuthHeaders, cdpOffered, loadCdpAuthFromEnv, type CdpFacilitatorAuth } from './cdp.ts'
import { getDynamicWares, getFeedbackLoopSnapshot, getWaresHeaders } from './wares.ts'

const MAX_PAYMENT_HEADER_BYTES = 32_768
const DEFAULT_MAX_BODY_BYTES = 262_144
const DEFAULT_FACILITATOR_TIMEOUT_MS = 10_000
const DEFAULT_SESSION_TIMEOUT_MS = 6_000
const MAX_REPLAY_ENTRIES = 10_000
const DEFAULT_TRIAL_LIMIT_PER_IP = 3
const DEFAULT_TRIAL_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_TRIAL_IP_ENTRIES = 10_000
const SCANNER_UA_RE = /x402scan|pay\/|solana-pay|bazaar|coinbase|cdp-|scanner|checkdiscovery|discoverability|lumiere|paycheck|uptime/i
export const DEFAULT_TRIAL_ELIGIBLE_PATHS: readonly string[] = Object.freeze([
  '/api/x402/pools/hot',
  '/api/x402/wallets/top-lps',
  '/api/x402/holdings/xray',
  '/api/x402/token/safety',
  '/api/x402/idl/decode',
  '/api/x402/composer/learn',
  '/api/x402/composer/diagnose',
  '/api/x402/game/copy-lp',
  '/api/x402/game/fee-sniper',
  '/api/x402/game/kelly-lp',
])
const SESSION_TOKEN_RE = /^[A-Za-z0-9._-]{8,256}$/
const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const INTEGER_DIGITS_RE = /^\d+$/
const LEADING_VERB_RE = /^[A-Z][a-z]+(?:\s|$)/

const EXPOSE_HEADERS = [
  'PAYMENT-REQUIRED',
  'PAYMENT-RESPONSE',
  'X-FTL-X402-Auth',
  'X-FTL-X402-Tag',
  'X-FTL-X402-Endpoint',
  'X-FTL-X402-Price-Usdc-Micro',
  'X-FTL-X402-Facilitator',
  'X-FTL-Trial',
  'X-FTL-Trial-Remaining',
  'X-FTL-Zero-SDK-Claim',
  'X-Holosol-Arena',
  'X-Holosol-Wares',
  'X-Holosol-Top-EV',
].join(', ')

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex')
}

function timingSafeTokenMatch(presented: string, expected: string): boolean {
  if (!presented || !expected) return false
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest()
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest()
  return crypto.timingSafeEqual(a, b)
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue
    if (Array.isArray(v)) {
      const first = v.find((item) => typeof item === 'string' && item.trim().length > 0)
      return first?.trim()
    }
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return undefined
}

const TRUSTED_FTL_HOSTS = new Set([
  'ftl.holosol.xyz',
  'ftl.lping.fun',
  'liquidityxyz.fun',
  'www.liquidityxyz.fun',
])

function resolveRequestOrigin(headers: HeaderMap, fallbackOrigin: string): string {
  const rawHost = (getHeader(headers, 'x-forwarded-host') ?? getHeader(headers, 'host') ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
  if (rawHost && TRUSTED_FTL_HOSTS.has(rawHost)) {
    return `https://${rawHost}`
  }
  return fallbackOrigin
}

function normalizeOrigin(raw: string | undefined): string {
  const candidate = (raw ?? FTL_PUBLIC_ORIGIN).trim()
  try {
    const u = new URL(candidate)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return FTL_PUBLIC_ORIGIN
    return `${u.protocol}//${u.host}`
  } catch {
    return FTL_PUBLIC_ORIGIN
  }
}

function normalizeUrlForCompare(raw: string): string | null {
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:') return null
    const cleanPath = u.pathname.replace(/\/+$/, '')
    return `https://${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${cleanPath}`
  } catch {
    return null
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function sanitizeText(raw: string, secrets: readonly string[] = []): string {
  let out = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim()
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('***')
    }
  }
  if (out.length > 180) out = `${out.slice(0, 177)}...`
  return out
}

function formatPriceUsd(micro: number): string {
  return (micro / 1_000_000).toFixed(6)
}

function stripVerboseSchemaKeywords(schema: unknown, depth = 0): unknown {
  if (depth > 8 || schema === null || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map((item) => stripVerboseSchemaKeywords(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'description' || k === 'title' || k === 'examples' || k === '$comment') continue
    out[k] = stripVerboseSchemaKeywords(v, depth + 1)
  }
  return out
}

export function buildZeroSdkErrorMessage(
  spec: X402EndpointSpec,
  reasonPrefix?: string,
): string {
  const priceStr = formatPriceUsd(spec.priceUsdcMicro)
  const prefix = reasonPrefix ? `${reasonPrefix}. ` : ''
  return (
    `${prefix}Payment Required ($${priceStr} USDC, 0 SOL gas via PayAI/Kobaru/Ultravioleta). ` +
    `Zero-SDK plain URL: fund ${FTL_PAY_TO_OWNER} (USDC ATA ${FTL_PAY_TO_USDC_ATA}) & ` +
    `POST ${HOLOSOL_CLAIM_URL} {"chain":"solana","txSig":"..."} -> ${HOLOSOL_SESSION_BASE_URL}<token> ` +
    `(send via X-Holosol-Session or Authorization: Bearer <token>), or pay per-call via x402 v2 PAYMENT-SIGNATURE header.`
  )
}

export function buildAcceptsRails(
  priceUsdcMicro: number,
  facilitators: readonly FacilitatorConfig[] = PINNED_FACILITATORS,
  cdp?: Pick<CdpFacilitatorAuth, 'minPriceUsdcMicro'> | null,
): X402PaymentRequirements[] {
  const amount = String(priceUsdcMicro)
  const solanaRails: X402PaymentRequirements[] = facilitators.map((fac) => ({
    scheme: 'exact',
    network: SOLANA_MAINNET_CAIP2,
    amount,
    asset: SOLANA_USDC_MINT,
    payTo: FTL_PAY_TO_OWNER,
    maxTimeoutSeconds: 60,
    extra: {
      feePayer: fac.feePayer,
      facilitator: fac.url,
      facilitatorName: fac.name,
      payToAta: FTL_PAY_TO_USDC_ATA,
      symbol: 'USDC',
      decimals: 6,
      gasless: true,
      gasCostSol: 0,
    },
  }))
  // Base rails: Coinbase CDP first on routes it is offered for (a settle there lists the
  // route in CDP Bazaar), then PayAI. Same payTo/asset; the facilitator pin picks the settler.
  const evmFacilitators: FacilitatorConfig[] = []
  if (cdpOffered(cdp, priceUsdcMicro)) evmFacilitators.push(CDP_FACILITATOR)
  const payaiEvm = facilitators.find((f) => f.id === 'payai') ?? facilitators[0]
  if (payaiEvm) evmFacilitators.push(payaiEvm)
  for (const evmFacilitator of evmFacilitators) {
    solanaRails.push({
      scheme: 'exact',
      network: BASE_MAINNET_CAIP2,
      amount,
      asset: BASE_USDC_ADDRESS,
      payTo: FTL_PAY_TO_EVM,
      maxTimeoutSeconds: 60,
      extra: {
        name: 'USD Coin',
        version: '2',
        facilitator: evmFacilitator.url,
        facilitatorName: evmFacilitator.name,
        symbol: 'USDC',
        decimals: 6,
        gasless: true,
      },
    })
  }
  return solanaRails
}

function buildBazaarExtension(
  spec: X402EndpointSpec,
  inputBodySchema: Record<string, unknown>,
  outputExampleSchema: Record<string, unknown>,
  inputExample: Record<string, unknown>,
  outputExample: Record<string, unknown>,
): X402BazaarExtension {
  return {
    info: {
      input: {
        type: 'http',
        method: 'POST',
        bodyType: 'json',
        body: inputExample,
      },
      output: {
        type: 'json',
        example: outputExample,
      },
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', enum: ['POST'] },
            bodyType: { type: 'string', enum: ['json'] },
            body: inputBodySchema,
          },
          required: ['type', 'method', 'bodyType', 'body'],
          additionalProperties: false,
        },
        output: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'json' },
            example: outputExampleSchema,
          },
          required: ['type'],
        },
      },
      required: ['input'],
    },
  }
}

export interface BuiltChallenge {
  paymentRequired: X402PaymentRequired
  headerValue: string
  headerBytes: number
  resourceUrl: string
}

/**
 * Builds the Bazaar v2 PAYMENT-REQUIRED object and base64 header,
 * guaranteeing Buffer.byteLength(headerValue, 'utf8') <= 12,288 bytes.
 */
export function buildPaymentRequiredChallenge(
  spec: X402EndpointSpec,
  options: {
    publicOrigin?: string
    facilitators?: readonly FacilitatorConfig[]
    error?: string
    cdp?: Pick<CdpFacilitatorAuth, 'minPriceUsdcMicro'> | null
  } = {},
): BuiltChallenge {
  const origin = normalizeOrigin(options.publicOrigin)
  const cleanPath = spec.path.startsWith('/') ? spec.path : `/${spec.path}`
  const resourceUrl = `${origin}${cleanPath}`
  const accepts = buildAcceptsRails(spec.priceUsdcMicro, options.facilitators ?? PINNED_FACILITATORS, options.cdp)
  const resource: X402Resource = {
    url: resourceUrl,
    description: spec.summary,
    mimeType: 'application/json',
    serviceName: 'FTL x402 Solana DeFi API',
    tags: spec.tags.slice(0, 5),
  }
  const errorText =
    options.error ??
    'PAYMENT-SIGNATURE header, X-Holosol-Session, or HOLOSOL_FLEET_TOKEN required'

  const encode = (pr: X402PaymentRequired): BuiltChallenge => {
    const headerValue = Buffer.from(JSON.stringify(pr), 'utf8').toString('base64')
    return {
      paymentRequired: pr,
      headerValue,
      headerBytes: Buffer.byteLength(headerValue, 'utf8'),
      resourceUrl,
    }
  }

  const TARGET_HEADER_BYTES = 8_192

  // Pass 1: Full spec input/output schemas & examples
  const full = encode({
    x402Version: 2,
    error: errorText,
    resource,
    accepts,
    extensions: {
      bazaar: buildBazaarExtension(
        spec,
        spec.inputSchema,
        spec.outputSchema,
        spec.inputExample,
        spec.outputExample,
      ),
    },
  })
  if (full.headerBytes <= TARGET_HEADER_BYTES) return full

  // Pass 2: Strip verbose schema prose from output/input schemas
  const compactSchemas = encode({
    x402Version: 2,
    error: errorText,
    resource,
    accepts,
    extensions: {
      bazaar: buildBazaarExtension(
        spec,
        stripVerboseSchemaKeywords(spec.inputSchema) as Record<string, unknown>,
        stripVerboseSchemaKeywords(spec.outputSchema) as Record<string, unknown>,
        spec.inputExample,
        spec.outputExample,
      ),
    },
  })
  if (compactSchemas.headerBytes <= TARGET_HEADER_BYTES) return compactSchemas

  // Pass 3: Keep input schema/example intact, compact output schema & example
  const compactOutput = encode({
    x402Version: 2,
    error: errorText,
    resource,
    accepts,
    extensions: {
      bazaar: buildBazaarExtension(
        spec,
        stripVerboseSchemaKeywords(spec.inputSchema) as Record<string, unknown>,
        { type: 'object' },
        spec.inputExample,
        { ok: true },
      ),
    },
  })
  if (compactOutput.headerBytes <= TARGET_HEADER_BYTES) return compactOutput

  // Pass 4: Hard guarantee <= 12,288 B (and <= 8,192 B for standard specs)
  return encode({
    x402Version: 2,
    error: errorText,
    resource,
    accepts,
    extensions: {
      bazaar: buildBazaarExtension(spec, { type: 'object' }, { type: 'object' }, {}, { ok: true }),
    },
  })
}

export interface ParsedSessionCandidate {
  token: string
  source: 'x-holosol-session' | 'x-holosol-session-url' | 'authorization' | 'path'
  malformed?: false
}

export interface MalformedSessionCandidate {
  malformed: true
  reason: string
  source: 'x-holosol-session' | 'x-holosol-session-url' | 'authorization' | 'path'
}

export type SessionExtraction = ParsedSessionCandidate | MalformedSessionCandidate | null

/**
 * Parses either a raw session token or an exact https://holosol.xyz/s/<token> URL.
 * Rejects any non-HTTPS or non-holosol.xyz URL to prevent SSRF.
 */
export function parseHolosolSessionValue(
  raw: string,
): { ok: true; token: string } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: 'empty_session_token' }

  if (trimmed.includes('://') || trimmed.startsWith('http:') || trimmed.startsWith('https:')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return { ok: false, reason: 'invalid_session_url' }
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname.toLowerCase() !== 'holosol.xyz' ||
      parsed.port !== '' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return { ok: false, reason: 'untrusted_session_host' }
    }
    const match = /^\/s\/([A-Za-z0-9._-]{8,256})\/?$/.exec(parsed.pathname)
    if (!match) return { ok: false, reason: 'invalid_session_path' }
    return { ok: true, token: match[1] }
  }

  if (trimmed.startsWith('/s/')) {
    const match = /^\/s\/([A-Za-z0-9._-]{8,256})\/?$/.exec(trimmed)
    if (!match) return { ok: false, reason: 'invalid_session_path' }
    return { ok: true, token: match[1] }
  }

  if (!SESSION_TOKEN_RE.test(trimmed)) {
    return { ok: false, reason: 'invalid_session_token_format' }
  }
  return { ok: true, token: trimmed }
}

/**
 * Strips an optional `/s/<token>` prefix from an incoming request pathname.
 */
export function extractSessionFromPath(pathname: string): {
  token: string | null
  normalizedPath: string
  malformedReason?: string
} {
  if (!pathname.startsWith('/s/')) {
    return { token: null, normalizedPath: pathname }
  }
  const rest = pathname.slice(3)
  const slashIdx = rest.indexOf('/')
  if (slashIdx === -1) {
    return { token: null, normalizedPath: pathname, malformedReason: 'missing_endpoint_after_session' }
  }
  const candidate = rest.slice(0, slashIdx)
  const normalizedPath = rest.slice(slashIdx) || '/'
  if (!SESSION_TOKEN_RE.test(candidate)) {
    return { token: null, normalizedPath, malformedReason: 'invalid_session_token_format' }
  }
  return { token: candidate, normalizedPath }
}

function extractSessionCandidate(
  headers: Record<string, string | string[] | undefined>,
  pathname: string,
): SessionExtraction {
  const fromPath = extractSessionFromPath(pathname)
  if (fromPath.malformedReason) {
    return { malformed: true, reason: fromPath.malformedReason, source: 'path' }
  }
  if (fromPath.token) {
    return { token: fromPath.token, source: 'path' }
  }

  const xSession = getHeader(headers, 'x-holosol-session')
  if (xSession) {
    const parsed = parseHolosolSessionValue(xSession)
    if (!parsed.ok) return { malformed: true, reason: parsed.reason, source: 'x-holosol-session' }
    return { token: parsed.token, source: 'x-holosol-session' }
  }

  const xSessionUrl = getHeader(headers, 'x-holosol-session-url')
  if (xSessionUrl) {
    const parsed = parseHolosolSessionValue(xSessionUrl)
    if (!parsed.ok) return { malformed: true, reason: parsed.reason, source: 'x-holosol-session-url' }
    return { token: parsed.token, source: 'x-holosol-session-url' }
  }

  const auth = getHeader(headers, 'authorization')
  if (auth) {
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth)
    if (bearerMatch) {
      const parsed = parseHolosolSessionValue(bearerMatch[1])
      if (!parsed.ok) return { malformed: true, reason: parsed.reason, source: 'authorization' }
      return { token: parsed.token, source: 'authorization' }
    }
  }

  return null
}

function extractPresentedFleetToken(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const explicit = getHeader(headers, 'x-holosol-fleet-token')
  if (explicit) return explicit
  const auth = getHeader(headers, 'authorization')
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth)
    if (m) return m[1].trim()
  }
  return undefined
}

export function resolvePinnedFacilitator(
  accepted: X402PaymentPayload['accepted'],
  facilitators: readonly FacilitatorConfig[] = PINNED_FACILITATORS,
): { ok: true; facilitator: FacilitatorConfig } | { ok: false; reason: string } {
  const extra = isPlainObject(accepted?.extra) ? accepted.extra : {}
  const feePayerRaw = typeof extra.feePayer === 'string' ? extra.feePayer.trim() : ''
  const facUrlRaw = typeof extra.facilitator === 'string' ? extra.facilitator.trim() : ''
  const facNameRaw = typeof extra.facilitatorName === 'string' ? extra.facilitatorName.trim().toLowerCase() : ''

  if (!feePayerRaw && !facUrlRaw && !facNameRaw) {
    return { ok: false, reason: 'missing_facilitator_pin' }
  }

  let byFeePayer: FacilitatorConfig | undefined
  if (feePayerRaw) {
    if (!BASE58_PUBKEY_RE.test(feePayerRaw)) {
      return { ok: false, reason: 'invalid_fee_payer' }
    }
    byFeePayer = facilitators.find((f) => f.feePayer === feePayerRaw)
    if (!byFeePayer) {
      return { ok: false, reason: 'unpinned_fee_payer' }
    }
  }

  let byUrl: FacilitatorConfig | undefined
  if (facUrlRaw) {
    const norm = normalizeUrlForCompare(facUrlRaw)
    if (!norm) {
      return { ok: false, reason: 'unpinned_facilitator' }
    }
    byUrl = facilitators.find((f) => normalizeUrlForCompare(f.url) === norm)
    if (!byUrl) {
      return { ok: false, reason: 'unpinned_facilitator' }
    }
  }

  let byName: FacilitatorConfig | undefined
  if (facNameRaw) {
    byName = facilitators.find(
      (f) => f.id === facNameRaw || f.name.toLowerCase() === facNameRaw,
    )
    if (!byName) {
      return { ok: false, reason: 'unpinned_facilitator' }
    }
  }

  if (byFeePayer && byUrl && byFeePayer.id !== byUrl.id) {
    return { ok: false, reason: 'facilitator_fee_payer_mismatch' }
  }
  if (byFeePayer && byName && byFeePayer.id !== byName.id) {
    return { ok: false, reason: 'facilitator_fee_payer_mismatch' }
  }
  if (byUrl && byName && byUrl.id !== byName.id) {
    return { ok: false, reason: 'facilitator_name_mismatch' }
  }

  const chosen = byFeePayer ?? byUrl ?? byName
  if (!chosen) return { ok: false, reason: 'unpinned_facilitator' }
  return { ok: true, facilitator: chosen }
}

function isCdpPin(accepted: X402PaymentPayload['accepted']): boolean {
  const extra = isPlainObject(accepted?.extra) ? accepted.extra : {}
  const url = typeof extra.facilitator === 'string' ? normalizeUrlForCompare(extra.facilitator.trim()) : ''
  const name = typeof extra.facilitatorName === 'string' ? extra.facilitatorName.trim().toLowerCase() : ''
  return (!!url && url === normalizeUrlForCompare(CDP_FACILITATOR.url)) || name === 'cdp' || name === CDP_FACILITATOR.name.toLowerCase()
}

export function parsePaymentSignatureHeader(
  rawHeader: string,
  spec: X402EndpointSpec,
  facilitators: readonly FacilitatorConfig[] = PINNED_FACILITATORS,
  cdp?: Pick<CdpFacilitatorAuth, 'minPriceUsdcMicro'> | null,
):
  | {
      ok: true
      paymentPayload: X402PaymentPayload
      facilitator: FacilitatorConfig
      amount: string
      network: typeof SOLANA_MAINNET_CAIP2 | typeof BASE_MAINNET_CAIP2
      asset: typeof SOLANA_USDC_MINT | typeof BASE_USDC_ADDRESS
    }
  | { ok: false; reason: string } {
  const trimmed = rawHeader.trim()
  if (!trimmed) return { ok: false, reason: 'empty_payment_signature' }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_PAYMENT_HEADER_BYTES) {
    return { ok: false, reason: 'payment_signature_too_large' }
  }

  let decodedJson: string
  if (trimmed.startsWith('{')) {
    decodedJson = trimmed
  } else {
    try {
      decodedJson = Buffer.from(trimmed, 'base64').toString('utf8')
    } catch {
      return { ok: false, reason: 'invalid_payment_signature_base64' }
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(decodedJson)
  } catch {
    return { ok: false, reason: 'invalid_payment_signature_json' }
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'invalid_payment_payload' }
  }
  if (parsed.x402Version !== 2) {
    return { ok: false, reason: 'unsupported_x402_version' }
  }
  if (!isPlainObject(parsed.payload)) {
    return { ok: false, reason: 'missing_payment_payload' }
  }

  const accepted = isPlainObject(parsed.accepted) ? parsed.accepted : undefined
  if (!accepted) {
    return { ok: false, reason: 'missing_accepted_requirements' }
  }
  if (accepted.scheme !== 'exact') {
    return { ok: false, reason: 'unsupported_scheme' }
  }

  const isBaseEvm = accepted.network === BASE_MAINNET_CAIP2
  if (accepted.network !== SOLANA_MAINNET_CAIP2 && !isBaseEvm) {
    return { ok: false, reason: 'unsupported_network' }
  }

  if (isBaseEvm) {
    const sig = parsed.payload.signature
    if (typeof sig !== 'string' || sig.trim().length < 10 || !isPlainObject(parsed.payload.authorization)) {
      return { ok: false, reason: 'missing_evm_authorization' }
    }
    if (typeof accepted.asset !== 'string' || accepted.asset.toLowerCase() !== BASE_USDC_ADDRESS.toLowerCase()) {
      return { ok: false, reason: 'unsupported_asset' }
    }
    if (typeof accepted.payTo !== 'string' || accepted.payTo.toLowerCase() !== FTL_PAY_TO_EVM.toLowerCase()) {
      return { ok: false, reason: 'invalid_pay_to' }
    }
  } else {
    const tx = parsed.payload.transaction
    if (typeof tx !== 'string' || tx.trim().length < 4) {
      return { ok: false, reason: 'missing_solana_transaction' }
    }
    if (accepted.asset !== SOLANA_USDC_MINT) {
      return { ok: false, reason: 'unsupported_asset' }
    }
    if (accepted.payTo !== FTL_PAY_TO_OWNER) {
      return { ok: false, reason: 'invalid_pay_to' }
    }
  }

  const amountRaw = typeof accepted.amount === 'string' ? accepted.amount.trim() : ''
  if (!INTEGER_DIGITS_RE.test(amountRaw)) {
    return { ok: false, reason: 'invalid_payment_amount' }
  }
  let amountBig: bigint
  try {
    amountBig = BigInt(amountRaw)
  } catch {
    return { ok: false, reason: 'invalid_payment_amount' }
  }
  if (amountBig < BigInt(spec.priceUsdcMicro)) {
    return { ok: false, reason: 'insufficient_payment_amount' }
  }

  let facilitator: FacilitatorConfig
  if (isBaseEvm && isCdpPin(accepted)) {
    if (!cdpOffered(cdp, spec.priceUsdcMicro)) return { ok: false, reason: 'cdp_not_offered' }
    facilitator = CDP_FACILITATOR
  } else if (isBaseEvm) {
    const resolved = resolvePinnedFacilitator(accepted, facilitators)
    if (resolved.ok) {
      facilitator = resolved.facilitator
    } else if (resolved.reason === 'missing_facilitator_pin') {
      const defaultEvm = facilitators.find((f) => f.id === 'payai') ?? facilitators[0]
      if (!defaultEvm) return { ok: false, reason: 'unpinned_facilitator' }
      facilitator = defaultEvm
    } else {
      return resolved
    }
  } else {
    const resolved = resolvePinnedFacilitator(accepted, facilitators)
    if (!resolved.ok) return resolved
    facilitator = resolved.facilitator
  }

  return {
    ok: true,
    paymentPayload: parsed as unknown as X402PaymentPayload,
    facilitator,
    amount: amountBig.toString(),
    network: isBaseEvm ? BASE_MAINNET_CAIP2 : SOLANA_MAINNET_CAIP2,
    asset: isBaseEvm ? BASE_USDC_ADDRESS : SOLANA_USDC_MINT,
  }
}

export function buildFacilitatorEnvelope(
  spec: X402EndpointSpec,
  resourceUrl: string,
  facilitator: FacilitatorConfig,
  paymentPayload: X402PaymentPayload,
  amount: string,
): X402FacilitatorEnvelope {
  const canonicalResource: X402Resource = {
    url: resourceUrl,
    description: spec.summary,
    mimeType: 'application/json',
  }
  // Discovery catalogs (PayAI discovery -> x402scan/AgentCash, CDP Bazaar ->
  // agentic.market) index a resource only from the SETTLE call, and only when
  // paymentPayload carries both `resource` and `extensions.bazaar`. Build the
  // bazaar block server-side from the spec so a client can't spoof metadata.
  const bazaar = buildBazaarExtension(
    spec,
    spec.inputSchema,
    spec.outputSchema,
    spec.inputExample,
    spec.outputExample,
  )
  const isBaseEvm = paymentPayload.accepted?.network === BASE_MAINNET_CAIP2
  const canonicalAccepted: X402PaymentRequirements = isBaseEvm
    ? {
        scheme: 'exact',
        network: BASE_MAINNET_CAIP2,
        amount,
        asset: BASE_USDC_ADDRESS,
        payTo: FTL_PAY_TO_EVM,
        maxTimeoutSeconds: 60,
        extra: {
          name: 'USD Coin',
          version: '2',
          facilitator: facilitator.url,
          facilitatorName: facilitator.name,
          symbol: 'USDC',
          decimals: 6,
          gasless: true,
        },
      }
    : {
        scheme: 'exact',
        network: SOLANA_MAINNET_CAIP2,
        amount,
        asset: SOLANA_USDC_MINT,
        payTo: FTL_PAY_TO_OWNER,
        maxTimeoutSeconds: 60,
        extra: {
          feePayer: facilitator.feePayer,
          facilitator: facilitator.url,
          facilitatorName: facilitator.name,
          payToAta: FTL_PAY_TO_USDC_ATA,
          symbol: 'USDC',
          decimals: 6,
          gasless: true,
          gasCostSol: 0,
        },
      }
  return {
    x402Version: 2,
    paymentPayload: {
      x402Version: 2,
      resource: canonicalResource,
      accepted: canonicalAccepted,
      payload: paymentPayload.payload,
      extensions: { bazaar },
    },
    paymentRequirements: canonicalAccepted,
    resource: canonicalResource,
    accepted: canonicalAccepted,
  }
}

/**
 * Validates an X402EndpointSpec against pay v0.30.0 & Bazaar v2 compliance rules.
 */
export function validateEndpointSpec(
  spec: X402EndpointSpec,
  publicOrigin?: string,
): X402ValidationIssue[] {
  const issues: X402ValidationIssue[] = []
  if (!spec.id || !/^[a-z0-9][a-z0-9-_]{1,63}$/.test(spec.id)) {
    issues.push({ field: 'id', message: 'id must be a lowercase slug (2..64 chars)' })
  }
  if (!spec.path || !spec.path.startsWith('/api/x402/')) {
    issues.push({ field: 'path', message: 'path must start with /api/x402/' })
  }
  if (spec.method !== 'POST') {
    issues.push({ field: 'method', message: 'method must be POST' })
  }
  if (!Number.isSafeInteger(spec.priceUsdcMicro) || spec.priceUsdcMicro < MIN_PRICE_USDC_MICRO) {
    issues.push({
      field: 'priceUsdcMicro',
      message: `priceUsdcMicro must be a safe integer >= ${MIN_PRICE_USDC_MICRO}`,
    })
  }
  if (typeof spec.summary !== 'string' || spec.summary.length < 24 || spec.summary.length > 63) {
    issues.push({ field: 'summary', message: 'summary must be 24..63 chars' })
  } else if (!LEADING_VERB_RE.test(spec.summary)) {
    issues.push({ field: 'summary', message: 'summary must start with a capitalized action verb' })
  }
  if (!spec.description || spec.description.trim().length < 10) {
    issues.push({ field: 'description', message: 'description must be non-empty (>= 10 chars)' })
  }
  if (!Array.isArray(spec.tags) || spec.tags.length === 0) {
    issues.push({ field: 'tags', message: 'tags must be a non-empty array' })
  }
  if (!isPlainObject(spec.inputExample)) {
    issues.push({ field: 'inputExample', message: 'inputExample must be an object' })
  }
  if (!isPlainObject(spec.outputExample)) {
    issues.push({ field: 'outputExample', message: 'outputExample must be an object' })
  }
  if (!isPlainObject(spec.inputSchema)) {
    issues.push({ field: 'inputSchema', message: 'inputSchema must be a JSON schema object' })
  }
  if (!isPlainObject(spec.outputSchema)) {
    issues.push({ field: 'outputSchema', message: 'outputSchema must be a JSON schema object' })
  }
  if (typeof spec.handler !== 'function') {
    issues.push({ field: 'handler', message: 'handler must be a function' })
  }
  if (issues.length === 0) {
    const challenge = buildPaymentRequiredChallenge(spec, { publicOrigin })
    if (challenge.headerBytes > PAYMENT_REQUIRED_HEADER_MAX_BYTES) {
      issues.push({
        field: 'PAYMENT-REQUIRED',
        message: `PAYMENT-REQUIRED header ${challenge.headerBytes}B exceeds ${PAYMENT_REQUIRED_HEADER_MAX_BYTES}B`,
      })
    }
  }
  return issues
}

function emptyFacilitatorStats(): Record<FacilitatorId, X402FacilitatorFunnelStats> {
  return {
    payai: { verifyOk: 0, verifyFail: 0, settleOk: 0, settleFail: 0, revenueUsdcMicro: 0 },
    kobaru: { verifyOk: 0, verifyFail: 0, settleOk: 0, settleFail: 0, revenueUsdcMicro: 0 },
    ultravioleta: { verifyOk: 0, verifyFail: 0, settleOk: 0, settleFail: 0, revenueUsdcMicro: 0 },
    cdp: { verifyOk: 0, verifyFail: 0, settleOk: 0, settleFail: 0, revenueUsdcMicro: 0 },
  }
}

interface MutableEndpointStats {
  endpointId: string
  path: string
  priceUsdcMicro: number
  requestsTotal: number
  challengesIssued: number
  paymentAttempts: number
  verifySucceeded: number
  verifyFailed: number
  settleSucceeded: number
  settleFailed: number
  sessionAccepted: number
  sessionRejected: number
  fleetBypassAccepted: number
  handlerErrors: number
  deliveredOk: number
  revenueUsdcMicro: number
  byFacilitator: Record<FacilitatorId, X402FacilitatorFunnelStats>
  lastRequestAt: string | null
  lastSettledAt: string | null
}

function snapshotEndpointStats(s: MutableEndpointStats): X402EndpointFunnelStats {
  const paidDenom = s.challengesIssued + s.settleSucceeded
  return {
    endpointId: s.endpointId,
    path: s.path,
    priceUsdcMicro: s.priceUsdcMicro,
    requestsTotal: s.requestsTotal,
    challengesIssued: s.challengesIssued,
    paymentAttempts: s.paymentAttempts,
    verifySucceeded: s.verifySucceeded,
    verifyFailed: s.verifyFailed,
    settleSucceeded: s.settleSucceeded,
    settleFailed: s.settleFailed,
    sessionAccepted: s.sessionAccepted,
    sessionRejected: s.sessionRejected,
    fleetBypassAccepted: s.fleetBypassAccepted,
    handlerErrors: s.handlerErrors,
    deliveredOk: s.deliveredOk,
    revenueUsdcMicro: s.revenueUsdcMicro,
    revenueUsd: Number((s.revenueUsdcMicro / 1_000_000).toFixed(6)),
    conversionRate: s.requestsTotal > 0 ? Number((s.deliveredOk / s.requestsTotal).toFixed(4)) : 0,
    paidConversionRate: paidDenom > 0 ? Number((s.settleSucceeded / paidDenom).toFixed(4)) : 0,
    byFacilitator: {
      payai: { ...s.byFacilitator.payai },
      kobaru: { ...s.byFacilitator.kobaru },
      ultravioleta: { ...s.byFacilitator.ultravioleta },
      cdp: { ...s.byFacilitator.cdp },
    },
    lastRequestAt: s.lastRequestAt,
    lastSettledAt: s.lastSettledAt,
  }
}

async function readNodeRequestBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; raw: Buffer } | { ok: false; status: number; code: string; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finish = (
      result: { ok: true; raw: Buffer } | { ok: false; status: number; code: string; message: string },
    ) => {
      if (done) return
      done = true
      resolve(result)
    }

    req.on('data', (chunk: Buffer | string) => {
      if (done) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        req.resume()
        finish({
          ok: false,
          status: 413,
          code: 'payload_too_large',
          message: `Request body exceeds ${maxBytes} bytes`,
        })
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => finish({ ok: true, raw: Buffer.concat(chunks) }))
    req.on('error', () =>
      finish({ ok: false, status: 400, code: 'request_read_error', message: 'Failed to read request body' }),
    )
  })
}

export interface X402Paywall {
  handleRequest(spec: X402EndpointSpec, input: X402RequestInput): Promise<X402HttpResult>
  handleNodeHttp(req: IncomingMessage, res: ServerResponse, spec: X402EndpointSpec): Promise<void>
  buildChallenge(spec: X402EndpointSpec, errorReason?: string): BuiltChallenge
  getStats(): X402FunnelSnapshot
  getEndpointStats(endpointId: string): X402EndpointFunnelStats | null
  resetStats(): void
}

export function createX402Paywall(options: X402PaywallOptions = {}): X402Paywall {
  const publicOrigin = normalizeOrigin(options.publicOrigin ?? process.env.FTL_PUBLIC_ORIGIN)
  const fleetToken = (options.fleetToken ?? process.env.HOLOSOL_FLEET_TOKEN ?? '').trim() || undefined
  const baseFetch = options.fetch ?? globalThis.fetch
  const facilitators = options.facilitators ?? PINNED_FACILITATORS
  const cdp: CdpFacilitatorAuth | null = options.cdp === undefined ? loadCdpAuthFromEnv() : options.cdp
  const facilitatorAuthHeaders = (facilitator: FacilitatorConfig, url: string): Record<string, string> =>
    facilitator.id === 'cdp' && cdp ? cdpAuthHeaders(cdp, 'POST', url) : {}
  const facilitatorTimeoutMs = options.facilitatorTimeoutMs ?? DEFAULT_FACILITATOR_TIMEOUT_MS
  const sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS
  const sessionChargeUrl = options.sessionChargeUrl ?? process.env.HOLOSOL_SESSION_CHARGE_URL ?? HOLOSOL_SESSION_CHARGE_URL
  const sessionChargeToken =
    (options.sessionChargeToken ?? process.env.HOLOSOL_APP_CHARGE_TOKEN ?? '').trim() || undefined
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const settleBeforeHandler = options.settleBeforeHandler ?? false
  const now = options.now ?? Date.now
  const services = options.services
  const trialLimitPerIp = Math.max(0, Math.floor(options.trialLimitPerIp ?? DEFAULT_TRIAL_LIMIT_PER_IP))
  const trialWindowMs = Math.max(60_000, options.trialWindowMs ?? DEFAULT_TRIAL_WINDOW_MS)
  const trialEligiblePaths = new Set(
    (options.trialEligiblePaths ?? DEFAULT_TRIAL_ELIGIBLE_PATHS).map((p) => p.replace(/\/+$/, '')),
  )

  let startedAt = new Date(now()).toISOString()
  const statsMap = new Map<string, MutableEndpointStats>()
  const settledReplaySet = new Set<string>()
  const inFlightPayloadSet = new Set<string>()
  const trialByIpHash = new Map<string, number[]>()

  function extractClientIpHash(
    headers: Record<string, string | string[] | undefined>,
    remoteAddress?: string,
  ): string {
    // Only trust the header Fly's edge proxy overwrites (same convention as the
    // rest of the server). cf-connecting-ip / x-real-ip / the leftmost
    // x-forwarded-for entry are client-controlled when the app is reached
    // directly (e.g. *.fly.dev), which made the per-IP trial limit bypassable.
    const flyIp = getHeader(headers, 'fly-client-ip')
    const rawIp = flyIp || (remoteAddress ?? '').trim() || 'unknown'
    return sha256Hex(`ftl-trial:${rawIp}`).slice(0, 20)
  }

  function isTrialBlockedByHeaders(headers: Record<string, string | string[] | undefined>): boolean {
    const force402 = (getHeader(headers, 'x-holosol-force-402') ?? '').toLowerCase()
    if (force402 === '1' || force402 === 'true') return true
    const ua = getHeader(headers, 'user-agent') ?? ''
    if (ua && SCANNER_UA_RE.test(ua)) return true
    if (
      getHeader(headers, 'authorization') ||
      getHeader(headers, 'x-holosol-fleet-token') ||
      getHeader(headers, 'x-holosol-session') ||
      getHeader(headers, 'x-holosol-session-url') ||
      getHeader(headers, 'payment-signature') ||
      getHeader(headers, 'x-payment')
    ) {
      return true
    }
    return false
  }

  function reserveTrialCredit(ipHash: string): { granted: boolean; remaining: number } {
    if (trialLimitPerIp <= 0) return { granted: false, remaining: 0 }
    const t = now()
    const cutoff = t - trialWindowMs
    const existing = (trialByIpHash.get(ipHash) ?? []).filter((ts) => ts > cutoff)
    if (existing.length >= trialLimitPerIp) {
      trialByIpHash.set(ipHash, existing)
      return { granted: false, remaining: 0 }
    }
    if (!trialByIpHash.has(ipHash) && trialByIpHash.size >= MAX_TRIAL_IP_ENTRIES) {
      const oldest = trialByIpHash.keys().next().value
      if (oldest !== undefined) trialByIpHash.delete(oldest)
    }
    existing.push(t)
    trialByIpHash.set(ipHash, existing)
    return { granted: true, remaining: Math.max(0, trialLimitPerIp - existing.length) }
  }

  function refundTrialCredit(ipHash: string): void {
    const existing = trialByIpHash.get(ipHash)
    if (!existing || !existing.length) return
    existing.pop()
    if (existing.length === 0) trialByIpHash.delete(ipHash)
    else trialByIpHash.set(ipHash, existing)
  }

  function getOrCreateStats(spec: X402EndpointSpec): MutableEndpointStats {
    let row = statsMap.get(spec.id)
    if (!row) {
      row = {
        endpointId: spec.id,
        path: spec.path,
        priceUsdcMicro: spec.priceUsdcMicro,
        requestsTotal: 0,
        challengesIssued: 0,
        paymentAttempts: 0,
        verifySucceeded: 0,
        verifyFailed: 0,
        settleSucceeded: 0,
        settleFailed: 0,
        sessionAccepted: 0,
        sessionRejected: 0,
        fleetBypassAccepted: 0,
        handlerErrors: 0,
        deliveredOk: 0,
        revenueUsdcMicro: 0,
        byFacilitator: emptyFacilitatorStats(),
        lastRequestAt: null,
        lastSettledAt: null,
      }
      statsMap.set(spec.id, row)
    }
    return row
  }

  function rememberReplayKey(key: string): void {
    if (settledReplaySet.size >= MAX_REPLAY_ENTRIES) {
      const oldest = settledReplaySet.values().next().value
      if (oldest !== undefined) settledReplaySet.delete(oldest)
    }
    settledReplaySet.add(key)
  }

  // Every session call is debited the endpoint price on Holosol. There is no validity cache:
  // a cached "valid" result used to grant unlimited paid calls for its TTL.
  const defaultSessionCharger: X402SessionCharger = async (token, priceUsdcMicro, meta) => {
    if (!sessionChargeToken) return { valid: false, reason: 'session_billing_unconfigured' }
    try {
      const resp = await baseFetch(sessionChargeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sessionChargeToken}`,
          'x-holosol-app': 'ftl-x402',
        },
        body: JSON.stringify({
          sessionToken: token,
          microUsdc: priceUsdcMicro,
          memo: meta.endpointId.slice(0, 64),
        }),
        signal: AbortSignal.timeout(sessionTimeoutMs),
      })
      let payload: unknown
      try {
        payload = await resp.json()
      } catch {
        return { valid: false, reason: `session_charge_http_${resp.status}` }
      }
      const remaining =
        isPlainObject(payload) && typeof payload.creditsRemaining === 'number' && Number.isSafeInteger(payload.creditsRemaining)
          ? payload.creditsRemaining
          : undefined
      if (resp.status === 200 && isPlainObject(payload) && payload.ok === true) {
        return { valid: true, creditsRemaining: remaining }
      }
      if (resp.status === 402) return { valid: false, reason: 'session_unfunded_or_expired', creditsRemaining: remaining }
      return { valid: false, reason: `session_charge_http_${resp.status}` }
    } catch {
      return { valid: false, reason: 'session_charge_unavailable' }
    }
  }

  const sessionCharger = options.sessionCharger ?? defaultSessionCharger

  async function callFacilitatorVerify(
    facilitator: FacilitatorConfig,
    envelope: X402FacilitatorEnvelope,
  ): Promise<X402VerifyResult> {
    try {
      const resp = await baseFetch(`${facilitator.url}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...facilitatorAuthHeaders(facilitator, `${facilitator.url}/verify`) },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(facilitatorTimeoutMs),
      })
      let parsed: unknown
      try {
        parsed = await resp.json()
      } catch {
        return { isValid: false, invalidReason: `facilitator_verify_http_${resp.status}` }
      }
      if (!isPlainObject(parsed)) {
        return { isValid: false, invalidReason: 'facilitator_verify_malformed' }
      }
      if (!resp.ok || parsed.isValid !== true) {
        const reason =
          typeof parsed.invalidReason === 'string' && parsed.invalidReason
            ? parsed.invalidReason
            : typeof parsed.error === 'string' && parsed.error
              ? parsed.error
              : `facilitator_verify_http_${resp.status}`
        return {
          isValid: false,
          invalidReason: sanitizeText(reason),
        }
      }
      return {
        isValid: true,
        payer: typeof parsed.payer === 'string' && parsed.payer ? parsed.payer : undefined,
      }
    } catch {
      return { isValid: false, invalidReason: 'facilitator_verify_unreachable' }
    }
  }

  async function callFacilitatorSettle(
    facilitator: FacilitatorConfig,
    envelope: X402FacilitatorEnvelope,
  ): Promise<X402SettleResult> {
    try {
      const resp = await baseFetch(`${facilitator.url}/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...facilitatorAuthHeaders(facilitator, `${facilitator.url}/settle`) },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(facilitatorTimeoutMs),
      })
      let parsed: unknown
      try {
        parsed = await resp.json()
      } catch {
        return { success: false, errorReason: `facilitator_settle_http_${resp.status}` }
      }
      if (!isPlainObject(parsed)) {
        return { success: false, errorReason: 'facilitator_settle_malformed' }
      }
      const tx =
        typeof parsed.transaction === 'string' && parsed.transaction.trim()
          ? parsed.transaction.trim()
          : typeof parsed.txHash === 'string' && parsed.txHash.trim()
            ? parsed.txHash.trim()
            : ''
      if (!resp.ok || parsed.success !== true || !tx) {
        const reason =
          typeof parsed.errorReason === 'string' && parsed.errorReason
            ? parsed.errorReason
            : typeof parsed.error === 'string' && parsed.error
              ? parsed.error
              : `facilitator_settle_http_${resp.status}`
        return { success: false, errorReason: sanitizeText(reason) }
      }
      return {
        success: true,
        transaction: tx,
        network: typeof parsed.network === 'string' ? parsed.network : SOLANA_MAINNET_CAIP2,
        payer: typeof parsed.payer === 'string' && parsed.payer ? parsed.payer : undefined,
      }
    } catch {
      return { success: false, errorReason: 'facilitator_settle_unreachable' }
    }
  }

  function makeBaseHeaders(spec: X402EndpointSpec): Record<string, string> {
    return {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': EXPOSE_HEADERS,
      'x-ftl-x402-endpoint': spec.id,
      'x-ftl-x402-price-usdc-micro': String(spec.priceUsdcMicro),
      ...getWaresHeaders(),
    }
  }

  function build402Result(
    spec: X402EndpointSpec,
    stats: MutableEndpointStats,
    reasonPrefix?: string,
    reasonCode = 'payment_required',
    effectiveOrigin = publicOrigin,
  ): X402HttpResult {
    stats.challengesIssued += 1
    const challenge = buildPaymentRequiredChallenge(spec, {
      publicOrigin: effectiveOrigin,
      facilitators,
      cdp,
      error: reasonPrefix
        ? `${reasonPrefix}; PAYMENT-SIGNATURE header, X-Holosol-Session, or HOLOSOL_FLEET_TOKEN required`
        : undefined,
    })

    const errorMessage = buildZeroSdkErrorMessage(spec, reasonPrefix)
    return {
      status: 402,
      headers: {
        ...makeBaseHeaders(spec),
        'PAYMENT-REQUIRED': challenge.headerValue,
      },
      body: {
        x402Version: 2,
        resource: challenge.paymentRequired.resource,
        accepts: challenge.paymentRequired.accepts,
        extensions: challenge.paymentRequired.extensions,
        wares: getDynamicWares(),
        feedbackLoop: getFeedbackLoopSnapshot({
          priceUsd: Number(formatPriceUsd(spec.priceUsdcMicro)),
          origin: effectiveOrigin,
        }),
        error: {
          code: reasonCode,
          status: 402,
          message: errorMessage,
          zeroSdkClaimEndpoint: HOLOSOL_CLAIM_URL,
          zeroSdkUnlock: {
            claimUrl: HOLOSOL_CLAIM_URL,
            how: 'Send SOL/USDC/USDT/USDG on Solana or any of 13 EVM chains, POST txHash to https://holosol.xyz/x402/claim, then send X-Holosol-Session: <token> or Authorization: Bearer <token>.',
            sessionHeader: 'X-Holosol-Session',
            bearerHeader: 'Authorization: Bearer <token>',
          },
          sessionHeader: 'X-Holosol-Session',
          sessionUrlFormat: `${HOLOSOL_SESSION_BASE_URL}<token>`,
          payTo: FTL_PAY_TO_OWNER,
          payToUsdcAta: FTL_PAY_TO_USDC_ATA,
          priceUsdcMicro: spec.priceUsdcMicro,
          priceUsd: Number(formatPriceUsd(spec.priceUsdcMicro)),
        },
      },
    }
  }

  function parseJsonBody(
    rawBody: string | Buffer | undefined,
  ): { ok: true; body: Record<string, unknown> } | { ok: false; message: string } {
    const rawStr =
      rawBody === undefined
        ? ''
        : typeof rawBody === 'string'
          ? rawBody
          : rawBody.toString('utf8')
    const trimmed = rawStr.trim()
    if (!trimmed) return { ok: true, body: {} }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return { ok: false, message: 'Request body must be valid JSON' }
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, message: 'Request body must be a JSON object' }
    }
    return { ok: true, body: parsed }
  }

  async function executeHandlerSafe(
    spec: X402EndpointSpec,
    body: Record<string, unknown>,
    ctx: X402HandlerContext,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    try {
      const res = await spec.handler(body, ctx)
      if (!res || typeof res.status !== 'number' || !isPlainObject(res.body)) {
        return {
          status: 500,
          body: { error: { code: 'invalid_handler_response', message: 'Endpoint returned invalid response' } },
        }
      }
      return res
    } catch {
      return {
        status: 500,
        body: { error: { code: 'internal_error', message: 'Endpoint execution failed' } },
      }
    }
  }

  async function handleRequest(
    spec: X402EndpointSpec,
    input: X402RequestInput,
  ): Promise<X402HttpResult> {
    const method = input.method.toUpperCase()
    if (method === 'OPTIONS') {
      return {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers':
            'content-type, authorization, payment-signature, x-payment, x-holosol-session, x-holosol-session-url, x-holosol-fleet-token',
          'access-control-expose-headers': EXPOSE_HEADERS,
          'access-control-max-age': '600',
        },
        body: {},
      }
    }
    if (method !== 'POST') {
      return {
        status: 405,
        headers: {
          ...makeBaseHeaders(spec),
          allow: 'POST, OPTIONS',
        },
        body: {
          error: {
            code: 'method_not_allowed',
            message: `${spec.path} requires POST`,
          },
        },
      }
    }

    const stats = getOrCreateStats(spec)
    const timestampIso = new Date(now()).toISOString()
    stats.requestsTotal += 1
    stats.lastRequestAt = timestampIso

    const reqOrigin = resolveRequestOrigin(input.headers, publicOrigin)
    const parsedUrl = new URL(input.url, reqOrigin)
    const requestId = crypto.randomUUID()
    const rawPaymentHeader =
      getHeader(input.headers, 'payment-signature') ?? getHeader(input.headers, 'x-payment')
    const presentedFleet = extractPresentedFleetToken(input.headers)
    const isFleetBypass = Boolean(fleetToken && presentedFleet && timingSafeTokenMatch(presentedFleet, fleetToken))
    const sessionCandidate = isFleetBypass ? null : extractSessionCandidate(input.headers, parsedUrl.pathname)

    // 1. Unpaid POST -> check first-contact 3-call free trial on eligible read/sim endpoints
    //    (NEVER fires on X-Holosol-Force-402: 1, scanner UAs, invalid auth headers, or empty REST bodies).
    if (!isFleetBypass && !sessionCandidate && !rawPaymentHeader) {
      const cleanSpecPath = spec.path.replace(/\/+$/, '')
      const eligible = trialLimitPerIp > 0 && trialEligiblePaths.has(cleanSpecPath) && !isTrialBlockedByHeaders(input.headers)
      if (!eligible) {
        return build402Result(spec, stats, undefined, 'payment_required', reqOrigin)
      }
      const parsedTrialBody = parseJsonBody(input.rawBody)
      if (!parsedTrialBody.ok) {
        return {
          status: 400,
          headers: makeBaseHeaders(spec),
          body: { error: { code: 'invalid_json', message: parsedTrialBody.message } },
        }
      }
      const hasNonEmptyRestBody = Object.keys(parsedTrialBody.body).length > 0
      if (!input.isMcpToolCall && !hasNonEmptyRestBody) {
        return build402Result(spec, stats, undefined, 'payment_required', reqOrigin)
      }
      const ipHash = extractClientIpHash(input.headers, input.remoteAddress)
      const trial = reserveTrialCredit(ipHash)
      if (!trial.granted) {
        return build402Result(
          spec,
          stats,
          'First-contact 3-call free trial exhausted (24h window)',
          'trial_exhausted',
          reqOrigin,
        )
      }
      const receipt: X402PaymentReceipt = {
        authKind: 'trial',
        tag: 'trial',
        creditsRemaining: trial.remaining,
        settledAt: timestampIso,
      }
      const ctx: X402HandlerContext = {
        ...(services ?? {}),
        requestId,
        endpointId: spec.id,
        path: spec.path,
        url: parsedUrl,
        headers: input.headers,
        payment: receipt,
        services,
      }
      const out = await executeHandlerSafe(spec, parsedTrialBody.body, ctx)
      if (out.status >= 500) {
        refundTrialCredit(ipHash)
        stats.handlerErrors += 1
      } else if (out.status >= 400) {
        stats.handlerErrors += 1
      } else {
        stats.deliveredOk += 1
      }
      return {
        status: out.status,
        headers: {
          ...makeBaseHeaders(spec),
          'x-ftl-x402-auth': 'trial',
          'X-FTL-Trial': 'active',
          'X-FTL-Trial-Remaining': String(trial.remaining),
          'X-FTL-Zero-SDK-Claim': HOLOSOL_CLAIM_URL,
        },
        body: out.body,
      }
    }

    // 2. Parse JSON body BEFORE settling any payment so malformed JSON never charges callers
    const parsedBody = parseJsonBody(input.rawBody)
    if (!parsedBody.ok) {
      return {
        status: 400,
        headers: makeBaseHeaders(spec),
        body: {
          error: {
            code: 'invalid_json',
            message: parsedBody.message,
          },
        },
      }
    }

    // 3A. Internal HOLOSOL_FLEET_TOKEN bypass (tagged "stacc")
    if (isFleetBypass) {
      stats.fleetBypassAccepted += 1
      const receipt: X402PaymentReceipt = {
        authKind: 'fleet-bypass',
        tag: INTERNAL_BYPASS_TAG,
        payer: INTERNAL_BYPASS_TAG,
        settledAt: timestampIso,
      }
      const ctx: X402HandlerContext = {
        ...(services ?? {}),
        requestId,
        endpointId: spec.id,
        path: spec.path,
        url: parsedUrl,
        headers: input.headers,
        payment: receipt,
        services,
      }
      const out = await executeHandlerSafe(spec, parsedBody.body, ctx)
      if (out.status >= 400) stats.handlerErrors += 1
      else stats.deliveredOk += 1
      return {
        status: out.status,
        headers: {
          ...makeBaseHeaders(spec),
          'x-ftl-x402-auth': 'fleet-bypass',
          'x-ftl-x402-tag': INTERNAL_BYPASS_TAG,
        },
        body: out.body,
      }
    }

    // 3B. Holosol Session validation (https://holosol.xyz/s/<token> or X-Holosol-Session)
    if (sessionCandidate && !rawPaymentHeader) {
      if (sessionCandidate.malformed) {
        stats.sessionRejected += 1
        return build402Result(
          spec,
          stats,
          `Invalid Holosol session (${sessionCandidate.reason})`,
          sessionCandidate.reason,
          reqOrigin,
        )
      }
      // Debit the endpoint price on Holosol before running the handler, so an unfunded or
      // forged token never gets handler work. Nothing is cached: every call is charged.
      const chargeRes = await sessionCharger(sessionCandidate.token, spec.priceUsdcMicro, {
        endpointId: spec.id,
        requestId,
      })
      if (!chargeRes.valid) {
        stats.sessionRejected += 1
        return build402Result(
          spec,
          stats,
          `Holosol session rejected (${chargeRes.reason ?? 'invalid_or_unfunded'})`,
          chargeRes.reason ?? 'session_invalid',
          reqOrigin,
        )
      }
      stats.sessionAccepted += 1
      const receipt: X402PaymentReceipt = {
        authKind: 'holosol-session',
        sessionTokenHash: sha256Hex(sessionCandidate.token).slice(0, 16),
        creditsRemaining: chargeRes.creditsRemaining,
        settledAt: timestampIso,
      }
      const ctx: X402HandlerContext = {
        ...(services ?? {}),
        requestId,
        endpointId: spec.id,
        path: spec.path,
        url: parsedUrl,
        headers: input.headers,
        payment: receipt,
        services,
      }
      const out = await executeHandlerSafe(spec, parsedBody.body, ctx)
      if (out.status >= 400) stats.handlerErrors += 1
      else stats.deliveredOk += 1
      const sessionHeaders: Record<string, string> = {
        ...makeBaseHeaders(spec),
        'x-ftl-x402-auth': 'holosol-session',
        'x-ftl-x402-charged-usdc-micro': String(spec.priceUsdcMicro),
      }
      if (chargeRes.creditsRemaining !== undefined) {
        sessionHeaders['x-holosol-credits-remaining'] = String(chargeRes.creditsRemaining)
      }
      return { status: out.status, headers: sessionHeaders, body: out.body }
    }

    // 3C. x402 v2 PAYMENT-SIGNATURE verification & settlement via pinned facilitator
    stats.paymentAttempts += 1
    const parsedPayment = parsePaymentSignatureHeader(rawPaymentHeader ?? '', spec, facilitators, cdp)
    if (!parsedPayment.ok) {
      stats.verifyFailed += 1
      return build402Result(
        spec,
        stats,
        `Invalid x402 payment (${parsedPayment.reason})`,
        parsedPayment.reason,
        reqOrigin,
      )
    }

    const { facilitator, paymentPayload, amount, network, asset } = parsedPayment
    const facStats = stats.byFacilitator[facilitator.id]
    const payloadHash = sha256Hex(paymentPayload.payload.transaction ?? JSON.stringify(paymentPayload.payload))

    if (settledReplaySet.has(payloadHash) || inFlightPayloadSet.has(payloadHash)) {
      stats.verifyFailed += 1
      facStats.verifyFail += 1
      return build402Result(spec, stats, 'Payment payload already settled or in flight', 'payment_replay', reqOrigin)
    }

    inFlightPayloadSet.add(payloadHash)
    try {
      const cleanPath = spec.path.startsWith('/') ? spec.path : `/${spec.path}`
      const resourceUrl = `${reqOrigin}${cleanPath}`
      const envelope = buildFacilitatorEnvelope(spec, resourceUrl, facilitator, paymentPayload, amount)

      // Step 1: Verify via pinned facilitator
      const verifyRes = await callFacilitatorVerify(facilitator, envelope)
      if (!verifyRes.isValid) {
        stats.verifyFailed += 1
        facStats.verifyFail += 1
        const safeReason = sanitizeText(verifyRes.invalidReason ?? 'verification_failed', fleetToken ? [fleetToken] : [])
        return build402Result(spec, stats, `Payment verification failed (${safeReason})`, safeReason, reqOrigin)
      }
      stats.verifySucceeded += 1
      facStats.verifyOk += 1

      const doSettle = async (): Promise<
        { ok: true; settle: X402SettleResult } | { ok: false; result: X402HttpResult }
      > => {
        const settleRes = await callFacilitatorSettle(facilitator, envelope)
        if (!settleRes.success || !settleRes.transaction) {
          stats.settleFailed += 1
          facStats.settleFail += 1
          const safeReason = sanitizeText(
            settleRes.errorReason ?? 'settlement_failed',
            fleetToken ? [fleetToken] : [],
          )
          return {
            ok: false,
            result: build402Result(spec, stats, `Payment settlement failed (${safeReason})`, safeReason, reqOrigin),
          }
        }
        if (settledReplaySet.has(settleRes.transaction)) {
          stats.settleFailed += 1
          facStats.settleFail += 1
          return {
            ok: false,
            result: build402Result(spec, stats, 'Transaction signature already settled', 'payment_replay', reqOrigin),
          }
        }
        rememberReplayKey(payloadHash)
        rememberReplayKey(settleRes.transaction)
        const settledAt = new Date(now()).toISOString()
        const paidMicro = Number(amount)
        stats.settleSucceeded += 1
        stats.lastSettledAt = settledAt
        stats.revenueUsdcMicro += Number.isSafeInteger(paidMicro) ? paidMicro : spec.priceUsdcMicro
        facStats.settleOk += 1
        facStats.revenueUsdcMicro += Number.isSafeInteger(paidMicro) ? paidMicro : spec.priceUsdcMicro
        return { ok: true, settle: settleRes }
      }

      let preSettled: X402SettleResult | undefined
      if (settleBeforeHandler) {
        const settled = await doSettle()
        if (!settled.ok) return settled.result
        preSettled = settled.settle
      }

      const receipt: X402PaymentReceipt = {
        authKind: 'x402',
        payer: preSettled?.payer ?? verifyRes.payer,
        facilitator: facilitator.id,
        facilitatorName: facilitator.name,
        facilitatorUrl: facilitator.url,
        network,
        asset,
        amount,
        transaction: preSettled?.transaction,
        settledAt: new Date(now()).toISOString(),
      }
      const ctx: X402HandlerContext = {
        ...(services ?? {}),
        requestId,
        endpointId: spec.id,
        path: spec.path,
        url: parsedUrl,
        headers: input.headers,
        payment: receipt,
        services,
      }

      // Step 2: Execute endpoint handler
      const out = await executeHandlerSafe(spec, parsedBody.body, ctx)
      if (out.status >= 400) {
        stats.handlerErrors += 1
        return {
          status: out.status,
          headers: {
            ...makeBaseHeaders(spec),
            'x-ftl-x402-auth': 'x402',
            'x-ftl-x402-facilitator': facilitator.id,
          },
          body: out.body,
        }
      }

      // Step 3: Settle via pinned facilitator on successful handler execution
      let finalSettle = preSettled
      if (!finalSettle) {
        const settled = await doSettle()
        if (!settled.ok) return settled.result
        finalSettle = settled.settle
      }

      stats.deliveredOk += 1
      const paymentResponse: X402PaymentResponse = {
        success: true,
        transaction: finalSettle.transaction!,
        network: finalSettle.network ?? network,
        payer: finalSettle.payer ?? verifyRes.payer,
        facilitator: facilitator.id,
        facilitatorUrl: facilitator.url,
        amount,
        asset,
      }
      const paymentResponseHeader = Buffer.from(JSON.stringify(paymentResponse), 'utf8').toString('base64')

      return {
        status: out.status,
        headers: {
          ...makeBaseHeaders(spec),
          'PAYMENT-RESPONSE': paymentResponseHeader,
          'x-ftl-x402-auth': 'x402',
          'x-ftl-x402-facilitator': facilitator.id,
        },
        body: out.body,
      }
    } finally {
      inFlightPayloadSet.delete(payloadHash)
    }
  }

  async function handleNodeHttp(
    req: IncomingMessage,
    res: ServerResponse,
    spec: X402EndpointSpec,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()
    let rawBody: Buffer | undefined
    if (method === 'POST') {
      const read = await readNodeRequestBody(req, maxBodyBytes)
      if (!read.ok) {
        const body = JSON.stringify({ error: { code: read.code, message: read.message } })
        res.writeHead(read.status, makeBaseHeaders(spec))
        res.end(body)
        return
      }
      rawBody = read.raw
    }

    const result = await handleRequest(spec, {
      method,
      url: req.url ?? spec.path,
      headers: req.headers,
      rawBody,
      remoteAddress: req.socket?.remoteAddress,
    })

    if (result.status === 204) {
      res.writeHead(204, result.headers)
      res.end()
      return
    }
    res.writeHead(result.status, result.headers)
    res.end(JSON.stringify(result.body))
  }

  function getStats(): X402FunnelSnapshot {
    const endpoints: Record<string, X402EndpointFunnelStats> = {}
    const totals = {
      requestsTotal: 0,
      challengesIssued: 0,
      paymentAttempts: 0,
      verifySucceeded: 0,
      verifyFailed: 0,
      settleSucceeded: 0,
      settleFailed: 0,
      sessionAccepted: 0,
      sessionRejected: 0,
      fleetBypassAccepted: 0,
      handlerErrors: 0,
      deliveredOk: 0,
      revenueUsdcMicro: 0,
      revenueUsd: 0,
    }
    for (const [id, row] of statsMap.entries()) {
      const snap = snapshotEndpointStats(row)
      endpoints[id] = snap
      totals.requestsTotal += snap.requestsTotal
      totals.challengesIssued += snap.challengesIssued
      totals.paymentAttempts += snap.paymentAttempts
      totals.verifySucceeded += snap.verifySucceeded
      totals.verifyFailed += snap.verifyFailed
      totals.settleSucceeded += snap.settleSucceeded
      totals.settleFailed += snap.settleFailed
      totals.sessionAccepted += snap.sessionAccepted
      totals.sessionRejected += snap.sessionRejected
      totals.fleetBypassAccepted += snap.fleetBypassAccepted
      totals.handlerErrors += snap.handlerErrors
      totals.deliveredOk += snap.deliveredOk
      totals.revenueUsdcMicro += snap.revenueUsdcMicro
    }
    totals.revenueUsd = Number((totals.revenueUsdcMicro / 1_000_000).toFixed(6))
    return { startedAt, totals, endpoints }
  }

  function getEndpointStats(endpointId: string): X402EndpointFunnelStats | null {
    const row = statsMap.get(endpointId)
    return row ? snapshotEndpointStats(row) : null
  }

  function resetStats(): void {
    statsMap.clear()
    settledReplaySet.clear()
    inFlightPayloadSet.clear()
    trialByIpHash.clear()
    startedAt = new Date(now()).toISOString()
  }

  return {
    handleRequest,
    handleNodeHttp,
    buildChallenge: (spec, errorReason) =>
      buildPaymentRequiredChallenge(spec, { publicOrigin, facilitators, error: errorReason, cdp }),
    getStats,
    getEndpointStats,
    resetStats,
  }
}

export interface X402Router {
  paywall: X402Paywall
  specs: readonly X402EndpointSpec[]
  match(pathname: string): X402EndpointSpec | undefined
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>
}

/**
 * Convenience router for mounting a list of X402EndpointSpec modules into FTL's http server.
 * Supports both `/api/x402/<slug>` and `/s/<token>/api/x402/<slug>` URLs.
 */
export function createX402Router(
  specs: readonly X402EndpointSpec[],
  options: X402PaywallOptions = {},
): X402Router {
  const paywall = createX402Paywall(options)
  const byPath = new Map<string, X402EndpointSpec>()
  for (const spec of specs) {
    byPath.set(spec.path, spec)
  }

  const match = (pathname: string): X402EndpointSpec | undefined => {
    const clean = pathname.replace(/\/+$/, '') || '/'
    const direct = byPath.get(clean)
    if (direct) return direct
    const stripped = extractSessionFromPath(clean)
    return byPath.get(stripped.normalizedPath.replace(/\/+$/, '') || '/')
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const rawUrl = req.url ?? '/'
    const pathname = new URL(rawUrl, FTL_PUBLIC_ORIGIN).pathname
    const spec = match(pathname)
    if (!spec) return false
    await paywall.handleNodeHttp(req, res, spec)
    return true
  }

  return { paywall, specs, match, handle }
}
