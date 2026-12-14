// Shared x402 v2 types and pinned Solana USDC rail constants for FTL micro-APIs.
// Owned by Slice 1 (paywall-core).

export const SOLANA_MAINNET_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' as const
export const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' as const
export const FTL_PAY_TO_OWNER = 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv' as const
export const FTL_PAY_TO_USDC_ATA = 'GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK' as const
export const BASE_MAINNET_CAIP2 = 'eip155:8453' as const
export const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const
export const FTL_PAY_TO_EVM = '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1' as const
export const LP_ZAP_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ' as const
export const HOLOSOL_CLAIM_URL = 'https://holosol.xyz/x402/claim' as const
export const HOLOSOL_SESSION_BASE_URL = 'https://holosol.xyz/s/' as const
export const FTL_PUBLIC_ORIGIN = 'https://ftl.holosol.xyz' as const
export const PAYMENT_REQUIRED_HEADER_MAX_BYTES = 12_288 as const
export const MIN_PRICE_USDC_MICRO = 100 as const
export const INTERNAL_BYPASS_TAG = 'stacc' as const

export type FacilitatorId = 'payai' | 'kobaru' | 'ultravioleta' | 'cdp'

export interface FacilitatorConfig {
  readonly id: FacilitatorId
  readonly name: string
  readonly url: string
  readonly feePayer: string
}

/**
 * Pinned 0-SOL-gas Solana USDC x402 v2 facilitators.
 * Paywall strictly resolves verification and settlement targets against this
 * allowlist (never fetching client-supplied URLs).
 */
export const PINNED_FACILITATORS: readonly FacilitatorConfig[] = [
  {
    id: 'payai',
    name: 'PayAI',
    url: 'https://facilitator.payai.network',
    feePayer: 'CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww',
  },
  {
    id: 'kobaru',
    name: 'Kobaru',
    url: 'https://facilitator.kobaru.io',
    feePayer: 'DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi',
  },
  {
    id: 'ultravioleta',
    name: 'Ultravioleta',
    url: 'https://facilitator.ultravioletadao.xyz',
    feePayer: 'F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq',
  },
] as const

export type X402AuthKind = 'x402' | 'holosol-session' | 'fleet-bypass' | 'trial'

export interface X402PaymentReceipt {
  authKind: X402AuthKind
  payer?: string
  tag?: string
  facilitator?: FacilitatorId
  facilitatorName?: string
  facilitatorUrl?: string
  network?: string
  asset?: string
  amount?: string
  transaction?: string
  sessionTokenHash?: string
  creditsRemaining?: number
  settledAt: string
}

export interface X402HandlerContext {
  requestId: string
  endpointId: string
  path: string
  url: URL
  headers: Record<string, string | string[] | undefined>
  payment: X402PaymentReceipt
  services?: Record<string, unknown>
  [key: string]: unknown
}

export interface X402EndpointSpec {
  id: string
  path: string // e.g. "/api/x402/lp-zap/in"
  method: 'POST'
  priceUsdcMicro: number // e.g. 500 (= $0.0005 USDC, >= 100)
  summary: string // 24..63 chars, leading action verb (pay v0.30.0 compliant)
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

export interface X402Resource {
  url: string
  description: string
  mimeType: 'application/json'
  serviceName?: string
  tags?: string[]
}

export interface X402PaymentRequirementsExtra {
  feePayer?: string
  name?: string
  version?: string
  facilitator: string
  facilitatorName: string
  payToAta?: string
  symbol: 'USDC'
  decimals: 6
  gasless: true
  gasCostSol?: 0
}

export interface X402PaymentRequirements {
  scheme: 'exact'
  network: typeof SOLANA_MAINNET_CAIP2 | typeof BASE_MAINNET_CAIP2
  amount: string
  asset: typeof SOLANA_USDC_MINT | typeof BASE_USDC_ADDRESS
  payTo: typeof FTL_PAY_TO_OWNER | typeof FTL_PAY_TO_EVM
  maxTimeoutSeconds: number
  extra: X402PaymentRequirementsExtra
}

export interface X402BazaarExtension {
  info: {
    input: {
      type: 'http'
      method: 'POST'
      bodyType: 'json'
      body: Record<string, unknown>
    }
    output: {
      type: 'json'
      example: Record<string, unknown>
    }
  }
  schema: Record<string, unknown>
}

export interface X402PaymentRequired {
  x402Version: 2
  error: string
  resource: X402Resource
  accepts: X402PaymentRequirements[]
  extensions: {
    bazaar: X402BazaarExtension
  }
}

export interface X402PaymentPayload {
  x402Version: 2
  resource?: Partial<X402Resource>
  accepted?: {
    scheme?: string
    network?: string
    amount?: string
    asset?: string
    payTo?: string
    maxTimeoutSeconds?: number
    extra?: Record<string, unknown>
  }
  payload: {
    transaction?: string
    signature?: string
    authorization?: Record<string, unknown>
    [key: string]: unknown
  }
}

/**
 * Exact x402 v2 verify/settle envelope accepted by all three pinned facilitators:
 * - Ultravioleta (x402-rs v2): reads top-level `paymentPayload`, `resource`, `accepted`
 * - PayAI & Kobaru (@x402/core v2): reads `paymentPayload` (with inner `resource`+`accepted`) and `paymentRequirements`
 */
export interface X402FacilitatorEnvelope {
  x402Version: 2
  paymentPayload: {
    x402Version: 2
    resource: X402Resource
    accepted: X402PaymentRequirements
    payload: {
      transaction: string
      [key: string]: unknown
    }
    extensions?: { bazaar: X402BazaarExtension }
  }
  paymentRequirements: X402PaymentRequirements
  resource: X402Resource
  accepted: X402PaymentRequirements
}

export interface X402VerifyResult {
  isValid: boolean
  payer?: string
  invalidReason?: string
  invalidMessage?: string
}

export interface X402SettleResult {
  success: boolean
  transaction?: string
  txHash?: string
  network?: string
  payer?: string
  errorReason?: string
  error?: string
}

export interface X402PaymentResponse {
  success: boolean
  transaction: string
  network: string
  payer?: string
  facilitator: FacilitatorId
  facilitatorUrl: string
  amount: string
  asset: string
}

export interface X402FacilitatorFunnelStats {
  verifyOk: number
  verifyFail: number
  settleOk: number
  settleFail: number
  revenueUsdcMicro: number
}

export interface X402EndpointFunnelStats {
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
  revenueUsd: number
  conversionRate: number
  paidConversionRate: number
  byFacilitator: Record<FacilitatorId, X402FacilitatorFunnelStats>
  lastRequestAt: string | null
  lastSettledAt: string | null
}

export interface X402FunnelSnapshot {
  startedAt: string
  totals: {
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
    revenueUsd: number
  }
  endpoints: Record<string, X402EndpointFunnelStats>
}

export interface X402SessionValidationResult {
  valid: boolean
  creditsRemaining?: number
  reason?: string
}

export type X402SessionValidator = (token: string) => Promise<X402SessionValidationResult>

/** Charges `priceUsdcMicro` against a Holosol prepaid session. Must debit on every call;
 * `valid: true` means the debit succeeded. */
export type X402SessionCharger = (
  token: string,
  priceUsdcMicro: number,
  meta: { endpointId: string; requestId: string },
) => Promise<X402SessionValidationResult>

export const HOLOSOL_SESSION_CHARGE_URL = 'https://rpc.holosol.xyz/x402/session/charge' as const

export interface X402PaywallOptions {
  publicOrigin?: string
  fleetToken?: string
  fetch?: typeof fetch
  facilitators?: readonly FacilitatorConfig[]
  facilitatorTimeoutMs?: number
  sessionTimeoutMs?: number
  /** Per-call session billing. Defaults to POST HOLOSOL_SESSION_CHARGE_URL with HOLOSOL_APP_CHARGE_TOKEN. */
  sessionCharger?: X402SessionCharger
  sessionChargeUrl?: string
  sessionChargeToken?: string
  maxBodyBytes?: number
  settleBeforeHandler?: boolean
  services?: Record<string, unknown>
  trialLimitPerIp?: number
  trialWindowMs?: number
  trialEligiblePaths?: readonly string[]
  now?: () => number
  /** Coinbase CDP facilitator (Base rail on routes >= its min price). Defaults to CDP_API_KEY_ID/SECRET env; null turns it off. */
  cdp?: import('./cdp.ts').CdpFacilitatorAuth | null
}

export interface X402RequestInput {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  rawBody?: string | Buffer
  remoteAddress?: string
  isMcpToolCall?: boolean
}

export interface X402HttpResult {
  status: number
  headers: Record<string, string>
  body: Record<string, unknown>
}

export interface X402ValidationIssue {
  field: string
  message: string
}
