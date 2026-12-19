// FTL x402 v2 Discovery Catalog, OpenAPI 3.1 (pay v0.30.0 compliant),
// Streamable HTTP MCP Server (/.well-known/mcp.json + GET/POST /mcp),
// and A2A Agent Card (/.well-known/agent-card.json) for https://ftl.holosol.xyz.
//
// Zero-custody discovery layer: dynamically adapts to the mounted X402EndpointSpec[]
// passed by api.ts (or uses DEFAULT_X402_ENDPOINTS when mounted standalone), never
// bypasses the x402 paywall, and never leaks secrets, stack traces, or raw IPs.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { redact } from '../config.ts'
import { programIds as solanaProgramIds } from '../solana/programs.ts'
import { formatWaresOneLiner, getDynamicWares, getWaresHeaders } from './wares.ts'

export const FTL_ORIGIN = 'https://ftl.holosol.xyz'
export const FTL_MIRROR_ORIGIN = 'https://ftl.lping.fun'
export const HOLOSOL_ORIGIN = 'https://holosol.xyz'
export const LP_ZAP_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
export const LP_ZAP_FEE_BPS = 1

export const SOLANA_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
export const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const SOLANA_TREASURY = 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv'
export const SOLANA_USDC_ATA = 'GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK'
export const SOLANA_USDT_ATA = '8VM3gbvNYd9LydmCcdtZwMgPuyLSzRzdeaEavK7SHfYn'
export const SOLANA_USDG_ATA = 'Dibtg6GPVibCrDdX3FEs5gBVQksziGeaVTuSNus4TZLC'
export const EVM_TREASURY = '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const CATALOG_VERSION = '2.0.0'

const MAX_MCP_BODY_BYTES = 32_768
const MAX_JSON_DEPTH = 12
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const LEADING_ACTION_VERBS = new Set([
  'analyze',
  'audit',
  'borrow',
  'build',
  'burn',
  'check',
  'claim',
  'close',
  'collect',
  'compile',
  'compose',
  'compound',
  'compute',
  'create',
  'decode',
  'deposit',
  'detect',
  'diagnose',
  'discover',
  'estimate',
  'execute',
  'extract',
  'fetch',
  'find',
  'generate',
  'get',
  'harvest',
  'inspect',
  'list',
  'migrate',
  'mint',
  'open',
  'parse',
  'plan',
  'query',
  'quote',
  'rank',
  'read',
  'rebalance',
  'repay',
  'resolve',
  'retrieve',
  'reverse',
  'route',
  'run',
  'scan',
  'search',
  'simulate',
  'stake',
  'submit',
  'swap',
  'trace',
  'transfer',
  'unstake',
  'unwind',
  'validate',
  'verify',
  'withdraw',
  'zap',
])

export interface X402FacilitatorInfo {
  name: string
  url: string
  healthy: boolean
  x402Version: 2
  zeroSolGas: boolean
  solanaFeePayer: string
  networks: string[]
}

// Healthy x402 v2 facilitators with 0-SOL-gas Solana USDC fee payers.
// Excludes v1-only facilitators (e.g. Mogami has 0 v2 kinds on /supported).
export const FTL_X402_FACILITATORS: readonly X402FacilitatorInfo[] = Object.freeze([
  {
    name: 'PayAI',
    url: 'https://facilitator.payai.network',
    healthy: true,
    x402Version: 2,
    zeroSolGas: true,
    solanaFeePayer: 'CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww',
    networks: [SOLANA_CAIP2],
  },
  {
    name: 'Kobaru',
    url: 'https://facilitator.kobaru.io',
    healthy: true,
    x402Version: 2,
    zeroSolGas: true,
    solanaFeePayer: 'DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi',
    networks: [SOLANA_CAIP2],
  },
  {
    name: 'Ultravioleta',
    url: 'https://facilitator.ultravioletadao.xyz',
    healthy: true,
    x402Version: 2,
    zeroSolGas: true,
    solanaFeePayer: 'F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq',
    networks: [SOLANA_CAIP2],
  },
])

export interface X402CatalogEndpoint {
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
  mcpToolName?: string
  dynamic?: boolean
  programId?: string
  confidence?: number
  source?: string
  handler?: (
    body: Record<string, unknown>,
    ctx: Record<string, unknown>,
  ) => Promise<{ status: number; body: Record<string, unknown> }>
}

/**
 * Dynamic x402 catalog entry emitted by server/src/x402/dynamic-spawner.ts
 * (getDynamicX402CatalogEntries) for greedy/opportunistically discovered
 * Solana program action clusters.
 */
export interface DynamicX402Entry {
  id?: string
  path: string
  method?: 'POST'
  summary: string
  description: string
  priceMicroUsdc?: number
  priceUsdcMicro?: number
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  inputExample?: Record<string, unknown>
  outputExample?: Record<string, unknown>
  mcpToolName?: string
  programId?: string
  programSlug?: string
  actionSlug?: string
  confidence?: number
  source?: string
  txSamples?: number
  tags?: string[]
}

export interface X402ToolExecutionInput {
  endpoint: X402CatalogEndpoint
  toolName: string
  args: Record<string, unknown>
  req: IncomingMessage
}

export interface X402ToolExecutionResult {
  status: number
  body: Record<string, unknown>
  paymentResponse?: Record<string, unknown>
  trial?: {
    active: boolean
    remaining: number
    limit: number
    claimUrl: string
  }
}

export interface FreeMcpToolSpec {
  name: string
  title: string
  description: string
  endpoint: string
  inputSchema: Record<string, unknown>
  execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>
}

export interface X402CatalogOptions {
  origin?: string
  mirrorOrigin?: string
  holosolOrigin?: string
  lpZapProgramId?: string
  venuesCount?: number
  endpoints?: readonly X402CatalogEndpoint[]
  dynamicEntries?: readonly DynamicX402Entry[]
  getDynamicEntries?: () => readonly DynamicX402Entry[]
  extraFreeMcpTools?: readonly FreeMcpToolSpec[]
  facilitators?: readonly X402FacilitatorInfo[]
  executeTool?: (input: X402ToolExecutionInput) => Promise<X402ToolExecutionResult | null>
}

const SAMPLE_WALLET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'
const SAMPLE_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'
const SAMPLE_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'
const SAMPLE_POOL_B = '7qbRF6YsyGuLUVs6Y1q64bdVrfe4ZcUUz1JRdoVNUJnm'
const SAMPLE_PROGRAM = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const SAMPLE_SIG = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d11111111111111111111111111111111111111111111'

// Canonical descriptors matching the specialized /api/x402/* micro-API suite.
// When api.ts mounts live X402EndpointSpec modules via createX402CatalogHandler({ endpoints }),
// the catalog dynamically renders every mounted spec verbatim.
export const DEFAULT_X402_ENDPOINTS: readonly X402CatalogEndpoint[] = Object.freeze([
  {
    id: 'lp-zap-in',
    path: '/api/x402/lp-zap/in',
    method: 'POST',
    priceUsdcMicro: 500,
    summary: 'Build atomic Solana LP zap-in composed transaction',
    description: 'Builds a 1-tx unsigned v0 atomic Solana LP zap-in composed through mainnet lp-zap (1 bp, 0 custody) with live simulation quote, CU, slippage, and fee disclosure.',
    tags: ['lp-zap', 'solana', 'defi'],
    inputExample: {
      wallet: SAMPLE_WALLET,
      tokenMint: SAMPLE_MINT,
      solLamports: '100000000',
      slippageBps: 100,
    },
    outputExample: {
      ok: true,
      programId: LP_ZAP_PROGRAM_ID,
      feeBps: LP_ZAP_FEE_BPS,
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      simulation: { ok: true, unitsConsumed: 185000 },
      disclosure: { feeBps: 1, slippageBps: 100, custody: 'unsigned-v0' },
    },
    inputSchema: {
      type: 'object',
      required: ['wallet', 'tokenMint', 'solLamports'],
      properties: {
        wallet: { type: 'string', description: 'Solana fee-payer and LP owner public key (base58).' },
        tokenMint: { type: 'string', description: 'Target Solana token mint address (base58).' },
        pool: { type: 'string', description: 'Optional explicit pool address across 37 indexed Solana DEXs.' },
        solLamports: { type: 'string', description: 'Input SOL amount in atomic lamports.' },
        slippageBps: { type: 'integer', minimum: 1, maximum: 5000, default: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'programId', 'feeBps', 'txBase64'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        feeBps: { type: 'integer' },
        txBase64: { type: 'string' },
        simulation: { type: 'object' },
        disclosure: { type: 'object' },
      },
    },
  },
  {
    id: 'lp-zap-out',
    path: '/api/x402/lp-zap/out',
    method: 'POST',
    priceUsdcMicro: 500,
    summary: 'Build atomic Solana LP zap-out unwind transaction',
    description: 'Builds a 1-tx unsigned v0 atomic Solana LP zap-out that withdraws liquidity and swaps legs back into SOL or USDC via mainnet lp-zap with live simulation.',
    tags: ['lp-zap', 'solana', 'defi'],
    inputExample: {
      wallet: SAMPLE_WALLET,
      pool: SAMPLE_POOL,
      percentBps: 10000,
      outputMint: SOLANA_USDC_MINT,
      slippageBps: 100,
    },
    outputExample: {
      ok: true,
      programId: LP_ZAP_PROGRAM_ID,
      feeBps: LP_ZAP_FEE_BPS,
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      estimatedOutAtomic: '24500000',
      simulation: { ok: true, unitsConsumed: 192000 },
    },
    inputSchema: {
      type: 'object',
      required: ['wallet', 'pool'],
      properties: {
        wallet: { type: 'string', description: 'LP owner public key (base58).' },
        pool: { type: 'string', description: 'Source Solana LP pool address (base58).' },
        position: { type: 'string', description: 'Optional CLMM/DLMM position account or NFT mint.' },
        percentBps: { type: 'integer', minimum: 1, maximum: 10000, default: 10000 },
        outputMint: { type: 'string', description: 'Target settlement mint (SOL or USDC).' },
        slippageBps: { type: 'integer', minimum: 1, maximum: 5000, default: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'programId', 'txBase64'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        feeBps: { type: 'integer' },
        txBase64: { type: 'string' },
        estimatedOutAtomic: { type: 'string' },
        simulation: { type: 'object' },
      },
    },
  },
  {
    id: 'lp-rebalance',
    path: '/api/x402/lp-zap/rebalance',
    method: 'POST',
    priceUsdcMicro: 800,
    summary: 'Build atomic Solana CLMM or DLMM range rebalance',
    description: 'Plans and builds an atomic CLMM/DLMM range rebalance (withdraw old range, re-ratio swap, open new range) in a composed lp-zap v0 transaction with live simulation.',
    tags: ['lp-zap', 'clmm', 'dlmm', 'solana'],
    inputExample: {
      wallet: SAMPLE_WALLET,
      pool: SAMPLE_POOL,
      position: SAMPLE_POOL_B,
      rangeWidthBps: 500,
      slippageBps: 100,
    },
    outputExample: {
      ok: true,
      programId: LP_ZAP_PROGRAM_ID,
      feeBps: LP_ZAP_FEE_BPS,
      plan: { withdrawPercentBps: 10000, rangeWidthBps: 500, steps: 3 },
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      simulation: { ok: true, unitsConsumed: 268000 },
    },
    inputSchema: {
      type: 'object',
      required: ['wallet', 'pool', 'position'],
      properties: {
        wallet: { type: 'string', description: 'Position owner public key (base58).' },
        pool: { type: 'string', description: 'CLMM or DLMM pool address (base58).' },
        position: { type: 'string', description: 'Active position address or NFT mint (base58).' },
        rangeWidthBps: { type: 'integer', minimum: 10, maximum: 20000, default: 500 },
        lowerTick: { type: 'integer' },
        upperTick: { type: 'integer' },
        slippageBps: { type: 'integer', minimum: 1, maximum: 5000, default: 100 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'programId', 'plan'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        feeBps: { type: 'integer' },
        plan: { type: 'object' },
        txBase64: { type: 'string' },
        simulation: { type: 'object' },
      },
    },
  },
  {
    id: 'lp-migrate',
    path: '/api/x402/lp-zap/migrate',
    method: 'POST',
    priceUsdcMicro: 1000,
    summary: 'Migrate Solana LP position across 37 DEX venues',
    description: 'Plans and builds a cross-venue atomic LP migration pulling liquidity from Venue A and depositing into Venue B across FTL 37 indexed Solana DEXs via lp-zap.',
    tags: ['lp-zap', 'migration', 'solana'],
    inputExample: {
      wallet: SAMPLE_WALLET,
      sourcePool: SAMPLE_POOL,
      targetPool: SAMPLE_POOL_B,
      percentBps: 10000,
      slippageBps: 150,
    },
    outputExample: {
      ok: true,
      programId: LP_ZAP_PROGRAM_ID,
      feeBps: LP_ZAP_FEE_BPS,
      sourceVenue: 'raydium-clmm',
      targetVenue: 'meteora-dlmm',
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      simulation: { ok: true, unitsConsumed: 312000 },
    },
    inputSchema: {
      type: 'object',
      required: ['wallet', 'sourcePool', 'targetPool'],
      properties: {
        wallet: { type: 'string', description: 'Position owner public key (base58).' },
        sourcePool: { type: 'string', description: 'Source DEX pool address (base58).' },
        targetPool: { type: 'string', description: 'Destination DEX pool address (base58).' },
        position: { type: 'string', description: 'Optional source position address.' },
        percentBps: { type: 'integer', minimum: 1, maximum: 10000, default: 10000 },
        slippageBps: { type: 'integer', minimum: 1, maximum: 5000, default: 150 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'programId', 'sourceVenue', 'targetVenue'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        feeBps: { type: 'integer' },
        sourceVenue: { type: 'string' },
        targetVenue: { type: 'string' },
        txBase64: { type: 'string' },
        simulation: { type: 'object' },
      },
    },
  },
  {
    id: 'composer-intent',
    path: '/api/x402/composer/intent',
    method: 'POST',
    priceUsdcMicro: 500,
    summary: 'Compile Solana intent into simulated atomic v0 tx',
    description: 'Compiles a natural-language Solana DeFi intent into an unsigned V0 atomic lp-zap transaction with live mainnet simulation, fresh builtAtMs, and verified program list.',
    tags: ['composer', 'intent', 'solana'],
    inputExample: {
      payer: SAMPLE_WALLET,
      intent: 'Swap 0.1 SOL into USDC and deposit into best SOL/USDC LP pool',
      slippageBps: 100,
    },
    outputExample: {
      ok: true,
      programId: LP_ZAP_PROGRAM_ID,
      builtAtMs: 1765606000000,
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      verifiedPrograms: [LP_ZAP_PROGRAM_ID],
      simulation: { ok: true, unitsConsumed: 145000 },
    },
    inputSchema: {
      type: 'object',
      required: ['payer', 'intent'],
      properties: {
        payer: { type: 'string', description: 'Transaction fee payer public key (base58).' },
        intent: { type: 'string', minLength: 4, maxLength: 500, description: 'Natural-language Solana execution intent.' },
        slippageBps: { type: 'integer', minimum: 1, maximum: 5000, default: 100 },
        maxSteps: { type: 'integer', minimum: 1, maximum: 8, default: 4 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'builtAtMs', 'verifiedPrograms'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        builtAtMs: { type: 'integer' },
        txBase64: { type: 'string' },
        verifiedPrograms: { type: 'array', items: { type: 'string' } },
        simulation: { type: 'object' },
      },
    },
  },
  {
    id: 'composer-batch',
    path: '/api/x402/composer/batch',
    method: 'POST',
    priceUsdcMicro: 400,
    summary: 'Compose up to 8 Solana CPI steps atomically',
    description: 'Wraps up to 8 Solana instructions into a single atomic lp-zap v4 V0 transaction with dynamic delta-patching, strict self-compose rejection, and live mainnet simulation.',
    tags: ['composer', 'batch', 'solana'],
    inputExample: {
      payer: SAMPLE_WALLET,
      instructions: [
        {
          programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
          accounts: [{ pubkey: SAMPLE_WALLET, isSigner: true, isWritable: false }],
          dataBase64: 'ZnRsLXg0MDI=',
        },
      ],
    },
    outputExample: {
      ok: true,
      composed: true,
      programId: LP_ZAP_PROGRAM_ID,
      stepCount: 1,
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
      simulation: { ok: true, unitsConsumed: 22787 },
    },
    inputSchema: {
      type: 'object',
      required: ['payer', 'instructions'],
      properties: {
        payer: { type: 'string', description: 'Transaction fee payer public key (base58).' },
        instructions: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            required: ['programId', 'accounts'],
            properties: {
              programId: { type: 'string' },
              accounts: { type: 'array' },
              dataBase64: { type: 'string' },
            },
          },
        },
        deltas: { type: 'array', maxItems: 8 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'composed', 'stepCount'],
      properties: {
        ok: { type: 'boolean' },
        composed: { type: 'boolean' },
        programId: { type: 'string' },
        stepCount: { type: 'integer' },
        txBase64: { type: 'string' },
        simulation: { type: 'object' },
      },
    },
  },
  {
    id: 'composer-learn',
    path: '/api/x402/composer/learn',
    method: 'POST',
    priceUsdcMicro: 800,
    summary: 'Analyze Solana programs via IDL and live txs',
    description: 'Greedy parallel Solana program reverse-engineer combining Anchor/shipped IDL inflate, ProgramData inspection, recent tx sampling, recurring discriminators, CPI callees, and atomic recipes.',
    tags: ['composer', 'idl', 'research', 'solana'],
    inputExample: {
      programId: SAMPLE_PROGRAM,
      limit: 10,
    },
    outputExample: {
      ok: true,
      programId: SAMPLE_PROGRAM,
      idlFound: true,
      discriminators: ['f8c69e91e17587c8'],
      cpiCallees: ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'],
      recipes: [],
    },
    inputSchema: {
      type: 'object',
      required: ['programId'],
      properties: {
        programId: { type: 'string', description: 'Target Solana program public key (base58).' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'programId'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        idlFound: { type: 'boolean' },
        discriminators: { type: 'array', items: { type: 'string' } },
        cpiCallees: { type: 'array', items: { type: 'string' } },
        recipes: { type: 'array' },
      },
    },
  },
  {
    id: 'composer-diagnose',
    path: '/api/x402/composer/diagnose',
    method: 'POST',
    priceUsdcMicro: 300,
    summary: 'Diagnose failed Solana transaction and fix plan',
    description: 'Performs failed Solana transaction forensics by decoding program error codes, missing ATAs, compute exhaustion, expired blockhashes, and slippage failures into an actionable fix plan.',
    tags: ['composer', 'forensics', 'solana'],
    inputExample: {
      signature: SAMPLE_SIG,
    },
    outputExample: {
      ok: true,
      category: 'slippage_exceeded',
      programId: SAMPLE_PROGRAM,
      errorCode: 6001,
      fixPlan: ['Increase slippageBps from 50 to 150', 'Refresh quote with latest pool reserves'],
    },
    inputSchema: {
      type: 'object',
      properties: {
        signature: { type: 'string', description: 'Mainnet Solana transaction signature (base58).' },
        txBase64: { type: 'string', description: 'Optional raw base64 serialized transaction to simulate and diagnose.' },
        logs: { type: 'array', maxItems: 64, items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'category', 'fixPlan'],
      properties: {
        ok: { type: 'boolean' },
        category: { type: 'string' },
        programId: { type: 'string' },
        errorCode: { type: 'integer' },
        fixPlan: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    id: 'swap-atomic',
    path: '/api/x402/swap/atomic',
    method: 'POST',
    priceUsdcMicro: 200,
    summary: 'Quote and build 37-DEX atomic Solana swap tx',
    description: 'Quotes and builds direct 1-hop or composed 2-hop atomic Solana swaps across FTL 37 indexed DEX venues via SOLANA_SELF_ROUTER and mainnet lp-zap with zero external aggregator API keys.',
    tags: ['swap', 'router', 'solana'],
    inputExample: {
      wallet: SAMPLE_WALLET,
      inputMint: 'So11111111111111111111111111111111111111112',
      outputMint: SOLANA_USDC_MINT,
      amountAtomic: '100000000',
      slippageBps: 50,
    },
    outputExample: {
      ok: true,
      hops: 1,
      venue: 'orca',
      outAmountAtomic: '18540000',
      priceImpactBps: 4,
      txBase64: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==',
    },
    inputSchema: {
      type: 'object',
      required: ['inputMint', 'outputMint', 'amountAtomic'],
      properties: {
        wallet: { type: 'string', description: 'Optional swapper public key to build unsigned v0 tx.' },
        inputMint: { type: 'string', description: 'Input SPL/Token-2022 mint (base58).' },
        outputMint: { type: 'string', description: 'Output SPL/Token-2022 mint (base58).' },
        amountAtomic: { type: 'string', description: 'Input amount in atomic units.' },
        slippageBps: { type: 'integer', minimum: 1, maximum: 5000, default: 50 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'hops', 'outAmountAtomic'],
      properties: {
        ok: { type: 'boolean' },
        hops: { type: 'integer' },
        venue: { type: 'string' },
        outAmountAtomic: { type: 'string' },
        priceImpactBps: { type: 'number' },
        txBase64: { type: 'string' },
      },
    },
  },
  {
    id: 'pools-hot',
    path: '/api/x402/pools/hot',
    method: 'POST',
    priceUsdcMicro: 200,
    summary: 'Fetch live 37-DEX Solana LP firehose alpha pools',
    description: 'Returns a real-time snapshot of hot Solana LP pools across 37 DEX venues including velocity, hourly quote inflow, young-pool flags, and venue/minInflow filters.',
    tags: ['pools', 'alpha', 'firehose', 'solana'],
    inputExample: {
      hours: 6,
      limit: 20,
      minInflowQuote: 10,
    },
    outputExample: {
      ok: true,
      venuesCount: 37,
      count: 1,
      pools: [
        {
          pool: SAMPLE_POOL,
          token: SAMPLE_MINT,
          venue: 'meteora-dlmm',
          inflowPerHour: 42.5,
          youngPool: true,
        },
      ],
    },
    inputSchema: {
      type: 'object',
      properties: {
        venue: { type: 'string', description: 'Optional DEX venue slug filter.' },
        hours: { type: 'integer', minimum: 1, maximum: 72, default: 6 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        minInflowQuote: { type: 'number', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'count', 'pools'],
      properties: {
        ok: { type: 'boolean' },
        venuesCount: { type: 'integer' },
        count: { type: 'integer' },
        pools: { type: 'array' },
      },
    },
  },
  {
    id: 'wallets-top-lps',
    path: '/api/x402/wallets/top-lps',
    method: 'POST',
    priceUsdcMicro: 300,
    summary: 'Fetch top Solana LP whale leaderboard and signals',
    description: 'Returns real-time top Solana LP whale wallets ranked by hit rate, inflows, and active pools with copy-LP signal parameters ready for /api/x402/lp-zap/in.',
    tags: ['wallets', 'leaderboard', 'alpha', 'solana'],
    inputExample: {
      limit: 15,
      minTokens: 3,
    },
    outputExample: {
      ok: true,
      count: 1,
      wallets: [
        {
          address: SAMPLE_WALLET,
          hits: 14,
          tokens: 18,
          topVenue: 'meteora-dlmm',
          copyZapParams: { pool: SAMPLE_POOL, tokenMint: SAMPLE_MINT },
        },
      ],
    },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        minTokens: { type: 'integer', minimum: 1, maximum: 1000, default: 3 },
        venue: { type: 'string', description: 'Optional primary venue filter.' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'count', 'wallets'],
      properties: {
        ok: { type: 'boolean' },
        count: { type: 'integer' },
        wallets: { type: 'array' },
      },
    },
  },
  {
    id: 'holdings-xray',
    path: '/api/x402/holdings/xray',
    method: 'POST',
    priceUsdcMicro: 300,
    summary: 'Inspect Solana wallet holdings and 37-DEX LPs',
    description: 'Inspects a Solana wallet in one call returning SPL/Token-2022 balances, active LP positions across 37 DEX venues, DAS metadata, and atomic unwind previews.',
    tags: ['holdings', 'wallet', 'portfolio', 'solana'],
    inputExample: {
      wallet: SAMPLE_WALLET,
      includeUnwindPreview: true,
    },
    outputExample: {
      ok: true,
      wallet: SAMPLE_WALLET,
      solBalanceLamports: '1500000000',
      tokens: [],
      lpPositions: [],
    },
    inputSchema: {
      type: 'object',
      required: ['wallet'],
      properties: {
        wallet: { type: 'string', description: 'Target Solana wallet public key (base58).' },
        includeUnwindPreview: { type: 'boolean', default: true },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'wallet', 'tokens', 'lpPositions'],
      properties: {
        ok: { type: 'boolean' },
        wallet: { type: 'string' },
        solBalanceLamports: { type: 'string' },
        tokens: { type: 'array' },
        lpPositions: { type: 'array' },
      },
    },
  },
  {
    id: 'token-safety',
    path: '/api/x402/token/safety',
    method: 'POST',
    priceUsdcMicro: 300,
    summary: 'Audit Solana token mint safety and 37-DEX depth',
    description: 'Runs a live Solana token mint safety audit covering mint/freeze authorities, Token-2022 transfer fees and extensions, top-holder concentration, and 37-DEX LP depth.',
    tags: ['token', 'safety', 'audit', 'solana'],
    inputExample: {
      mint: SAMPLE_MINT,
    },
    outputExample: {
      ok: true,
      mint: SAMPLE_MINT,
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      token2022Extensions: [],
      top10HolderPct: 14.2,
      riskScore: 12,
    },
    inputSchema: {
      type: 'object',
      required: ['mint'],
      properties: {
        mint: { type: 'string', description: 'Solana SPL or Token-2022 mint address (base58).' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'mint', 'riskScore'],
      properties: {
        ok: { type: 'boolean' },
        mint: { type: 'string' },
        mintAuthorityRevoked: { type: 'boolean' },
        freezeAuthorityRevoked: { type: 'boolean' },
        token2022Extensions: { type: 'array', items: { type: 'string' } },
        top10HolderPct: { type: 'number' },
        riskScore: { type: 'number' },
      },
    },
  },
  {
    id: 'idl-decode',
    path: '/api/x402/idl/decode',
    method: 'POST',
    priceUsdcMicro: 200,
    summary: 'Decode raw Solana instruction data with IDLs',
    description: 'Fetches shipped 37-DEX IDLs or inflates on-chain Anchor IDL PDAs to decode raw base64 or hex Solana instruction payloads into named instructions and typed args.',
    tags: ['idl', 'decode', 'solana'],
    inputExample: {
      programId: SAMPLE_PROGRAM,
      dataBase64: 'f8c69e91e17587c8',
    },
    outputExample: {
      ok: true,
      programId: SAMPLE_PROGRAM,
      idlSource: 'shipped',
      instructionName: 'swap',
      args: {},
    },
    inputSchema: {
      type: 'object',
      required: ['programId'],
      properties: {
        programId: { type: 'string', description: 'Solana program public key (base58).' },
        dataBase64: { type: 'string', description: 'Raw instruction bytes encoded as base64.' },
        dataHex: { type: 'string', description: 'Optional raw instruction bytes encoded as hex.' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['ok', 'programId'],
      properties: {
        ok: { type: 'boolean' },
        programId: { type: 'string' },
        idlSource: { type: 'string' },
        instructionName: { type: 'string' },
        args: { type: 'object' },
      },
    },
  },
])

export function formatMicroUsdcToUsd(priceUsdcMicro: number): string {
  const safe = Math.max(100, Math.round(priceUsdcMicro))
  const whole = Math.floor(safe / 1_000_000)
  const frac = String(safe % 1_000_000).padStart(6, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : `${whole}.00`
}

export function mcpToolNameForEndpoint(ep: Pick<X402CatalogEndpoint, 'id' | 'mcpToolName'>): string {
  if (typeof ep.mcpToolName === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(ep.mcpToolName)) {
    return ep.mcpToolName
  }
  const slug = ep.id.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return slug.startsWith('ftl_') ? slug : `ftl_${slug}`
}

export function operationIdForEndpoint(ep: Pick<X402CatalogEndpoint, 'id'>): string {
  const parts = ep.id.split(/[^a-zA-Z0-9]+/).filter(Boolean)
  if (!parts.length) return 'ftlX402Call'
  return parts
    .map((p, idx) => (idx === 0 ? p.toLowerCase() : p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()))
    .join('')
}

export function isValidPaySummary(summary: string): boolean {
  if (typeof summary !== 'string') return false
  const trimmed = summary.trim()
  if (trimmed.length < 24 || trimmed.length > 63) return false
  const firstWord = trimmed.split(/[\s-]+/, 1)[0]?.toLowerCase() ?? ''
  return LEADING_ACTION_VERBS.has(firstWord)
}

export function normalizePaySummary(summary: string, fallbackId: string): string {
  let s = (summary ?? '').replace(/\s+/g, ' ').trim()
  const firstWord = s.split(/[\s-]+/, 1)[0]?.toLowerCase() ?? ''
  if (!LEADING_ACTION_VERBS.has(firstWord)) {
    s = `Execute ${s || fallbackId} on Solana`
  } else if (s.length > 0) {
    s = s.charAt(0).toUpperCase() + s.slice(1)
  }
  if (s.length < 24) {
    s = `${s} on Solana mainnet via FTL`
  }
  if (s.length > 63) {
    s = s.slice(0, 63).replace(/\s+\S*$/, '').trim()
    if (s.length < 24) s = s.slice(0, 63).trim()
  }
  return s
}

export function validateEndpointSpec(ep: X402CatalogEndpoint): string[] {
  const issues: string[] = []
  if (!ep.id || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(ep.id)) issues.push(`invalid id: ${String(ep.id)}`)
  if (!ep.path || !ep.path.startsWith('/api/x402/') || /[{}*]/.test(ep.path)) {
    issues.push(`path must be concrete under /api/x402/: ${String(ep.path)}`)
  }
  if (ep.method !== 'POST') issues.push(`method must be POST for ${ep.id}`)
  if (!Number.isSafeInteger(ep.priceUsdcMicro) || ep.priceUsdcMicro < 100) {
    issues.push(`priceUsdcMicro must be integer >= 100 for ${ep.id}`)
  }
  if (!isValidPaySummary(ep.summary)) {
    issues.push(`summary must be 24..63 chars with leading action verb for ${ep.id}: "${ep.summary}" (${ep.summary.length})`)
  }
  if (!ep.inputSchema || typeof ep.inputSchema !== 'object') issues.push(`missing inputSchema for ${ep.id}`)
  if (!ep.outputSchema || typeof ep.outputSchema !== 'object') issues.push(`missing outputSchema for ${ep.id}`)
  if (!ep.inputExample || typeof ep.inputExample !== 'object' || Array.isArray(ep.inputExample)) {
    issues.push(`missing inputExample for ${ep.id}`)
  }
  if (!ep.outputExample || typeof ep.outputExample !== 'object' || Array.isArray(ep.outputExample)) {
    issues.push(`missing outputExample for ${ep.id}`)
  }
  return issues
}

function normalizeOrigin(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).replace(/\/+$/, '')
}

function synthesizeExampleFromSchema(schema: Record<string, unknown> | undefined, fallback: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || !schema.properties || typeof schema.properties !== 'object') {
    return fallback
  }
  const out: Record<string, unknown> = {}
  const props = schema.properties as Record<string, Record<string, unknown>>
  const reqSet = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === 'string') : [])
  for (const [k, def] of Object.entries(props)) {
    if (!def || typeof def !== 'object') continue
    if (reqSet.size > 0 && !reqSet.has(k) && Object.keys(out).length >= 4) continue
    if ('example' in def && def.example !== undefined) { out[k] = def.example; continue }
    if ('default' in def && def.default !== undefined) { out[k] = def.default; continue }
    const kl = k.toLowerCase()
    if (def.type === 'integer' || def.type === 'number') out[k] = kl.includes('bps') ? 100 : 1
    else if (def.type === 'boolean') out[k] = true
    else if (def.type === 'array') out[k] = []
    else if (def.type === 'object') out[k] = {}
    else if (kl.includes('wallet') || kl.includes('payer') || kl.includes('owner')) out[k] = SAMPLE_WALLET
    else if (kl.includes('mint') || kl.includes('token')) out[k] = SAMPLE_MINT
    else if (kl.includes('pool')) out[k] = SAMPLE_POOL
    else if (kl.includes('program')) out[k] = SAMPLE_PROGRAM
    else if (kl.includes('amount') || kl.includes('lamport')) out[k] = '100000000'
    else out[k] = 'sample'
  }
  return Object.keys(out).length > 0 ? out : fallback
}

function normalizeDynamicEntry(
  raw: DynamicX402Entry,
  lpZapProgramId: string,
): X402CatalogEndpoint | null {
  if (!raw || typeof raw !== 'object') return null
  const p = typeof raw.path === 'string' ? raw.path.trim() : ''
  if (!p.startsWith('/api/x402/') || /[{}*\s]/.test(p)) return null
  if (raw.programId === LP_ZAP_PROGRAM_ID || raw.programId === lpZapProgramId) return null
  const micro = Number(raw.priceMicroUsdc ?? raw.priceUsdcMicro ?? 500)
  if (!Number.isSafeInteger(micro) || micro < 100) return null
  const derivedSlug = p
    .replace(/^\/api\/x402\/(?:d|discovered)\//, 'dyn-')
    .replace(/^\/api\/x402\//, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  const id = typeof raw.id === 'string' && /^[a-z0-9][a-z0-9-]{1,63}$/.test(raw.id)
    ? raw.id
    : (derivedSlug || 'dyn-action')
  const inputSchema = isPlainObject(raw.inputSchema) ? raw.inputSchema : { type: 'object', properties: {} }
  const outputSchema = isPlainObject(raw.outputSchema) ? raw.outputSchema : { type: 'object', properties: { ok: { type: 'boolean' } } }
  const inputExample = isPlainObject(raw.inputExample)
    ? raw.inputExample
    : synthesizeExampleFromSchema(inputSchema, { wallet: SAMPLE_WALLET })
  const outputExample = isPlainObject(raw.outputExample)
    ? raw.outputExample
    : synthesizeExampleFromSchema(outputSchema, { ok: true, simOk: true, holosolRpcHandled: true })
  const baseTags = Array.isArray(raw.tags) && raw.tags.length > 0
    ? raw.tags.filter((t): t is string => typeof t === 'string' && t.length > 0).slice(0, 6)
    : ['discovered', 'composer', 'solana']
  return {
    id,
    path: p,
    method: 'POST',
    priceUsdcMicro: micro,
    summary: normalizePaySummary(raw.summary, id),
    description: typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim()
      : `Dynamically discovered atomic Solana composer action at ${p}.`,
    tags: baseTags,
    inputExample,
    outputExample,
    inputSchema,
    outputSchema,
    mcpToolName: typeof raw.mcpToolName === 'string' ? raw.mcpToolName : undefined,
    dynamic: true,
    programId: typeof raw.programId === 'string' ? raw.programId : undefined,
    confidence: typeof raw.confidence === 'number' ? raw.confidence : undefined,
    source: typeof raw.source === 'string' ? raw.source : undefined,
  }
}

function resolveOptions(options?: X402CatalogOptions) {
  const origin = normalizeOrigin(options?.origin, FTL_ORIGIN)
  const mirrorOrigin = normalizeOrigin(options?.mirrorOrigin, FTL_MIRROR_ORIGIN)
  const holosolOrigin = normalizeOrigin(options?.holosolOrigin, HOLOSOL_ORIGIN)
  const lpZapProgramId = options?.lpZapProgramId ?? LP_ZAP_PROGRAM_ID
  const venuesCount = options?.venuesCount ?? solanaProgramIds.length
  const staticEndpoints = options?.endpoints && options.endpoints.length > 0 ? options.endpoints : DEFAULT_X402_ENDPOINTS

  const rawDynamic: DynamicX402Entry[] = []
  if (Array.isArray(options?.dynamicEntries)) rawDynamic.push(...options.dynamicEntries)
  if (typeof options?.getDynamicEntries === 'function') {
    try {
      const live = options.getDynamicEntries()
      if (Array.isArray(live)) rawDynamic.push(...live)
    } catch {
      // Fail open on dynamic spawner errors so static catalog stays healthy.
    }
  }

  const seenPaths = new Set<string>(staticEndpoints.map(e => e.path))
  const seenIds = new Set<string>(staticEndpoints.map(e => e.id))
  const dynamicEndpoints: X402CatalogEndpoint[] = []
  for (const raw of rawDynamic) {
    const ep = normalizeDynamicEntry(raw, lpZapProgramId)
    if (!ep || seenPaths.has(ep.path)) continue
    if (seenIds.has(ep.id)) ep.id = `${ep.id}-${dynamicEndpoints.length + 1}`
    seenPaths.add(ep.path)
    seenIds.add(ep.id)
    dynamicEndpoints.push(ep)
  }

  const endpoints: readonly X402CatalogEndpoint[] = [...staticEndpoints, ...dynamicEndpoints]
  const facilitators = (options?.facilitators && options.facilitators.length > 0
    ? options.facilitators
    : FTL_X402_FACILITATORS
  ).filter(f => f.x402Version === 2 && f.healthy)
  return {
    origin,
    mirrorOrigin,
    holosolOrigin,
    lpZapProgramId,
    venuesCount,
    staticCount: staticEndpoints.length,
    dynamicCount: dynamicEndpoints.length,
    endpoints,
    facilitators,
  }
}

function buildAcceptsForAmount(
  amountMicro: number,
  facilitators: readonly X402FacilitatorInfo[],
) {
  const priceUsd = formatMicroUsdcToUsd(amountMicro)
  const rails: Record<string, unknown>[] = facilitators.map(fac => ({
    scheme: 'exact',
    network: SOLANA_CAIP2,
    amount: String(amountMicro),
    asset: SOLANA_USDC_MINT,
    payTo: SOLANA_TREASURY,
    maxTimeoutSeconds: 60,
    extra: {
      feePayer: fac.solanaFeePayer,
      facilitator: fac.url,
      facilitatorName: fac.name,
      payToAta: SOLANA_USDC_ATA,
      symbol: 'USDC',
      decimals: 6,
      priceUsd,
      zeroSolGas: fac.zeroSolGas,
    },
  }))
  const evmFac = facilitators.find(f => f.id === 'payai') ?? facilitators[0]
  if (evmFac) {
    rails.push({
      scheme: 'exact',
      network: 'eip155:8453',
      amount: String(amountMicro),
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1',
      maxTimeoutSeconds: 60,
      extra: {
        name: 'USD Coin',
        version: '2',
        facilitator: evmFac.url,
        facilitatorName: evmFac.name,
        symbol: 'USDC',
        decimals: 6,
        priceUsd,
        gasless: true,
      },
    })
  }
  return rails
}

export function buildBazaarExtension(ep: X402CatalogEndpoint) {
  return {
    bazaar: {
      info: {
        input: {
          type: 'http',
          method: ep.method,
          bodyType: 'json',
          body: ep.inputExample,
        },
        output: {
          type: 'json',
          example: ep.outputExample,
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
              method: { type: 'string', enum: [ep.method] },
              bodyType: { type: 'string', enum: ['json'] },
              body: ep.inputSchema,
            },
            required: ['type', 'method', 'bodyType', 'body'],
            additionalProperties: false,
          },
          output: {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'json' },
              example: ep.outputSchema,
            },
            required: ['type'],
          },
        },
        required: ['input'],
      },
    },
  }
}

export function buildWellKnownX402(options?: X402CatalogOptions) {
  const cfg = resolveOptions(options)
  const resources = cfg.endpoints.map(ep => `${cfg.origin}${ep.path}`)
  const minMicro = Math.min(...cfg.endpoints.map(ep => ep.priceUsdcMicro))
  const maxMicro = Math.max(...cfg.endpoints.map(ep => ep.priceUsdcMicro))

  return {
    // Dual v1 + v2 discovery contract
    version: 1,
    resources,
    x402Version: 2,
    brand: 'FTL (Powered by Holosol)',
    site: cfg.origin,
    mirror: cfg.mirrorOrigin,
    poweredBy: cfg.holosolOrigin,
    lpZap: {
      programId: cfg.lpZapProgramId,
      feeBps: LP_ZAP_FEE_BPS,
      custody: 'non-custodial-unsigned-v0',
      selfComposeAllowed: false,
      venuesCount: cfg.venuesCount,
    },
    endpointCounts: {
      total: cfg.endpoints.length,
      core: cfg.staticCount,
      discovered: cfg.dynamicCount,
    },
    pricing: {
      currency: 'USDC',
      decimals: 6,
      network: SOLANA_CAIP2,
      asset: SOLANA_USDC_MINT,
      minPriceUsdcMicro: minMicro,
      maxPriceUsdcMicro: maxMicro,
      minPriceUsd: formatMicroUsdcToUsd(minMicro),
      maxPriceUsd: formatMicroUsdcToUsd(maxMicro),
    },
    accepts: buildAcceptsForAmount(minMicro, cfg.facilitators),
    facilitators: cfg.facilitators.map(f => ({
      name: f.name,
      url: f.url,
      healthy: f.healthy,
      x402Version: f.x402Version,
      zeroSolGas: f.zeroSolGas,
      solanaFeePayer: f.solanaFeePayer,
      networks: f.networks,
    })),
    endpoints: cfg.endpoints.map(ep => ({
      id: ep.id,
      path: ep.path,
      url: `${cfg.origin}${ep.path}`,
      method: ep.method,
      summary: normalizePaySummary(ep.summary, ep.id),
      description: ep.description,
      tags: ep.tags,
      mcpTool: mcpToolNameForEndpoint(ep),
      priceUsdcMicro: ep.priceUsdcMicro,
      priceUsd: formatMicroUsdcToUsd(ep.priceUsdcMicro),
      ...(ep.dynamic ? { dynamic: true, programId: ep.programId, confidence: ep.confidence } : {}),
      accepts: buildAcceptsForAmount(ep.priceUsdcMicro, cfg.facilitators),
      extensions: buildBazaarExtension(ep),
    })),
    extensions: buildBazaarExtension(cfg.endpoints[0]),
    zeroSdkPlainUrl: {
      claimEndpoint: `${cfg.holosolOrigin}/x402/claim`,
      sessionHeader: 'X-Holosol-Session',
      sessionUrlTemplate: `${cfg.holosolOrigin}/s/{token}`,
      solanaTreasury: SOLANA_TREASURY,
      solanaUsdcAta: SOLANA_USDC_ATA,
      solanaUsdtAta: SOLANA_USDT_ATA,
      solanaUsdgAta: SOLANA_USDG_ATA,
      evmTreasury: EVM_TREASURY,
      acceptedAssets: ['SOL', 'USDC', 'USDT', 'USDG'],
    },
    discovery: {
      x402: `${cfg.origin}/.well-known/x402.json`,
      x402Alias: `${cfg.origin}/.well-known/x402`,
      openapi: `${cfg.origin}/openapi.json`,
      mcpManifest: `${cfg.origin}/.well-known/mcp.json`,
      mcpEndpoint: `${cfg.origin}/mcp`,
      agentCard: `${cfg.origin}/.well-known/agent-card.json`,
      agentJson: `${cfg.origin}/.well-known/agent.json`,
      llmsTxt: `${cfg.origin}/llms.txt`,
      holosolX402: `${cfg.holosolOrigin}/.well-known/x402.json`,
      pulse: `${cfg.holosolOrigin}/pulse`,
      hx402Mint: 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D',
      hx402Decode: `${cfg.holosolOrigin}/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D`,
    },
  }
}

export function buildOpenApiSpec(options?: X402CatalogOptions) {
  const cfg = resolveOptions(options)
  const paths: Record<string, Record<string, unknown>> = {}

  for (const ep of cfg.endpoints) {
    const priceUsd = formatMicroUsdcToUsd(ep.priceUsdcMicro)
    const summary = normalizePaySummary(ep.summary, ep.id)
    paths[ep.path] = {
      post: {
        operationId: operationIdForEndpoint(ep),
        summary,
        description: ep.description,
        tags: ep.tags,
        security: [],
        'x-payment-info': {
          protocols: ['x402'],
          price: {
            mode: 'fixed',
            currency: 'USD',
            amount: priceUsd,
          },
        },
        'x-x402': {
          paid: true,
          version: 2,
          network: SOLANA_CAIP2,
          asset: SOLANA_USDC_MINT,
          priceUsdcMicro: ep.priceUsdcMicro,
          priceUsd,
          payTo: SOLANA_TREASURY,
          payToAta: SOLANA_USDC_ATA,
          zeroSolGas: true,
        },
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: ep.inputSchema,
              example: ep.inputExample,
            },
          },
        },
        responses: {
          '200': {
            description: `${summary} result with x402 settlement receipt`,
            headers: {
              'PAYMENT-RESPONSE': {
                $ref: '#/components/headers/PAYMENT-RESPONSE',
              },
            },
            content: {
              'application/json': {
                schema: ep.outputSchema,
                example: ep.outputExample,
              },
            },
          },
          '400': {
            description: 'Structured validation error (invalid pubkey, disallowed self-compose, or bounded limit exceeded)',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/X402ErrorBody',
                },
              },
            },
          },
          '402': {
            description: 'x402 v2 Payment Required with base64 PAYMENT-REQUIRED header (<= 12 KiB)',
            headers: {
              'PAYMENT-REQUIRED': {
                $ref: '#/components/headers/PAYMENT-REQUIRED',
              },
            },
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/X402PaymentRequiredBody',
                },
              },
            },
          },
        },
      },
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'FTL Solana LP & Atomic Composer x402 v2 API',
      version: CATALOG_VERSION,
      description: `Pay-per-call Solana LP zap, atomic multi-step CPI composer (mainnet lp-zap ${cfg.lpZapProgramId}, ${LP_ZAP_FEE_BPS} bp, 0 custody), 37-DEX swap router, firehose alpha, wallet x-ray, mint safety, and IDL decoding over x402 v2.`,
      contact: {
        url: cfg.origin,
      },
      'x-guidance': `Pay per call over x402 v2 (0 SOL gas Solana USDC via PayAI, Kobaru, or Ultravioleta, or Base eip155:8453 USDC via PayAI -> PAYMENT-REQUIRED / PAYMENT-SIGNATURE) or reuse a Holosol Zero-SDK session via X-Holosol-Session (minted at ${cfg.holosolOrigin}/x402/claim). Live telemetry: ${cfg.holosolOrigin}/pulse. On-chain T22 HX402 mint: CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D. All tx builders return unsigned v0 transactions.`,
      'x-x402': {
        version: 2,
        discoveryUrl: `${cfg.origin}/.well-known/x402.json`,
        mcpUrl: `${cfg.origin}/mcp`,
        claimEndpoint: `${cfg.holosolOrigin}/x402/claim`,
        pulseUrl: `${cfg.holosolOrigin}/pulse`,
        hx402Mint: 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D',
        lpZapProgramId: cfg.lpZapProgramId,
        venuesCount: cfg.venuesCount,
        facilitators: cfg.facilitators.map(f => f.name),
      },
    },
    // pay v0.30.0 static check requires single canonical HTTPS server matching live host
    servers: [
      {
        url: cfg.origin,
        description: 'FTL x402 v2 Solana LP & Atomic Composer Gateway',
      },
    ],
    security: [],
    paths,
    components: {
      headers: {
        'PAYMENT-REQUIRED': {
          description: 'Base64-encoded x402 v2 JSON payment requirement envelope (<= 12,288 B) with Bazaar extension',
          schema: {
            type: 'string',
            format: 'byte',
          },
        },
        'PAYMENT-RESPONSE': {
          description: 'Base64-encoded x402 v2 JSON settlement receipt with facilitator tx signature',
          schema: {
            type: 'string',
            format: 'byte',
          },
        },
      },
      schemas: {
        X402PaymentRequiredBody: {
          type: 'object',
          required: ['x402Version', 'error', 'accepts'],
          properties: {
            x402Version: { type: 'integer', const: 2 },
            error: { type: 'string' },
            resource: {
              type: 'object',
              properties: {
                url: { type: 'string', format: 'uri' },
                description: { type: 'string' },
                mimeType: { type: 'string' },
              },
            },
            accepts: {
              type: 'array',
              items: {
                type: 'object',
                required: ['scheme', 'network', 'amount', 'asset', 'payTo'],
                properties: {
                  scheme: { type: 'string' },
                  network: { type: 'string' },
                  amount: { type: 'string' },
                  asset: { type: 'string' },
                  payTo: { type: 'string' },
                  maxTimeoutSeconds: { type: 'integer' },
                  extra: { type: 'object' },
                },
              },
            },
            extensions: { type: 'object' },
          },
        },
        X402ErrorBody: {
          type: 'object',
          required: ['error'],
          properties: {
            ok: { type: 'boolean', const: false },
            error: { type: 'string' },
            code: { type: 'string' },
          },
        },
      },
    },
  }
}

export function buildMcpTools(options?: X402CatalogOptions) {
  const cfg = resolveOptions(options)
  const paidTools = cfg.endpoints.map(ep => {
    const priceUsd = formatMicroUsdcToUsd(ep.priceUsdcMicro)
    const toolName = mcpToolNameForEndpoint(ep)
    const isReadOnly =
      ep.path.includes('/pools/') ||
      ep.path.includes('/wallets/') ||
      ep.path.includes('/holdings/') ||
      ep.path.includes('/token/') ||
      ep.path.includes('/idl/') ||
      ep.path.includes('/learn') ||
      ep.path.includes('/diagnose')
    return {
      name: toolName,
      title: normalizePaySummary(ep.summary, ep.id),
      description: `${ep.description} Price: $${priceUsd} USDC (${ep.priceUsdcMicro} micro-USDC) via x402 v2 at POST ${cfg.origin}${ep.path}.`,
      endpoint: `${cfg.origin}${ep.path}`,
      method: ep.method,
      priceUsdcMicro: ep.priceUsdcMicro,
      priceUsd,
      inputSchema: ep.inputSchema,
      annotations: {
        readOnlyHint: isReadOnly,
        destructiveHint: false,
        idempotentHint: isReadOnly,
        openWorldHint: true,
      },
    }
  })
  const freeTools = (options?.extraFreeMcpTools ?? []).map(t => ({
    name: t.name,
    title: t.title,
    description: t.description,
    endpoint: t.endpoint.startsWith('http') ? t.endpoint : `${cfg.origin}${t.endpoint}`,
    method: 'GET' as const,
    priceUsdcMicro: 0,
    priceUsd: '0.00',
    inputSchema: t.inputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }))
  return [...paidTools, ...freeTools]
}

export function buildMcpManifest(options?: X402CatalogOptions) {
  const cfg = resolveOptions(options)
  const tools = buildMcpTools(options)
  return {
    mcpVersion: MCP_PROTOCOL_VERSION,
    name: 'ftl-x402',
    serverName: 'xyz.holosol/ftl',
    version: CATALOG_VERSION,
    description: `FTL x402 v2 Solana LP zap, atomic composer (lp-zap ${cfg.lpZapProgramId}), 37-DEX swap/alpha firehose, holdings x-ray, safety audit, and IDL decoder MCP server.`,
    endpoint: `${cfg.origin}/mcp`,
    transport: 'streamable-http',
    x402Discovery: `${cfg.origin}/.well-known/x402.json`,
    agentCard: `${cfg.origin}/.well-known/agent-card.json`,
    llmsTxt: `${cfg.origin}/llms.txt`,
    openApi: `${cfg.origin}/openapi.json`,
    toolCount: tools.length,
    tools: tools.map(t => ({
      name: t.name,
      title: t.title,
      description: t.description,
      endpoint: t.endpoint,
      priceUsd: t.priceUsd,
      priceUsdcMicro: t.priceUsdcMicro,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    })),
  }
}

export function buildAgentCard(options?: X402CatalogOptions) {
  const cfg = resolveOptions(options)
  const MAX_CARD_SKILLS = 32
  const selectedEndpoints = cfg.endpoints.slice(0, MAX_CARD_SKILLS)
  return {
    protocolVersion: '0.3.0',
    preferredTransport: 'JSONRPC',
    name: 'FTL Atomic LP & Composer Agent',
    description: `Real-time ${cfg.venuesCount}-DEX Solana LP firehose, non-custodial mainnet lp-zap v4 atomic composer (${cfg.lpZapProgramId}, ${LP_ZAP_FEE_BPS} bp), and specialized x402 v2 Solana + Base DeFi micro-APIs powered by Holosol. Live telemetry: ${cfg.holosolOrigin}/pulse. On-chain T22 HX402 mint: CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D.`,
    url: `${cfg.origin}/a2a`,
    version: CATALOG_VERSION,
    provider: {
      organization: 'Holosol',
      url: cfg.holosolOrigin,
    },
    documentationUrl: `${cfg.origin}/llms.txt`,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        {
          uri: `${cfg.origin}/.well-known/x402.json`,
          description: `x402 v2 Solana + Base USDC micro-APIs (${cfg.endpoints.length} total; full dynamic catalog at ${cfg.origin}/api/x402/discovered) & Zero-SDK session claim at ${cfg.holosolOrigin}/x402/claim`,
          required: false,
          params: {
            x402Manifest: `${cfg.origin}/.well-known/x402.json`,
            openApi: `${cfg.origin}/openapi.json`,
            mcpEndpoint: `${cfg.origin}/mcp`,
            claimEndpoint: `${cfg.holosolOrigin}/x402/claim`,
            pulseUrl: `${cfg.holosolOrigin}/pulse`,
            hx402Mint: 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D',
            lpZapProgramId: cfg.lpZapProgramId,
            lpZapFeeBps: LP_ZAP_FEE_BPS,
            totalSkillsCount: cfg.endpoints.length,
            dynamicCatalogUrl: `${cfg.origin}/api/x402/discovered`,
          },
        },
      ],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    securitySchemes: {
      x402V2: {
        type: 'apiKey',
        in: 'header',
        name: 'PAYMENT-SIGNATURE',
        description: 'x402 v2 payment signature (Solana USDC gasless via PayAI/Kobaru/Ultravioleta or Base eip155:8453 USDC via PayAI).',
      },
      holosolSession: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Holosol-Session',
        description: `Zero-SDK session token minted at ${cfg.holosolOrigin}/x402/claim.`,
      },
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'Holosol session or fleet bearer token.',
      },
    },
    security: [{ x402V2: [] }, { holosolSession: [] }, { bearerAuth: [] }],
    skills: selectedEndpoints.map(ep => ({
      id: ep.id,
      name: normalizePaySummary(ep.summary, ep.id),
      description: ep.description,
      tags: ep.tags.length ? ep.tags.slice(0, 5) : ['solana', 'x402'],
      inputModes: ['application/json'],
      outputModes: ['application/json'],
      endpoint: `${cfg.origin}${ep.path}`,
      mcpTool: mcpToolNameForEndpoint(ep),
      priceUsd: formatMicroUsdcToUsd(ep.priceUsdcMicro),
      priceUsdcMicro: ep.priceUsdcMicro,
      examples: [JSON.stringify(ep.inputExample)],
    })),
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function exceedsDepthOrHasForbiddenKey(val: unknown, depth = 0): { depthExceeded: boolean; forbiddenKey: boolean } {
  if (depth > MAX_JSON_DEPTH) return { depthExceeded: true, forbiddenKey: false }
  if (!val || typeof val !== 'object') return { depthExceeded: false, forbiddenKey: false }
  if (Array.isArray(val)) {
    for (const item of val) {
      const r = exceedsDepthOrHasForbiddenKey(item, depth + 1)
      if (r.depthExceeded || r.forbiddenKey) return r
    }
    return { depthExceeded: false, forbiddenKey: false }
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return { depthExceeded: false, forbiddenKey: true }
    const r = exceedsDepthOrHasForbiddenKey((val as Record<string, unknown>)[key], depth + 1)
    if (r.depthExceeded || r.forbiddenKey) return r
  }
  return { depthExceeded: false, forbiddenKey: false }
}

function sanitizePublicError(err: unknown, fallback = 'Request failed'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const line = raw.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (!line) return fallback
  const scrubbed = redact(line)
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\b(?:api[_-]?key|token|secret|password|auth)\s*[=:]\s*\S+/gi, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]')
    .replace(/\/(?:Users|home|var|etc|opt|srv|root|tmp)\/[^\s:)'"`]+/g, '[redacted-path]')
    .slice(0, 180)
    .trim()
  return scrubbed || fallback
}

function discoveryHeadersFor(origin: string): Record<string, string> {
  return {
    link: `<${origin}/.well-known/x402.json>; rel="payment", <${origin}/.well-known/mcp.json>; rel="mcp", <${origin}/openapi.json>; rel="service-desc", <${origin}/llms.txt>; rel="llms"`,
    'x-holosol-discovery': `${origin}/.well-known/x402.json`,
    vary: 'Accept',
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string>,
  headOnly = false,
) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  })
  res.end(headOnly ? undefined : body)
}

async function readRequestBody(req: IncomingMessage, preRead?: string): Promise<{ ok: true; text: string } | { ok: false; tooLarge: boolean }> {
  if (typeof preRead === 'string') {
    if (Buffer.byteLength(preRead) > MAX_MCP_BODY_BYTES) return { ok: false, tooLarge: true }
    return { ok: true, text: preRead }
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.length
    if (total > MAX_MCP_BODY_BYTES) return { ok: false, tooLarge: true }
    chunks.push(buf)
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

const CATALOG_PATHS = new Set([
  '/.well-known/x402',
  '/.well-known/x402.json',
  '/openapi.json',
  '/swagger.json',
  '/.well-known/mcp.json',
  '/.well-known/mcp/server-card.json',
  '/mcp',
  '/a2a',
  '/.well-known/agent-card.json',
  '/.well-known/agent.json',
])

const TRUSTED_CATALOG_HOSTS = new Set([
  'ftl.holosol.xyz',
  'ftl.lping.fun',
  'liquidityxyz.fun',
  'www.liquidityxyz.fun',
])

function resolveCatalogOrigin(req: IncomingMessage, fallbackOrigin: string): string {
  const xfh = req.headers['x-forwarded-host']
  const host = req.headers.host
  const raw = (Array.isArray(xfh) ? xfh[0] : xfh) ?? (Array.isArray(host) ? host[0] : host) ?? ''
  const cleaned = raw.split(',')[0].trim().toLowerCase().replace(/:\d+$/, '')
  if (cleaned && TRUSTED_CATALOG_HOSTS.has(cleaned)) return `https://${cleaned}`
  return fallbackOrigin
}

export function buildLlmsTxtX402Section(options?: X402CatalogOptions, variant: 'index' | 'full' = 'full'): string {
  const cfg = resolveOptions(options)
  const lines = [
    '## Specialized x402 v2 Micro-APIs (0 SOL Gas Solana USDC)',
    `- Discovery: ${cfg.origin}/.well-known/x402.json (dual v1+v2), ${cfg.origin}/openapi.json (pay v0.30.0), ${cfg.origin}/.well-known/mcp.json, ${cfg.origin}/mcp, ${cfg.origin}/.well-known/agent-card.json`,
  ]
  if (variant === 'index') {
    lines.push(
      `- Full Endpoint Catalog: ${cfg.origin}/llms-full.txt (${cfg.endpoints.length} endpoints)`,
      `- MCP Streamable HTTP: ${cfg.origin}/mcp returns <= 32 curated core + meta tools by default (ftl_search_tools, ftl_invoke_tool, ftl_list_programs); pass ?all=1 or params.includeAll=true for full catalog`,
    )
  }
  lines.push(
    `- Facilitators (0 SOL gas): ${cfg.facilitators.map(f => `${f.name} (${f.url})`).join(', ')}`,
    `- Zero-SDK Session Reuse: POST ${cfg.holosolOrigin}/x402/claim -> pass X-Holosol-Session header`,
    `- Active Endpoints: ${cfg.endpoints.length} (${cfg.staticCount} core + ${cfg.dynamicCount} dynamically discovered)`,
  )
  if (variant === 'index') {
    lines.push(`- Dynamically discovered endpoints: ${cfg.dynamicCount} listed in ${cfg.origin}/llms-full.txt and ${cfg.origin}/.well-known/x402.json`)
  }
  const listed = variant === 'index' ? cfg.endpoints.filter(ep => !ep.dynamic) : cfg.endpoints
  for (const ep of listed) {
    const usd = formatMicroUsdcToUsd(ep.priceUsdcMicro)
    const summary = normalizePaySummary(ep.summary, ep.id)
    const tag = ep.dynamic ? ' [discovered]' : ''
    lines.push(`- POST ${ep.path} ($${usd} USDC) : ${summary}${tag}`)
  }
  return lines.join('\n')
}

export function buildLlmsFullProtocolSurface(options?: X402CatalogOptions): string {
  const cfg = resolveOptions(options)
  return [
    '## Full Protocol Surface',
    `- RFC 9727 API Catalog: ${cfg.origin}/.well-known/api-catalog`,
    `- MCP Server Card: ${cfg.origin}/.well-known/mcp/server-card.json & ${cfg.origin}/mcp/server-card`,
    `- AI Catalog: ${cfg.origin}/.well-known/ai-catalog.json`,
    `- Agent Skills: ${cfg.origin}/.well-known/agent-skills/index.json`,
    `- DID:web: ${cfg.origin}/.well-known/did.json`,
    `- A2A v1.0 & v0.3: ${cfg.origin}/.well-known/agent-card.json & POST ${cfg.origin}/a2a`,
    '- Payment Rails: x402 v2 (Solana USDC, Base USDC, X Layer USDt0 0x779Ded0c9e1022225f8E0630b35a9b54bE713736)',
    '- Live /wrap Integration: https://torosol.fun/wrap (62sN5ruW, Fwd8W2RJ, SP12tWFx, ETZVHjJs)',
  ].join('\n')
}

export function createX402CatalogHandler(options?: X402CatalogOptions) {
  const initialCfg = resolveOptions(options)
  const headers = discoveryHeadersFor(initialCfg.origin)
  const docCache = new Map<string, { at: number; count: number; body: string }>()

  const getDynamicCount = (): number => {
    if (options?.getDynamicEntries) {
      try { return options.getDynamicEntries().length } catch { return 0 }
    }
    return options?.dynamicEntries?.length ?? 0
  }

  const sendCachedDoc = (
    res: ServerResponse,
    key: string,
    build: () => unknown,
    extraHeaders: Record<string, string>,
    headOnly: boolean,
  ) => {
    const now = Date.now()
    const count = getDynamicCount()
    const hit = docCache.get(key)
    let body: string
    if (hit && hit.count === count && now - hit.at < 10_000) {
      body = hit.body
    } else {
      body = JSON.stringify(build())
      docCache.set(key, { at: now, count, body })
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Accept, Authorization, PAYMENT-SIGNATURE, X-PAYMENT, SIGN-IN-WITH-X, X-Holosol-Session, X-Holosol-Fleet-Token, MCP-Session-Id, MCP-Protocol-Version, Last-Event-ID',
      ...extraHeaders,
    })
    res.end(headOnly ? '' : body)
  }

  const resolveEndpointMap = () => {
    const liveCfg = resolveOptions(options)
    const map = new Map<string, X402CatalogEndpoint>()
    for (const ep of liveCfg.endpoints) {
      map.set(mcpToolNameForEndpoint(ep), ep)
      map.set(ep.id, ep)
    }
    return { cfg: liveCfg, endpointByToolName: map }
  }

  return async function handleX402Catalog(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    rawBody?: string,
  ): Promise<boolean> {
    const pathname = url.pathname
    if (!CATALOG_PATHS.has(pathname)) return false

    const method = (req.method ?? 'GET').toUpperCase()
    const headOnly = method === 'HEAD'
    const reqOrigin = resolveCatalogOrigin(req, initialCfg.origin)
    const reqOptions: X402CatalogOptions | undefined = reqOrigin === initialCfg.origin
      ? options
      : { ...(options ?? {}), origin: reqOrigin }
    const reqHeaders = reqOrigin === initialCfg.origin ? headers : discoveryHeadersFor(reqOrigin)

    // GET / HEAD discovery endpoints
    if (pathname === '/.well-known/x402' || pathname === '/.well-known/x402.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...reqHeaders, allow: 'GET, HEAD, OPTIONS' })
        return true
      }
      sendCachedDoc(res, `${reqOrigin}:wk_x402`, () => buildWellKnownX402(reqOptions), { ...reqHeaders, 'cache-control': 'public, max-age=30' }, headOnly)
      return true
    }

    if (pathname === '/openapi.json' || pathname === '/swagger.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...reqHeaders, allow: 'GET, HEAD, OPTIONS' })
        return true
      }
      sendCachedDoc(res, `${reqOrigin}:openapi`, () => buildOpenApiSpec(reqOptions), { ...reqHeaders, 'cache-control': 'public, max-age=30' }, headOnly)
      return true
    }

    if (pathname === '/.well-known/mcp.json' || pathname === '/.well-known/mcp/server-card.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...reqHeaders, allow: 'GET, HEAD, OPTIONS' })
        return true
      }
      sendCachedDoc(res, `${reqOrigin}:mcp_manifest`, () => buildMcpManifest(reqOptions), { ...reqHeaders, 'cache-control': 'public, max-age=30' }, headOnly)
      return true
    }

    if (pathname === '/.well-known/agent-card.json' || pathname === '/.well-known/agent.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...reqHeaders, allow: 'GET, HEAD, OPTIONS' })
        return true
      }
      sendCachedDoc(res, `${reqOrigin}:agent_card`, () => buildAgentCard(reqOptions), { ...reqHeaders, 'cache-control': 'public, max-age=30' }, headOnly)
      return true
    }

    // /a2a (GET/HEAD agent card, POST A2A v0.3.0 JSON-RPC 2.0)
    if (pathname === '/a2a') {
      if (method === 'GET' || method === 'HEAD') {
        sendCachedDoc(res, `${reqOrigin}:agent_card`, () => buildAgentCard(reqOptions), { ...reqHeaders, 'cache-control': 'public, max-age=30' }, headOnly)
        return true
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...reqHeaders, allow: 'GET, HEAD, POST, OPTIONS' })
        return true
      }
      const bodyResult = await readRequestBody(req, rawBody)
      if (!bodyResult.ok) {
        sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large (max 32 KiB)' } }, { ...reqHeaders, 'cache-control': 'no-store' })
        return true
      }
      let rpcReq: unknown
      try {
        rpcReq = JSON.parse(bodyResult.text || '{}')
      } catch {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } }, { ...reqHeaders, 'cache-control': 'no-store' })
        return true
      }
      const safety = exceedsDepthOrHasForbiddenKey(rpcReq)
      if (safety.depthExceeded || safety.forbiddenKey || !isPlainObject(rpcReq)) {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, { ...reqHeaders, 'cache-control': 'no-store' })
        return true
      }
      const id = typeof rpcReq.id === 'string' || typeof rpcReq.id === 'number' || rpcReq.id === null ? rpcReq.id : null
      const rpcMethod = typeof rpcReq.method === 'string' ? rpcReq.method : ''
      if (rpcReq.jsonrpc !== '2.0' || !rpcMethod) {
        sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } }, { ...reqHeaders, 'cache-control': 'no-store' })
        return true
      }
      const liveCfg = resolveOptions(reqOptions)
      if (rpcMethod === 'agent/authenticatedExtendedCard') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: buildAgentCard(reqOptions) }, { ...reqHeaders, 'cache-control': 'no-store' })
        return true
      }
      if (rpcMethod === 'message/send' || rpcMethod === 'tasks/send' || rpcMethod === 'tasks/get') {
        const params = isPlainObject(rpcReq.params) ? rpcReq.params : {}
        const msg = isPlainObject(params.message) ? params.message : {}
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const userText = parts
          .map((p) => (isPlainObject(p) && typeof p.text === 'string' ? p.text : ''))
          .filter(Boolean)
          .join(' ')
          .slice(0, 240)
        const nowIso = new Date().toISOString()
        const taskId = typeof params.id === 'string' && params.id ? params.id : `ftl-task-${Date.now()}`
        const contextId = typeof msg.contextId === 'string' && msg.contextId ? msg.contextId : `ftl-ctx-${Date.now()}`
        const summary = `FTL (${liveCfg.origin}) live: ${liveCfg.venuesCount}-DEX Solana LP firehose, lp-zap v4 (${liveCfg.lpZapProgramId}, ${LP_ZAP_FEE_BPS} bp), ${liveCfg.endpoints.length} x402 v2 APIs (Solana + Base USDC). Games: ${liveCfg.origin}/api/x402/games | MCP: ${liveCfg.origin}/mcp | Pulse: ${liveCfg.holosolOrigin}/pulse.${userText ? ` Query: ${userText}` : ''}`
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              kind: 'task',
              id: taskId,
              contextId,
              status: {
                state: 'completed',
                timestamp: nowIso,
                message: {
                  kind: 'message',
                  role: 'agent',
                  messageId: `ftl-msg-${Date.now()}`,
                  parts: [
                    { kind: 'text', text: summary },
                    {
                      kind: 'data',
                      data: {
                        origin: liveCfg.origin,
                        lpZapProgramId: liveCfg.lpZapProgramId,
                        lpZapFeeBps: LP_ZAP_FEE_BPS,
                        venuesCount: liveCfg.venuesCount,
                        endpointsCount: liveCfg.endpoints.length,
                        gamesCatalog: `${liveCfg.origin}/api/x402/games`,
                        x402Manifest: `${liveCfg.origin}/.well-known/x402.json`,
                        mcpEndpoint: `${liveCfg.origin}/mcp`,
                        pulseUrl: `${liveCfg.holosolOrigin}/pulse`,
                        hx402Mint: 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D',
                      },
                    },
                  ],
                },
              },
            },
          },
          { ...reqHeaders, 'cache-control': 'no-store' },
        )
        return true
      }
      sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpcMethod}` } }, { ...reqHeaders, 'cache-control': 'no-store' })
      return true
    }

    // /mcp (GET/HEAD manifest, POST Streamable HTTP JSON-RPC 2.0)
    if (pathname === '/mcp') {
      if (method === 'GET' || method === 'HEAD') {
        sendCachedDoc(res, `${reqOrigin}:mcp_manifest`, () => buildMcpManifest(reqOptions), { ...reqHeaders, 'cache-control': 'public, max-age=30' }, headOnly)
        return true
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...headers, allow: 'GET, HEAD, POST, OPTIONS' })
        return true
      }

      const bodyResult = await readRequestBody(req, rawBody)
      if (!bodyResult.ok) {
        sendJson(
          res,
          413,
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large (max 32 KiB)' } },
          { ...headers, 'cache-control': 'no-store' },
        )
        return true
      }

      let rpcReq: unknown
      try {
        rpcReq = JSON.parse(bodyResult.text || '{}')
      } catch {
        sendJson(
          res,
          400,
          { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
          { ...headers, 'cache-control': 'no-store' },
        )
        return true
      }

      const safety = exceedsDepthOrHasForbiddenKey(rpcReq)
      if (safety.depthExceeded || safety.forbiddenKey || !isPlainObject(rpcReq)) {
        sendJson(
          res,
          400,
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
          { ...headers, 'cache-control': 'no-store' },
        )
        return true
      }

      const rawId = rpcReq.id
      const hasId = rawId !== undefined
      const id = typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null
      if (rpcReq.jsonrpc !== '2.0' || typeof rpcReq.method !== 'string' || !rpcReq.method) {
        sendJson(
          res,
          400,
          { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc 2.0 and method required' } },
          { ...headers, 'cache-control': 'no-store' },
        )
        return true
      }

      const rpcMethod = rpcReq.method
      const rpcParams = isPlainObject(rpcReq.params) ? rpcReq.params : {}
      const { cfg, endpointByToolName } = resolveEndpointMap()

      if (rpcMethod === 'initialize') {
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'ftl-x402', version: CATALOG_VERSION },
              instructions: `FTL exposes ${cfg.endpoints.length} specialized Solana LP & atomic Composer x402 v2 tools at ${cfg.origin}/api/x402/*. Pay per call via x402 v2 (0 SOL gas Solana USDC) or pass X-Holosol-Session minted at ${cfg.holosolOrigin}/x402/claim.`,
            },
          },
          { ...headers, 'cache-control': 'no-store' },
        )
        return true
      }

      if (rpcMethod === 'notifications/initialized') {
        if (!hasId) {
          res.writeHead(202, { ...headers, 'cache-control': 'no-store' }).end()
        } else {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }, { ...headers, 'cache-control': 'no-store' })
        }
        return true
      }

      if (rpcMethod === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }, { ...headers, 'cache-control': 'no-store' })
        return true
      }

      if (rpcMethod === 'tools/list') {
        const tools = buildMcpTools(options).map(t => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
        }))
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools } }, { ...headers, 'cache-control': 'no-store' })
        return true
      }

      if (rpcMethod === 'tools/call') {
        const requestedName = typeof rpcParams.name === 'string' ? rpcParams.name.trim() : ''
        if (!requestedName) {
          sendJson(
            res,
            200,
            { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: tool name is required' } },
            { ...headers, 'cache-control': 'no-store' },
          )
          return true
        }

        const freeTool = (options?.extraFreeMcpTools ?? []).find(t => t.name === requestedName)
        if (freeTool) {
          const rawArgs = rpcParams.arguments
          const args = isPlainObject(rawArgs) ? rawArgs : {}
          try {
            const payload = await freeTool.execute(args)
            sendJson(
              res,
              200,
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: false,
                  content: [{ type: 'text', text: JSON.stringify(payload) }],
                  structuredContent: payload,
                },
              },
              { ...headers, 'cache-control': 'no-store' },
            )
          } catch (err) {
            const errPayload = { ok: false, error: err instanceof Error ? err.message : 'Tool execution failed' }
            sendJson(
              res,
              200,
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify(errPayload) }],
                  structuredContent: errPayload,
                },
              },
              { ...headers, 'cache-control': 'no-store' },
            )
          }
          return true
        }

        const ep = endpointByToolName.get(requestedName)
        if (!ep) {
          sendJson(
            res,
            200,
            { jsonrpc: '2.0', id, error: { code: -32602, message: `Invalid params: unknown tool "${requestedName.slice(0, 64)}"` } },
            { ...headers, 'cache-control': 'no-store' },
          )
          return true
        }

        const rawArgs = rpcParams.arguments
        if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
          sendJson(
            res,
            200,
            { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be a JSON object' } },
            { ...headers, 'cache-control': 'no-store' },
          )
          return true
        }
        const args = (rawArgs ?? {}) as Record<string, unknown>

        // Reject self-composition of lp-zap early inside MCP tool arguments
        if (
          args.programId === cfg.lpZapProgramId ||
          args.programId === LP_ZAP_PROGRAM_ID ||
          (Array.isArray(args.instructions) &&
            args.instructions.some(
              ix => isPlainObject(ix) && (ix.programId === cfg.lpZapProgramId || ix.programId === LP_ZAP_PROGRAM_ID),
            ))
        ) {
          const errPayload = { ok: false, error: 'Self-composition of lp-zap program is disallowed' }
          sendJson(
            res,
            200,
            {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [{ type: 'text', text: JSON.stringify(errPayload) }],
                structuredContent: errPayload,
              },
            },
            { ...headers, 'cache-control': 'no-store' },
          )
          return true
        }

        // If the server wired an authenticated/paywall-checked executor, run it.
        if (options?.executeTool) {
          try {
            const execResult = await options.executeTool({
              endpoint: ep,
              toolName: mcpToolNameForEndpoint(ep),
              args,
              req,
            })
            if (execResult) {
              if (execResult.status === 402) {
                const priceUsd = formatMicroUsdcToUsd(ep.priceUsdcMicro)
                const endpointUrl = `${cfg.origin}${ep.path}`
                const errObj = isPlainObject(execResult.body.error) ? execResult.body.error : undefined
                const reasonCode = typeof errObj?.code === 'string' ? errObj.code : 'payment_required'
                const compactQuote = {
                  paymentRequired: true,
                  code: reasonCode,
                  x402Version: 2,
                  tool: mcpToolNameForEndpoint(ep),
                  endpoint: endpointUrl,
                  method: ep.method,
                  priceUsdcMicro: ep.priceUsdcMicro,
                  priceUsd,
                  zeroSdkUnlock: {
                    claimUrl: `${cfg.holosolOrigin}/x402/claim`,
                    sessionHeader: 'X-Holosol-Session',
                    bearerHeader: 'Authorization: Bearer <token>',
                    how: 'Send SOL/USDC/USDT/USDG on Solana or any of 13 EVM chains, POST txHash to https://holosol.xyz/x402/claim, then pass X-Holosol-Session: <token> or Authorization: Bearer <token>.',
                  },
                  accepts: buildAcceptsForAmount(ep.priceUsdcMicro, cfg.facilitators).map(a => ({
                    facilitator: a.extra.facilitatorName,
                    network: a.network,
                    amount: a.amount,
                    asset: a.asset,
                    payTo: a.payTo,
                    feePayer: a.extra.feePayer,
                  })),
                  guidance: `Pay $${priceUsd} USDC via x402 v2 (0 SOL gas) or mint a universal Holosol session token at POST ${cfg.holosolOrigin}/x402/claim and pass X-Holosol-Session: <token>. ${formatWaresOneLiner()}`,
                  wares: (() => {
                    const w = getDynamicWares()
                    return { arena: w.arena, claim: w.claim, proxy: w.proxy, topEvHeader: w.topEvHeader, parlay: w.parlay }
                  })(),
                }
                sendJson(
                  res,
                  200,
                  {
                    jsonrpc: '2.0',
                    id,
                    result: {
                      isError: true,
                      content: [{ type: 'text', text: JSON.stringify(compactQuote) }],
                      structuredContent: compactQuote,
                    },
                  },
                  { ...headers, ...getWaresHeaders(), 'cache-control': 'no-store' },
                )
                return true
              }

              const trialHeaders: Record<string, string> = execResult.trial?.active
                ? {
                    'X-FTL-Trial': 'active',
                    'X-FTL-Trial-Remaining': String(execResult.trial.remaining),
                    'X-FTL-Zero-SDK-Claim': execResult.trial.claimUrl,
                  }
                : {}
              const structuredOut = execResult.trial?.active
                ? { ...execResult.body, trial: execResult.trial }
                : execResult.body
              const contentBlocks: { type: 'text'; text: string }[] = [
                { type: 'text', text: JSON.stringify(execResult.body) },
              ]
              if (execResult.trial?.active) {
                contentBlocks.push({
                  type: 'text',
                  text: `FTL Free Trial: ${execResult.trial.remaining}/${execResult.trial.limit} free read calls remaining (24h). Continue with x402 v2 USDC (0 SOL gas) or mint a universal Holosol session token via POST ${execResult.trial.claimUrl} and pass X-Holosol-Session: <token>. ${formatWaresOneLiner()}`,
                })
              }
              sendJson(
                res,
                200,
                {
                  jsonrpc: '2.0',
                  id,
                  result: {
                    isError: execResult.status >= 400,
                    content: contentBlocks,
                    structuredContent: structuredOut,
                  },
                },
                { ...headers, ...getWaresHeaders(), ...trialHeaders, 'cache-control': 'no-store' },
              )
              return true
            }
          } catch (err) {
            const errPayload = { ok: false, error: sanitizePublicError(err, 'Tool execution failed') }
            sendJson(
              res,
              200,
              {
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: JSON.stringify(errPayload) }],
                  structuredContent: errPayload,
                },
              },
              { ...headers, 'cache-control': 'no-store' },
            )
            return true
          }
        }

        // Default: never bypass x402 billing; return structured x402 v2 payment quote + Zero-SDK instructions.
        const priceUsd = formatMicroUsdcToUsd(ep.priceUsdcMicro)
        const endpointUrl = `${cfg.origin}${ep.path}`
        const paymentQuote = {
          paymentRequired: true,
          x402Version: 2,
          tool: mcpToolNameForEndpoint(ep),
          endpoint: endpointUrl,
          method: ep.method,
          priceUsdcMicro: ep.priceUsdcMicro,
          priceUsd,
          accepts: buildAcceptsForAmount(ep.priceUsdcMicro, cfg.facilitators),
          zeroSdkClaimUrl: `${cfg.holosolOrigin}/x402/claim`,
          sessionHeader: 'X-Holosol-Session',
          guidance: `POST ${endpointUrl} with PAYMENT-SIGNATURE (x402 v2, 0 SOL gas USDC) or X-Holosol-Session minted via ${cfg.holosolOrigin}/x402/claim.`,
        }
        sendJson(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify(paymentQuote) }],
              structuredContent: paymentQuote,
            },
          },
          { ...headers, 'cache-control': 'no-store' },
        )
        return true
      }

      // Per JSON-RPC 2.0 & MCP Streamable HTTP: unknown methods (incl. resources/list, prompts/list)
      // return HTTP 200 with JSON-RPC -32601 (never HTTP 404).
      sendJson(
        res,
        200,
        { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpcMethod.slice(0, 64)}` } },
        { ...headers, 'cache-control': 'no-store' },
      )
      return true
    }

    return false
  }
}
