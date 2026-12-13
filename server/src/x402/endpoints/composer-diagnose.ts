// Specialized x402 v2 endpoint: POST /api/x402/composer/diagnose ($0.0003 / 300 micro-USDC).
// Performs forensic analysis of failed Solana transactions (by signature, base64 tx,
// simulation/RPC logs & error, or Composer instruction batch): decodes runtime, Anchor,
// SPL Token/Token-2022, System, lp-zap v4, and 37-DEX IDL error codes, detects missing
// ATAs, compute budget exhaustion, expired blockhashes, and slippage failures, and
// returns an actionable machine-readable repair plan.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import bs58 from 'bs58'
import {
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import { config, redact } from '../../config.ts'
import {
  FEE_BPS,
  LP_ZAP_DECLARED_PROGRAM_ID,
  decodeCompose,
} from '../../solana/compose.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { RAYDIUM_AMM_V4, venueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'

export interface X402HandlerContext {
  rpcUrl?: string
  fetch?: typeof fetch
  composerProgramId?: string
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

export const COMPOSER_DIAGNOSE_PATH = '/api/x402/composer/diagnose'
export const COMPOSER_DIAGNOSE_PRICE_USDC_MICRO = 300

const MAX_STEPS = 8
const MAX_MINTS = 8
const MAX_LOGS = 256
const MAX_LOG_LINE_LEN = 2048
const MAX_TX_BASE64_LEN = 8192
const MAX_SOLANA_TX_BYTES = 1232
const ATA_RENT_LAMPORTS = 2_039_280
const MIN_RECOMMENDED_SOL_LAMPORTS = 5_000_000
const MAX_CU_LIMIT = 1_400_000

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111'
const COMPUTE_BUDGET_ID = ComputeBudgetProgram.programId.toBase58()
const SPL_TOKEN_ID = TOKEN_PROGRAM_ID.toBase58()
const TOKEN_2022_ID = TOKEN_2022_PROGRAM_ID.toBase58()
const ATA_PROGRAM_ID = ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()
const JUPITER_V6_ID = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const ORCA_WHIRLPOOL_ID = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const CROPPER_CLMM_ID = 'H8W3ctz92svYg6mkn1UtGfu2aQr2fnUFHM1RhScEtQDt'

const here = path.dirname(fileURLToPath(import.meta.url))
const idlDir = path.join(here, '..', '..', '..', 'idl')

const VENUE_IDL_FILE: Record<string, string> = {
  orca: 'orca_whirlpool.json',
  'cropper-clmm': 'orca_whirlpool.json',
  'raydium-clmm': 'raydium_clmm.json',
  'byreal-clmm': 'raydium_clmm.json',
  'pancakeswap-clmm': 'raydium_clmm.json',
  'raydium-cpmm': 'raydium_cp_swap.json',
  'goosefx-gamma': 'raydium_cp_swap.json',
  'raydium-launchlab': 'raydium_launchpad.json',
  'meteora-dlmm': 'meteora_dlmm.json',
  'meteora-damm': 'meteora_damm_v1.json',
  'meteora-damm-v2': 'meteora_damm_v2.json',
  'meteora-dbc': 'meteora_dbc.json',
  pumpfun: 'pump.json',
  pumpswap: 'pump_amm.json',
}

const CORE_PROGRAMS: Record<string, string> = {
  [SYSTEM_PROGRAM_ID]: 'System Program',
  [COMPUTE_BUDGET_ID]: 'Compute Budget',
  [SPL_TOKEN_ID]: 'SPL Token',
  [TOKEN_2022_ID]: 'Token-2022',
  [ATA_PROGRAM_ID]: 'Associated Token',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'SPL Memo',
  [JUPITER_V6_ID]: 'Jupiter v6',
}

type ErrorEntry = { name: string; msg: string }

const SYSTEM_ERRORS: Record<number, ErrorEntry> = {
  0: { name: 'AccountAlreadyInUse', msg: 'An account with the same address already exists' },
  1: { name: 'ResultWithNegativeLamports', msg: 'Account does not have enough SOL to perform the transfer' },
  2: { name: 'InvalidProgramId', msg: 'Cannot assign account to this program id' },
  3: { name: 'InvalidAccountDataLength', msg: 'Cannot allocate account data of this length' },
  4: { name: 'MaxSeedLengthExceeded', msg: 'Length of requested seed is too long' },
  5: { name: 'AddressWithSeedMismatch', msg: 'Provided address does not match addressed derived from seed' },
  6: { name: 'NonceNoRecentBlockhashes', msg: 'Advancing stored nonce requires a populated RecentBlockhashes sysvar' },
  7: { name: 'NonceBlockhashNotExpired', msg: 'Stored nonce is still in recent_blockhashes' },
  8: { name: 'NonceUnexpectedBlockhashValue', msg: 'Specified nonce does not match stored nonce' },
}

const SPL_TOKEN_ERRORS: Record<number, ErrorEntry> = {
  0: { name: 'NotRentExempt', msg: 'Lamport balance below rent-exempt threshold' },
  1: { name: 'InsufficientFunds', msg: 'Insufficient token balance in source token account' },
  2: { name: 'InvalidMint', msg: 'Invalid token mint account' },
  3: { name: 'MintMismatch', msg: 'Account not associated with this mint' },
  4: { name: 'OwnerMismatch', msg: 'Owner does not match token account authority' },
  5: { name: 'FixedSupply', msg: 'Fixed supply mint cannot mint more tokens' },
  6: { name: 'AlreadyInUse', msg: 'Token account or mint is already initialized' },
  7: { name: 'InvalidNumberOfProvidedSigners', msg: 'Invalid number of provided signers' },
  8: { name: 'InvalidNumberOfRequiredSigners', msg: 'Invalid number of required signers' },
  9: { name: 'UninitializedState', msg: 'Token account is not initialized (missing ATA)' },
  10: { name: 'NativeNotSupported', msg: 'Instruction does not support native tokens' },
  11: { name: 'NonNativeHasBalance', msg: 'Non-native token account can only be closed if balance is zero' },
  12: { name: 'InvalidInstruction', msg: 'Invalid SPL Token instruction' },
  13: { name: 'InvalidState', msg: 'State is invalid for requested operation' },
  14: { name: 'Overflow', msg: 'Operation overflowed' },
  15: { name: 'AuthorityTypeNotSupported', msg: 'Account does not support specified authority type' },
  16: { name: 'MintCannotFreeze', msg: 'This token mint cannot freeze accounts' },
  17: { name: 'AccountFrozen', msg: 'Token account is frozen' },
  18: { name: 'MintDecimalsMismatch', msg: 'The provided decimals value differs from the mint decimals' },
  19: { name: 'NonNativeNotSupported', msg: 'Instruction does not support non-native tokens' },
}

const ANCHOR_FRAMEWORK_ERRORS: Record<number, ErrorEntry> = {
  100: { name: 'InstructionMissing', msg: '8 byte instruction identifier not provided' },
  101: { name: 'InstructionFallbackNotFound', msg: 'Fallback functions are not supported; wrong discriminator or program' },
  102: { name: 'InstructionDidNotDeserialize', msg: 'The program could not deserialize the given instruction arguments' },
  103: { name: 'InstructionDidNotSerialize', msg: 'The program could not serialize the given instruction' },
  2000: { name: 'ConstraintMut', msg: 'A mut constraint was violated (account must be writable)' },
  2001: { name: 'ConstraintHasOne', msg: 'A has_one constraint was violated (mismatched related account)' },
  2002: { name: 'ConstraintSigner', msg: 'A signer constraint was violated (missing required signature)' },
  2003: { name: 'ConstraintRaw', msg: 'A raw constraint was violated' },
  2004: { name: 'ConstraintOwner', msg: 'An owner constraint was violated' },
  2005: { name: 'ConstraintRentExempt', msg: 'A rent exemption constraint was violated' },
  2006: { name: 'ConstraintSeeds', msg: 'A seeds constraint was violated (PDA address mismatch)' },
  2007: { name: 'ConstraintExecutable', msg: 'An executable constraint was violated' },
  2009: { name: 'ConstraintAssociated', msg: 'An associated token account constraint was violated' },
  2010: { name: 'ConstraintAssociatedInit', msg: 'An associated init constraint was violated' },
  2012: { name: 'ConstraintAddress', msg: 'An address constraint was violated (expected constant/PDA address)' },
  2013: { name: 'ConstraintZero', msg: 'Expected zero account discriminant' },
  2014: { name: 'ConstraintTokenMint', msg: 'A token mint constraint was violated' },
  2015: { name: 'ConstraintTokenOwner', msg: 'A token owner constraint was violated' },
  2500: { name: 'RequireViolated', msg: 'A require expression was violated' },
  2501: { name: 'RequireEqViolated', msg: 'A require_eq expression was violated' },
  2502: { name: 'RequireKeysEqViolated', msg: 'A require_keys_eq expression was violated' },
  2505: { name: 'RequireGtViolated', msg: 'A require_gt expression was violated' },
  2506: { name: 'RequireGteViolated', msg: 'A require_gte expression was violated' },
  3000: { name: 'AccountDiscriminatorAlreadySet', msg: 'The account discriminator was already set on this account' },
  3001: { name: 'AccountDiscriminatorNotFound', msg: 'No 8 byte discriminator was found on the account' },
  3002: { name: 'AccountDiscriminatorMismatch', msg: '8 byte discriminator did not match what was expected' },
  3003: { name: 'AccountDidNotDeserialize', msg: 'Failed to deserialize the account' },
  3005: { name: 'AccountNotEnoughKeys', msg: 'Not enough account keys given to the instruction' },
  3006: { name: 'AccountNotMutable', msg: 'The given account is not mutable' },
  3007: { name: 'AccountOwnedByWrongProgram', msg: 'The given account is owned by a different program than expected' },
  3008: { name: 'InvalidProgramId', msg: 'Program ID was not as expected' },
  3009: { name: 'InvalidProgramExecutable', msg: 'Program account is not executable' },
  3010: { name: 'AccountNotSigner', msg: 'The given account did not sign' },
  3012: { name: 'AccountNotInitialized', msg: 'The program expected this account to be already initialized (missing ATA or state)' },
  3013: { name: 'AccountNotSystemOwned', msg: 'The given account is not owned by the system program' },
  4100: { name: 'DeclaredProgramIdMismatch', msg: 'The declared program id does not match the actual program id' },
}

const JUPITER_V6_ERRORS: Record<number, ErrorEntry> = {
  6000: { name: 'EmptyRoute', msg: 'Empty route plan' },
  6001: { name: 'SlippageToleranceExceeded', msg: 'Slippage tolerance exceeded on swap output' },
  6002: { name: 'InvalidCalculation', msg: 'Invalid swap calculation' },
  6003: { name: 'MissingPlatformFeeAccount', msg: 'Missing platform fee token account' },
  6004: { name: 'InvalidSlippage', msg: 'Invalid slippage tolerance parameter' },
  6005: { name: 'NotEnoughPercent', msg: 'Route split percentages do not sum to 100' },
  6006: { name: 'InvalidInputIndex', msg: 'Invalid route input index' },
  6007: { name: 'InvalidOutputIndex', msg: 'Invalid route output index' },
  6008: { name: 'NotEnoughAccountKeys', msg: 'Not enough account keys for route' },
  6010: { name: 'InvalidRoutePlan', msg: 'Invalid route plan' },
  6014: { name: 'IncorrectTokenProgramID', msg: 'Incorrect token program ID (SPL Token vs Token-2022 mismatch)' },
  6015: { name: 'TokenProgramNotProvided', msg: 'Token program account not provided' },
  6017: { name: 'ExactOutAmountNotMatched', msg: 'ExactOut swap output amount not matched' },
}

const ORCA_WHIRLPOOL_ERRORS: Record<number, ErrorEntry> = {
  6017: { name: 'TokenMaxExceeded', msg: 'Exceeded maximum input token amount (slippage)' },
  6018: { name: 'TokenMinSubceeded', msg: 'Output token amount below minimum threshold (slippage)' },
  6023: { name: 'SqrtPriceOutOfBounds', msg: 'Pool sqrt price out of bounds' },
  6025: { name: 'TickSequenceError', msg: 'Provided tick arrays do not match current pool tick' },
  6028: { name: 'ZeroTradableAmount', msg: 'Tradable amount is zero' },
  6035: { name: 'ClosePositionNotEmpty', msg: 'Position still has liquidity or uncollected fees' },
  6039: { name: 'TickNotFound', msg: 'Tick not found in provided tick arrays' },
  6040: { name: 'InvalidTickIndex', msg: 'Invalid tick index for pool tick spacing' },
  6041: { name: 'SqrtPriceLimitOutOfBounds', msg: 'Sqrt price limit out of bounds (slippage)' },
}

const RAYDIUM_AMM_V4_ERRORS: Record<number, ErrorEntry> = {
  30: { name: 'ExceededSlippage', msg: 'Swap output fell below minimum_amount_out (slippage exceeded)' },
  38: { name: 'InsufficientFunds', msg: 'Insufficient funds in user source account' },
  40: { name: 'InvalidStatus', msg: 'AMM pool is not open for swaps' },
}

const LP_ZAP_ERRORS: Record<number, ErrorEntry> = {
  0: { name: 'InvalidComposePayload', msg: 'Malformed or truncated lp-zap compose instruction payload' },
  1: { name: 'SelfComposeDisallowed', msg: 'Recursive CPI into lp-zap composer is disallowed' },
  2: { name: 'DeltaCheckFailed', msg: 'Final balance delta failed on-chain min/max slippage check' },
  3: { name: 'FeeTransferFailed', msg: 'Composer 1 bp fee transfer or fee ATA creation failed' },
}

const idlErrorCache = new Map<string, Map<number, ErrorEntry>>()

function getIdlErrors(programId: string): Map<number, ErrorEntry> | null {
  if (idlErrorCache.has(programId)) return idlErrorCache.get(programId)!
  const venue = venueOf.get(programId)
  const file = venue ? VENUE_IDL_FILE[venue] : undefined
  if (!file) return null
  const map = new Map<number, ErrorEntry>()
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(idlDir, file), 'utf8'))
    if (Array.isArray(raw?.errors)) {
      for (const e of raw.errors) {
        if (typeof e?.code === 'number' && typeof e?.name === 'string') {
          map.set(e.code, { name: e.name, msg: typeof e.msg === 'string' && e.msg ? e.msg : e.name })
        }
      }
    }
  } catch {
    // Graceful fallback if IDL file unavailable
  }
  idlErrorCache.set(programId, map)
  return map
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function validSignature(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 64 || v.length > 90) return false
  try {
    return bs58.decode(v).length === 64
  } catch {
    return false
  }
}

function programLabel(programId: string | null | undefined, composerProgramId: string): string | null {
  if (!programId) return null
  if (programId === composerProgramId || programId === LP_ZAP_DECLARED_PROGRAM_ID) {
    return `FTL lp-zap v4 (${Number(FEE_BPS)} bp)`
  }
  return CORE_PROGRAMS[programId] ?? venueOf.get(programId) ?? null
}

function isSelfComposeProgram(pid: string, composerProgramId: string): boolean {
  return pid === LP_ZAP_DECLARED_PROGRAM_ID || pid === composerProgramId
}

export type DiagnosisCategory =
  | 'succeeded'
  | 'blockhash_expired'
  | 'compute_budget_exceeded'
  | 'slippage_exceeded'
  | 'missing_ata'
  | 'insufficient_sol'
  | 'insufficient_token_balance'
  | 'account_constraint'
  | 'tx_too_large'
  | 'duplicate_or_in_use'
  | 'signature_or_privilege'
  | 'program_custom_error'
  | 'unknown'

export interface DecodedError {
  raw: unknown
  type: string
  instructionIndex: number | null
  code: number | null
  hexCode: string | null
  name: string | null
  message: string
  programId: string | null
  programName: string | null
  accountName: string | null
  source: 'idl' | 'anchor' | 'spl-token' | 'system' | 'venue-table' | 'lp-zap' | 'solana-runtime' | 'log-parser' | 'unknown'
}

export interface LogTraceFrame {
  programId: string
  programName: string | null
  depth: number
  status: 'success' | 'failed' | 'open'
  consumedUnits: number | null
  allocatedUnits: number | null
  errorText: string | null
}

export interface RepairAction {
  priority: 1 | 2 | 3
  action: string
  title: string
  reason: string
  patch: Record<string, unknown>
}

export interface ForensicFinding {
  category: DiagnosisCategory
  severity: 'critical' | 'high' | 'medium' | 'info'
  summary: string
  detail: string
  evidence?: Record<string, unknown>
}

interface ParsedLogs {
  frames: LogTraceFrame[]
  failingProgramId: string | null
  failingLogLine: string | null
  anchorError: {
    codeName: string | null
    codeNumber: number | null
    message: string | null
    accountName: string | null
  } | null
  customErrorHex: string | null
  customErrorCode: number | null
  lamportsShortfall: { available: bigint; required: bigint; deficit: bigint } | null
  computeUnits: {
    consumed: number | null
    limit: number | null
    utilizationPct: number | null
    exhausted: boolean
  }
  mentionsMissingAta: boolean
  mentionsSlippage: boolean
  mentionsBlockhash: boolean
  mentionsInsufficientTokens: boolean
}

function parseProgramLogs(logs: string[], composerProgramId: string): ParsedLogs {
  const frames: LogTraceFrame[] = []
  const openStack: LogTraceFrame[] = []
  let failingProgramId: string | null = null
  let failingLogLine: string | null = null
  let anchorError: ParsedLogs['anchorError'] = null
  let customErrorHex: string | null = null
  let customErrorCode: number | null = null
  let lamportsShortfall: ParsedLogs['lamportsShortfall'] = null
  let maxConsumed: number | null = null
  let observedLimit: number | null = null
  let exhausted = false
  let mentionsMissingAta = false
  let mentionsSlippage = false
  let mentionsBlockhash = false
  let mentionsInsufficientTokens = false

  for (const line of logs) {
    const invokeMatch = line.match(/^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]/)
    if (invokeMatch) {
      const pid = invokeMatch[1]
      const depth = Number(invokeMatch[2])
      const frame: LogTraceFrame = {
        programId: pid,
        programName: programLabel(pid, composerProgramId),
        depth,
        status: 'open',
        consumedUnits: null,
        allocatedUnits: null,
        errorText: null,
      }
      frames.push(frame)
      openStack.push(frame)
      continue
    }

    const cuMatch = line.match(/^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) consumed (\d+) of (\d+) compute units/)
    if (cuMatch) {
      const pid = cuMatch[1]
      const consumed = Number(cuMatch[2])
      const limit = Number(cuMatch[3])
      for (let i = openStack.length - 1; i >= 0; i--) {
        if (openStack[i].programId === pid) {
          openStack[i].consumedUnits = consumed
          openStack[i].allocatedUnits = limit
          break
        }
      }
      if (maxConsumed === null || consumed > maxConsumed) maxConsumed = consumed
      if (observedLimit === null || limit > observedLimit) observedLimit = limit
      continue
    }

    const successMatch = line.match(/^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) success/)
    if (successMatch) {
      const pid = successMatch[1]
      for (let i = openStack.length - 1; i >= 0; i--) {
        if (openStack[i].programId === pid) {
          openStack[i].status = 'success'
          openStack.splice(i, 1)
          break
        }
      }
      continue
    }

    const failedMatch = line.match(/^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed: (.+)$/)
    if (failedMatch) {
      const pid = failedMatch[1]
      const errText = failedMatch[2].trim()
      if (!failingProgramId) {
        failingProgramId = pid
        failingLogLine = errText
      }
      for (let i = openStack.length - 1; i >= 0; i--) {
        if (openStack[i].programId === pid) {
          openStack[i].status = 'failed'
          openStack[i].errorText = errText
          openStack.splice(i, 1)
          break
        }
      }
      const hexMatch = errText.match(/custom program error:\s*0x([0-9a-fA-F]+)/i)
      if (hexMatch && customErrorCode === null) {
        customErrorHex = `0x${hexMatch[1].toLowerCase()}`
        customErrorCode = parseInt(hexMatch[1], 16)
      }
      if (/exceeded CUs meter|computational budget|Program failed to complete/i.test(errText)) {
        exhausted = true
      }
      continue
    }

    if (/exceeded CUs meter|ComputationalBudgetExceeded|Program failed to complete/i.test(line)) {
      exhausted = true
      if (!failingLogLine) failingLogLine = line
      if (!failingProgramId && openStack.length > 0) {
        failingProgramId = openStack[openStack.length - 1].programId
      }
    }

    const anchorMatch = line.match(
      /AnchorError\b(?:.*?caused by account:\s*([A-Za-z0-9_]+)\.)?.*?Error Code:\s*([A-Za-z0-9_]+)\.\s*Error Number:\s*(\d+)\.\s*Error Message:\s*(.+?)\.?\s*$/,
    )
    if (anchorMatch) {
      anchorError = {
        accountName: anchorMatch[1] ?? null,
        codeName: anchorMatch[2] ?? null,
        codeNumber: Number(anchorMatch[3]),
        message: anchorMatch[4]?.trim() ?? null,
      }
      if (customErrorCode === null && Number.isFinite(anchorError.codeNumber)) {
        customErrorCode = anchorError.codeNumber
        customErrorHex = `0x${anchorError.codeNumber!.toString(16)}`
      }
      if (!failingProgramId && openStack.length > 0) {
        failingProgramId = openStack[openStack.length - 1].programId
      }
    }

    const lampMatch = line.match(/Transfer:\s*insufficient lamports\s+(\d+),\s*need\s+(\d+)/i)
    if (lampMatch) {
      const available = BigInt(lampMatch[1])
      const required = BigInt(lampMatch[2])
      lamportsShortfall = {
        available,
        required,
        deficit: required > available ? required - available : 0n,
      }
    }

    if (/AccountNotInitialized|UninitializedState|account is not initialized|could not find account/i.test(line)) {
      mentionsMissingAta = true
    }
    if (/Error:\s*insufficient funds/i.test(line)) {
      mentionsInsufficientTokens = true
    }
    if (/slippage|exceeded.*slippage|too.*little|too.*much|min.*out|max.*in|token_min_subceeded|token_max_exceeded|sqrt_price_limit|delta.*check/i.test(line)) {
      mentionsSlippage = true
    }
    if (/blockhash not found|block height exceeded|expired blockhash/i.test(line)) {
      mentionsBlockhash = true
    }
  }

  if (!failingProgramId && openStack.length > 0) {
    failingProgramId = openStack[openStack.length - 1].programId
  }

  const utilizationPct = maxConsumed !== null && observedLimit && observedLimit > 0
    ? Number(((maxConsumed / observedLimit) * 100).toFixed(1))
    : null

  return {
    frames: frames.slice(0, 48),
    failingProgramId,
    failingLogLine,
    anchorError,
    customErrorHex,
    customErrorCode,
    lamportsShortfall,
    computeUnits: {
      consumed: maxConsumed,
      limit: observedLimit,
      utilizationPct,
      exhausted,
    },
    mentionsMissingAta,
    mentionsSlippage,
    mentionsBlockhash,
    mentionsInsufficientTokens,
  }
}

function lookupCustomError(
  programId: string | null,
  code: number,
  composerProgramId: string,
): { entry: ErrorEntry; source: DecodedError['source'] } | null {
  if (programId === SYSTEM_PROGRAM_ID && SYSTEM_ERRORS[code]) {
    return { entry: SYSTEM_ERRORS[code], source: 'system' }
  }
  if ((programId === SPL_TOKEN_ID || programId === TOKEN_2022_ID) && SPL_TOKEN_ERRORS[code]) {
    return { entry: SPL_TOKEN_ERRORS[code], source: 'spl-token' }
  }
  if (programId && isSelfComposeProgram(programId, composerProgramId) && LP_ZAP_ERRORS[code]) {
    return { entry: LP_ZAP_ERRORS[code], source: 'lp-zap' }
  }
  if (programId === JUPITER_V6_ID && JUPITER_V6_ERRORS[code]) {
    return { entry: JUPITER_V6_ERRORS[code], source: 'venue-table' }
  }
  if ((programId === ORCA_WHIRLPOOL_ID || programId === CROPPER_CLMM_ID) && ORCA_WHIRLPOOL_ERRORS[code]) {
    return { entry: ORCA_WHIRLPOOL_ERRORS[code], source: 'venue-table' }
  }
  if (programId === RAYDIUM_AMM_V4 && RAYDIUM_AMM_V4_ERRORS[code]) {
    return { entry: RAYDIUM_AMM_V4_ERRORS[code], source: 'venue-table' }
  }
  if (programId) {
    const idlErrors = getIdlErrors(programId)
    const idlMatch = idlErrors?.get(code)
    if (idlMatch) return { entry: idlMatch, source: 'idl' }
  }
  if (ANCHOR_FRAMEWORK_ERRORS[code]) {
    return { entry: ANCHOR_FRAMEWORK_ERRORS[code], source: 'anchor' }
  }
  return null
}

function decodeErrorPayload(
  rawErr: unknown,
  parsedLogs: ParsedLogs,
  instructionPrograms: string[],
  fallbackProgramId: string | null,
  composerProgramId: string,
): DecodedError | null {
  if (rawErr === null && !parsedLogs.failingLogLine && !parsedLogs.anchorError && !parsedLogs.computeUnits.exhausted && parsedLogs.customErrorCode === null) {
    return null
  }

  let type = 'UnknownError'
  let instructionIndex: number | null = null
  let code: number | null = parsedLogs.customErrorCode
  let rawDetail: unknown = rawErr

  if (typeof rawErr === 'string') {
    type = rawErr
    const hexInStr = rawErr.match(/0x([0-9a-fA-F]+)/)
    if (hexInStr && code === null) code = parseInt(hexInStr[1], 16)
    const customInStr = rawErr.match(/Custom[:(\s]+(\d+)/i)
    if (customInStr && code === null) code = Number(customInStr[1])
  } else if (isPlainObject(rawErr)) {
    if (Array.isArray(rawErr.InstructionError) && rawErr.InstructionError.length >= 2) {
      instructionIndex = typeof rawErr.InstructionError[0] === 'number' ? rawErr.InstructionError[0] : null
      rawDetail = rawErr.InstructionError[1]
      if (typeof rawDetail === 'string') {
        type = rawDetail
      } else if (isPlainObject(rawDetail)) {
        if (typeof rawDetail.Custom === 'number') {
          type = 'Custom'
          code = rawDetail.Custom
        } else {
          type = Object.keys(rawDetail)[0] ?? 'InstructionError'
        }
      }
    } else if (typeof rawErr.message === 'string') {
      type = rawErr.message
      const hexInMsg = rawErr.message.match(/0x([0-9a-fA-F]+)/)
      if (hexInMsg && code === null) code = parseInt(hexInMsg[1], 16)
    } else {
      type = Object.keys(rawErr)[0] ?? 'TransactionError'
    }
  } else if (parsedLogs.computeUnits.exhausted) {
    type = 'ComputationalBudgetExceeded'
  } else if (parsedLogs.anchorError?.codeName) {
    type = 'Custom'
  } else if (parsedLogs.customErrorCode !== null) {
    type = 'Custom'
  } else if (parsedLogs.failingLogLine) {
    type = 'ProgramLogError'
  }

  const programId = parsedLogs.failingProgramId
    ?? (instructionIndex !== null ? instructionPrograms[instructionIndex] ?? null : null)
    ?? fallbackProgramId
  const programName = programLabel(programId, composerProgramId)
  const hexCode = code !== null ? `0x${code.toString(16)}` : parsedLogs.customErrorHex

  if (code !== null) {
    const matched = lookupCustomError(programId, code, composerProgramId)
    if (matched) {
      return {
        raw: rawErr ?? parsedLogs.failingLogLine,
        type,
        instructionIndex,
        code,
        hexCode,
        name: parsedLogs.anchorError?.codeName ?? matched.entry.name,
        message: parsedLogs.anchorError?.message ?? matched.entry.msg,
        programId,
        programName,
        accountName: parsedLogs.anchorError?.accountName ?? null,
        source: matched.source,
      }
    }
  }

  if (parsedLogs.anchorError) {
    return {
      raw: rawErr ?? parsedLogs.failingLogLine,
      type,
      instructionIndex,
      code: parsedLogs.anchorError.codeNumber,
      hexCode,
      name: parsedLogs.anchorError.codeName,
      message: parsedLogs.anchorError.message ?? parsedLogs.anchorError.codeName ?? 'Anchor program error',
      programId,
      programName,
      accountName: parsedLogs.anchorError.accountName,
      source: 'log-parser',
    }
  }

  const runtimeMessages: Record<string, string> = {
    BlockhashNotFound: 'Recent blockhash expired or was not found on the validator',
    ComputationalBudgetExceeded: 'Transaction exceeded its allocated compute unit (CU) budget',
    InsufficientFunds: 'Account has insufficient lamports or tokens for this instruction',
    InsufficientFundsForFee: 'Fee payer lacks sufficient SOL to cover the transaction fee',
    InsufficientFundsForRent: 'Account balance fell below rent-exempt minimum after execution',
    AccountNotFound: 'Referenced fee payer or account does not exist on-chain (0 lamports)',
    UninitializedAccount: 'Expected an initialized account (commonly a missing SPL Associated Token Account)',
    InvalidAccountData: 'Account data did not match the expected layout or discriminator',
    InvalidAccountOwner: 'Account is owned by a different program than expected',
    MissingRequiredSignature: 'Required signer did not sign the transaction',
    PrivilegeEscalation: 'CPI attempted to escalate signer or writable privilege on an account',
    AlreadyProcessed: 'Transaction with this signature was already processed on-chain',
    AccountInUse: 'One or more writable accounts are locked by another transaction in the same slot',
    AccountLoadedTwice: 'The same account address appeared twice in the transaction account keys',
    MaxLoadedAccountsDataSizeExceeded: 'Total loaded account data exceeded the 64 MiB transaction limit',
    NotEnoughAccountKeys: 'Instruction passed fewer accounts than the program expects',
    AccountBorrowFailed: 'Program attempted conflicting mutable borrows of the same account',
    Immutable: 'Attempted to modify a read-only account',
    ReadonlyLamportChange: 'Attempted to change lamports on a read-only account',
    ReadonlyDataModified: 'Attempted to mutate data on a read-only account',
    ProgramFailedToComplete: 'Program aborted due to compute limit, stack overflow, or panic',
    InvalidSeeds: 'Derived PDA seeds did not match the provided account address',
    UnsupportedVersion: 'Transaction version not supported by the RPC or client',
    AddressLookupTableNotFound: 'Referenced Address Lookup Table (ALT) account does not exist',
  }

  const msg = runtimeMessages[type]
    ?? (typeof rawErr === 'string' ? rawErr : parsedLogs.failingLogLine)
    ?? `Transaction failed (${type})`

  return {
    raw: rawErr ?? parsedLogs.failingLogLine,
    type,
    instructionIndex,
    code,
    hexCode,
    name: runtimeMessages[type] ? type : null,
    message: redact(String(msg)).slice(0, 512),
    programId,
    programName,
    accountName: null,
    source: runtimeMessages[type] ? 'solana-runtime' : parsedLogs.failingLogLine ? 'log-parser' : 'unknown',
  }
}

interface DecodedTxSummary {
  version: '0' | 'legacy'
  bytes: number
  oversized: boolean
  payer: string | null
  recentBlockhash: string | null
  instructionCount: number
  instructionPrograms: string[]
  accountKeys: string[]
  computeUnitLimit: number | null
  computeUnitPriceMicroLamports: string | null
  hasSelfCompose: boolean
}

function decodeSerializedTransaction(rawTx: string, composerProgramId: string): DecodedTxSummary {
  let bytes: Buffer
  const trimmed = rawTx.trim()
  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.length % 4 === 0) {
    bytes = Buffer.from(trimmed, 'base64')
  } else {
    bytes = Buffer.from(bs58.decode(trimmed))
  }
  if (bytes.length < 32) throw new Error('Serialized transaction is too short')

  let version: '0' | 'legacy' = '0'
  let accountKeys: string[] = []
  let recentBlockhash: string | null = null
  let compiledIxs: { programIdIndex: number; accounts: number[]; data: Uint8Array }[] = []

  try {
    const vtx = VersionedTransaction.deserialize(bytes)
    version = vtx.version === 'legacy' ? 'legacy' : '0'
    accountKeys = vtx.message.staticAccountKeys.map(k => k.toBase58())
    recentBlockhash = vtx.message.recentBlockhash ?? null
    compiledIxs = vtx.message.compiledInstructions.map(ix => ({
      programIdIndex: ix.programIdIndex,
      accounts: Array.from(ix.accountKeyIndexes),
      data: ix.data,
    }))
  } catch {
    const ltx = Transaction.from(bytes)
    version = 'legacy'
    const msg = ltx.compileMessage()
    accountKeys = msg.accountKeys.map(k => k.toBase58())
    recentBlockhash = msg.recentBlockhash ?? null
    compiledIxs = msg.instructions.map(ix => ({
      programIdIndex: ix.programIdIndex,
      accounts: ix.accounts,
      data: bs58.decode(ix.data),
    }))
  }

  const instructionPrograms: string[] = []
  let computeUnitLimit: number | null = null
  let computeUnitPriceMicroLamports: string | null = null
  let hasSelfCompose = false

  for (const ix of compiledIxs) {
    const pid = accountKeys[ix.programIdIndex] ?? ''
    if (pid) instructionPrograms.push(pid)
    if (pid === COMPUTE_BUDGET_ID && ix.data.length >= 5) {
      const tag = ix.data[0]
      const buf = Buffer.from(ix.data)
      if (tag === 2 && buf.length >= 5) computeUnitLimit = buf.readUInt32LE(1)
      if (tag === 3 && buf.length >= 9) computeUnitPriceMicroLamports = buf.readBigUInt64LE(1).toString()
    }
    if (pid && isSelfComposeProgram(pid, composerProgramId) && ix.data.length > 0) {
      try {
        const desc = decodeCompose(ix.data)
        for (const step of desc.steps) {
          const outerKeyIndex = ix.accounts[step.programIndex]
          const innerPid = outerKeyIndex !== undefined ? accountKeys[outerKeyIndex] : undefined
          if (innerPid && isSelfComposeProgram(innerPid, composerProgramId)) {
            hasSelfCompose = true
          }
        }
      } catch {
        // Malformed compose bytes will be diagnosed rather than treated as self-compose
      }
    }
  }

  return {
    version,
    bytes: bytes.length,
    oversized: bytes.length > MAX_SOLANA_TX_BYTES,
    payer: accountKeys[0] ?? null,
    recentBlockhash,
    instructionCount: compiledIxs.length,
    instructionPrograms,
    accountKeys,
    computeUnitLimit,
    computeUnitPriceMicroLamports,
    hasSelfCompose,
  }
}

interface MissingAtaInfo {
  mint: string
  owner: string
  ata: string
  tokenProgram: string
  rentLamports: number
}

function classifyAndBuildRepairPlan(args: {
  decodedError: DecodedError | null
  parsedLogs: ParsedLogs
  txSummary: DecodedTxSummary | null
  missingAtas: MissingAtaInfo[]
  payerLamports: number | null
  payer: string | null
  requestedSlippageBps: number | null
  requestedCuLimit: number | null
  txSucceeded: boolean
  instructionCount: number
}): {
  verdict: 'ok' | 'diagnosed' | 'partial'
  category: DiagnosisCategory
  categories: DiagnosisCategory[]
  retryable: boolean
  findings: ForensicFinding[]
  repairPlan: RepairAction[]
} {
  const {
    decodedError,
    parsedLogs,
    txSummary,
    missingAtas,
    payerLamports,
    payer,
    requestedSlippageBps,
    requestedCuLimit,
    txSucceeded,
    instructionCount,
  } = args

  if (txSucceeded && missingAtas.length === 0 && !txSummary?.oversized) {
    return {
      verdict: 'ok',
      category: 'succeeded',
      categories: ['succeeded'],
      retryable: false,
      findings: [],
      repairPlan: [],
    }
  }

  const findings: ForensicFinding[] = []
  const repairPlan: RepairAction[] = []
  const catSet = new Set<DiagnosisCategory>()
  const errName = `${decodedError?.type ?? ''} ${decodedError?.name ?? ''} ${decodedError?.message ?? ''}`

  // 1. Oversized transaction (> 1232 bytes)
  if (txSummary?.oversized) {
    catSet.add('tx_too_large')
    findings.push({
      category: 'tx_too_large',
      severity: 'critical',
      summary: `Transaction exceeds Solana 1232-byte wire limit (${txSummary.bytes} bytes)`,
      detail: `Serialized transaction is ${txSummary.bytes} bytes (${txSummary.bytes - MAX_SOLANA_TX_BYTES} bytes over limit).`,
      evidence: { bytes: txSummary.bytes, maxBytes: MAX_SOLANA_TX_BYTES },
    })
    repairPlan.push({
      priority: 1,
      action: 'compress_with_alt_or_split',
      title: 'Add Address Lookup Table (ALT) or split batch',
      reason: `Transaction is ${txSummary.bytes} bytes; Solana maximum is ${MAX_SOLANA_TX_BYTES} bytes.`,
      patch: { useVersionedV0WithAlt: true, maxInstructionsPerTx: Math.max(1, Math.min(4, instructionCount - 1)) },
    })
  }

  // 2. Expired / missing blockhash
  const isBlockhash =
    decodedError?.type === 'BlockhashNotFound'
    || /blockhash not found|block height exceeded|TransactionExpiredBlockheightExceededError|expired blockhash/i.test(errName)
    || parsedLogs.mentionsBlockhash
  if (isBlockhash) {
    catSet.add('blockhash_expired')
    findings.push({
      category: 'blockhash_expired',
      severity: 'high',
      summary: 'Recent blockhash expired before landing',
      detail: 'Validators reject transactions whose blockhash is older than ~150 slots (~60 seconds).',
      evidence: { recentBlockhash: txSummary?.recentBlockhash ?? null },
    })
    repairPlan.push({
      priority: 1,
      action: 'refresh_blockhash',
      title: 'Fetch fresh confirmed blockhash and re-sign',
      reason: 'Current blockhash is expired or unknown to the cluster.',
      patch: { commitment: 'confirmed', maxAgeMs: 45_000, addPriorityFeeMicroLamports: 50_000 },
    })
  }

  // 3. Compute budget exceeded / near exhaustion
  const isCuExhausted =
    decodedError?.type === 'ComputationalBudgetExceeded'
    || decodedError?.type === 'ProgramFailedToComplete'
    || parsedLogs.computeUnits.exhausted
    || /exceeded CUs meter|computational budget/i.test(errName)
  const observedLimit = txSummary?.computeUnitLimit ?? requestedCuLimit ?? parsedLogs.computeUnits.limit ?? 200_000
  const observedConsumed = parsedLogs.computeUnits.consumed
  if (isCuExhausted || (parsedLogs.computeUnits.utilizationPct !== null && parsedLogs.computeUnits.utilizationPct >= 92)) {
    catSet.add('compute_budget_exceeded')
    const baseCu = Math.max(observedConsumed ?? 0, observedLimit)
    const recommendedCu = Math.min(MAX_CU_LIMIT, Math.max(400_000, Math.ceil((baseCu * 1.4) / 10_000) * 10_000))
    findings.push({
      category: 'compute_budget_exceeded',
      severity: isCuExhausted ? 'critical' : 'medium',
      summary: isCuExhausted
        ? `Compute budget exhausted (limit ${observedLimit.toLocaleString()} CU)`
        : `Compute usage critically close to limit (${parsedLogs.computeUnits.utilizationPct}%)`,
      detail: observedConsumed !== null
        ? `Execution consumed ${observedConsumed.toLocaleString()} of ${observedLimit.toLocaleString()} CU.`
        : `Transaction ran out of compute units; default Solana limit is 200,000 CU when SetComputeUnitLimit is omitted.`,
      evidence: { consumed: observedConsumed, limit: observedLimit, recommendedComputeUnitLimit: recommendedCu },
    })
    repairPlan.push({
      priority: 1,
      action: 'increase_compute_units',
      title: `Prepend SetComputeUnitLimit(${recommendedCu})`,
      reason: `Raise CU cap above ${observedLimit} so CPIs complete with ~40% headroom.`,
      patch: {
        computeUnitLimit: recommendedCu,
        computeUnitPriceMicroLamports: txSummary?.computeUnitPriceMicroLamports ? Number(txSummary.computeUnitPriceMicroLamports) : 25_000,
      },
    })
  }

  // 4. Slippage / price limit / lp-zap delta check failure
  const isSlippage =
    /slippage|exceededslippage|tokenminsubceeded|tokenmaxexceeded|toomuchsolrequired|toolittlesolreceived|exceeded.*slippage|min.*out|max.*in|sqrtpricelimit|deltacheckfailed|exactoutamountnotmatched|priceimpact|amountoutlessthanminimum/i.test(errName)
    || parsedLogs.mentionsSlippage
    || (decodedError?.source === 'lp-zap' && decodedError.code === 2)
  if (isSlippage) {
    catSet.add('slippage_exceeded')
    const currentBps = requestedSlippageBps ?? 100
    const suggestedBps = Math.min(1000, Math.max(150, Math.round(currentBps * 2)))
    findings.push({
      category: 'slippage_exceeded',
      severity: 'high',
      summary: `Slippage or output-bound check failed${decodedError?.name ? ` (${decodedError.name})` : ''}`,
      detail: decodedError?.message ?? 'Pool price moved between quoting and execution, causing minimum output check to revert.',
      evidence: {
        programId: decodedError?.programId ?? null,
        programName: decodedError?.programName ?? null,
        code: decodedError?.code ?? null,
        currentSlippageBps: requestedSlippageBps,
        suggestedSlippageBps: suggestedBps,
      },
    })
    repairPlan.push({
      priority: 1,
      action: 'widen_slippage_and_requote',
      title: `Re-quote fresh pool state with ${suggestedBps} bps slippage`,
      reason: 'Stale quote or volatile pool moved past minimum output tolerance.',
      patch: {
        requote: true,
        suggestedSlippageBps: suggestedBps,
        reduceTradeSizeIfImpactHigh: true,
      },
    })
  }

  // 5. Missing / uninitialized ATAs (either detected via RPC or error code 3012 / UninitializedState)
  const isMissingAtaErr =
    decodedError?.type === 'UninitializedAccount'
    || decodedError?.code === 3012
    || (decodedError?.source === 'spl-token' && decodedError.code === 9)
    || parsedLogs.mentionsMissingAta
  if (missingAtas.length > 0 || isMissingAtaErr) {
    catSet.add('missing_ata')
    if (missingAtas.length > 0) {
      findings.push({
        category: 'missing_ata',
        severity: 'high',
        summary: `${missingAtas.length} required Associated Token Account(s) not initialized`,
        detail: `Missing ATA(s) for mint(s): ${missingAtas.map(a => a.mint).join(', ')}.`,
        evidence: { missingAtas },
      })
      for (const ata of missingAtas) {
        repairPlan.push({
          priority: 1,
          action: 'create_missing_ata',
          title: `Create idempotent ATA for ${ata.mint.slice(0, 6)}...`,
          reason: `Token account ${ata.ata} does not exist on-chain yet.`,
          patch: {
            mint: ata.mint,
            owner: ata.owner,
            ata: ata.ata,
            tokenProgram: ata.tokenProgram,
            rentLamports: ata.rentLamports,
            composerStep: {
              programId: 'native',
              instruction: 'createAtaIdempotent',
              args: { mint: ata.mint, owner: ata.owner, tokenProgram: ata.tokenProgram },
              accounts: {},
            },
          },
        })
      }
    } else {
      findings.push({
        category: 'missing_ata',
        severity: 'high',
        summary: `Uninitialized account${decodedError?.accountName ? ` (${decodedError.accountName})` : ''}`,
        detail: decodedError?.message ?? 'Program expected an initialized account (typically an SPL Associated Token Account).',
        evidence: { accountName: decodedError?.accountName ?? null, code: decodedError?.code ?? null },
      })
      repairPlan.push({
        priority: 1,
        action: 'create_missing_ata',
        title: 'Prepend createAssociatedTokenAccountIdempotent instruction',
        reason: 'Initialize missing user/fee token account before executing the target instruction.',
        patch: {
          accountName: decodedError?.accountName ?? null,
          owner: payer,
          composerStep: {
            programId: 'native',
            instruction: 'createAtaIdempotent',
            args: { ...(payer ? { owner: payer } : {}) },
            accounts: {},
          },
        },
      })
    }
  }

  // 6. Insufficient SOL (native lamports) vs Insufficient SPL token balance
  const isNativeSolShortfall =
    parsedLogs.lamportsShortfall !== null
    || decodedError?.type === 'InsufficientFundsForFee'
    || decodedError?.type === 'InsufficientFundsForRent'
    || decodedError?.type === 'AccountNotFound'
    || (decodedError?.source === 'system' && decodedError.code === 1)
    || (payerLamports !== null && payerLamports < MIN_RECOMMENDED_SOL_LAMPORTS)
  const isSplTokenShortfall =
    (decodedError?.source === 'spl-token' && decodedError.code === 1)
    || (decodedError?.source === 'venue-table' && decodedError.name === 'InsufficientFunds')
    || (parsedLogs.mentionsInsufficientTokens && !isNativeSolShortfall)
    || (decodedError?.type === 'InsufficientFunds' && !isNativeSolShortfall)

  if (isNativeSolShortfall) {
    catSet.add('insufficient_sol')
    const deficit = parsedLogs.lamportsShortfall
      ? parsedLogs.lamportsShortfall.deficit
      : payerLamports !== null
        ? BigInt(Math.max(0, MIN_RECOMMENDED_SOL_LAMPORTS - payerLamports))
        : BigInt(MIN_RECOMMENDED_SOL_LAMPORTS)
    const minTopUp = deficit + BigInt(missingAtas.length * ATA_RENT_LAMPORTS) + 1_000_000n
    findings.push({
      category: 'insufficient_sol',
      severity: 'critical',
      summary: parsedLogs.lamportsShortfall
        ? `Insufficient SOL: have ${parsedLogs.lamportsShortfall.available} lamports, need ${parsedLogs.lamportsShortfall.required}`
        : 'Insufficient SOL for rent, transfer, or transaction fees',
      detail: `Fund payer wallet with at least ${(Number(minTopUp) / 1e9).toFixed(6)} SOL to cover rent and fees.`,
      evidence: {
        payer,
        payerLamports,
        availableLamports: parsedLogs.lamportsShortfall?.available.toString() ?? (payerLamports !== null ? String(payerLamports) : null),
        requiredLamports: parsedLogs.lamportsShortfall?.required.toString() ?? null,
        deficitLamports: deficit.toString(),
      },
    })
    repairPlan.push({
      priority: 1,
      action: 'fund_payer_sol',
      title: `Top up payer with >= ${(Number(minTopUp) / 1e9).toFixed(4)} SOL`,
      reason: 'Payer lacks native SOL for lamport transfer, ATA rent (~0.00204 SOL each), or tx fee.',
      patch: {
        payer,
        recommendedTopUpLamports: minTopUp.toString(),
      },
    })
  }

  if (isSplTokenShortfall) {
    catSet.add('insufficient_token_balance')
    findings.push({
      category: 'insufficient_token_balance',
      severity: 'high',
      summary: 'Insufficient SPL token balance in source account',
      detail: decodedError?.message ?? 'Source token account does not hold enough base units for the requested swap or transfer.',
      evidence: { programId: decodedError?.programId ?? null, code: decodedError?.code ?? null },
    })
    repairPlan.push({
      priority: 1,
      action: 'reduce_amount_or_fund_token',
      title: 'Query live token balance and cap input amount (or wrap SOL)',
      reason: 'Requested input amount exceeds available SPL token balance (if spending SOL, ensure wSOL ATA is funded and synced).',
      patch: {
        checkTokenBalanceFirst: true,
        wrapSolIfInputIsWsol: true,
      },
    })
  }

  // 7. Signature / privilege / writable errors
  const isSigOrPriv =
    decodedError?.type === 'MissingRequiredSignature'
    || decodedError?.type === 'PrivilegeEscalation'
    || decodedError?.type === 'Immutable'
    || decodedError?.type === 'ReadonlyLamportChange'
    || decodedError?.type === 'ReadonlyDataModified'
    || decodedError?.code === 2000
    || decodedError?.code === 2002
    || decodedError?.code === 3006
    || decodedError?.code === 3010
  if (isSigOrPriv) {
    catSet.add('signature_or_privilege')
    findings.push({
      category: 'signature_or_privilege',
      severity: 'high',
      summary: `Signer or writable flag mismatch (${decodedError?.name ?? decodedError?.type})`,
      detail: decodedError?.message ?? 'An account was missing a required signature or writable flag.',
      evidence: { accountName: decodedError?.accountName ?? null, code: decodedError?.code ?? null },
    })
    repairPlan.push({
      priority: 1,
      action: 'fix_account_meta_flags',
      title: 'Fix signer/writable AccountMeta flags on failing instruction',
      reason: decodedError?.message ?? 'Program requires account to be marked writable or signed.',
      patch: {
        instructionIndex: decodedError?.instructionIndex ?? null,
        accountName: decodedError?.accountName ?? null,
        ensureWritable: decodedError?.code === 2000 || decodedError?.code === 3006 || decodedError?.type === 'Immutable' || decodedError?.type === 'ReadonlyLamportChange' || decodedError?.type === 'ReadonlyDataModified',
        ensureSigner: decodedError?.code === 2002 || decodedError?.code === 3010 || decodedError?.type === 'MissingRequiredSignature',
      },
    })
  }

  // 8. Account constraints / PDA seeds / wrong program owner / Token-2022 mismatch
  const isConstraint =
    decodedError?.type === 'InvalidAccountOwner'
    || decodedError?.type === 'InvalidAccountData'
    || decodedError?.type === 'InvalidSeeds'
    || decodedError?.type === 'NotEnoughAccountKeys'
    || decodedError?.type === 'AccountLoadedTwice'
    || (decodedError?.source === 'anchor' && decodedError.code !== null && decodedError.code !== 3012 && !isSigOrPriv)
    || (decodedError?.source === 'spl-token' && (decodedError.code === 2 || decodedError.code === 3 || decodedError.code === 4 || decodedError.code === 18))
    || (decodedError?.source === 'venue-table' && decodedError.code === 6014)
  if (isConstraint) {
    catSet.add('account_constraint')
    findings.push({
      category: 'account_constraint',
      severity: 'high',
      summary: `Account constraint or program mismatch (${decodedError?.name ?? decodedError?.type})`,
      detail: decodedError?.message ?? 'Provided accounts did not satisfy program seeds, owner, mint, or Token-2022 constraints.',
      evidence: {
        programId: decodedError?.programId ?? null,
        accountName: decodedError?.accountName ?? null,
        code: decodedError?.code ?? null,
      },
    })
    repairPlan.push({
      priority: 2,
      action: 'fix_account_constraints',
      title: 'Re-derive PDAs and verify Token vs Token-2022 program IDs',
      reason: decodedError?.message ?? 'Account owner, mint, or PDA seeds did not match program expectations.',
      patch: {
        programId: decodedError?.programId ?? null,
        instructionIndex: decodedError?.instructionIndex ?? null,
        accountName: decodedError?.accountName ?? null,
        verifyTokenProgramOwner: true,
      },
    })
  }

  // 9. Duplicate / account in use
  const isDupOrInUse =
    decodedError?.type === 'AlreadyProcessed'
    || decodedError?.type === 'AccountInUse'
    || (decodedError?.source === 'system' && decodedError.code === 0)
    || (decodedError?.source === 'spl-token' && decodedError.code === 6)
  if (isDupOrInUse) {
    catSet.add('duplicate_or_in_use')
    findings.push({
      category: 'duplicate_or_in_use',
      severity: 'medium',
      summary: `Duplicate transaction or account already in use (${decodedError?.name ?? decodedError?.type})`,
      detail: decodedError?.message ?? 'Transaction already landed or target account already exists.',
    })
    repairPlan.push({
      priority: 2,
      action: 'verify_prior_signature',
      title: 'Check confirmation status or switch to idempotent account init',
      reason: 'Avoid double-execution; use createAtaIdempotent for token accounts.',
      patch: { useIdempotentAta: true, checkSignatureStatus: true },
    })
  }

  // 10. Generic custom program error if not yet categorized
  if (catSet.size === 0 && decodedError) {
    const cat: DiagnosisCategory = decodedError.code !== null ? 'program_custom_error' : 'unknown'
    catSet.add(cat)
    findings.push({
      category: cat,
      severity: 'high',
      summary: `${decodedError.programName ?? decodedError.programId ?? 'Program'} failed: ${decodedError.name ?? decodedError.type}`,
      detail: decodedError.message,
      evidence: {
        programId: decodedError.programId,
        code: decodedError.code,
        hexCode: decodedError.hexCode,
        instructionIndex: decodedError.instructionIndex,
      },
    })
    repairPlan.push({
      priority: 2,
      action: 'inspect_program_idl_and_resimulate',
      title: 'Inspect failing instruction accounts/args and re-simulate',
      reason: decodedError.message,
      patch: {
        programId: decodedError.programId,
        instructionIndex: decodedError.instructionIndex,
        code: decodedError.code,
        hexCode: decodedError.hexCode,
      },
    })
  }

  // Sort repair actions by priority
  repairPlan.sort((a, b) => a.priority - b.priority)
  if (catSet.size === 0 && !decodedError && findings.length === 0) {
    return {
      verdict: 'ok',
      category: 'succeeded',
      categories: ['succeeded'],
      retryable: false,
      findings: [],
      repairPlan: [],
    }
  }
  const categories = [...catSet]
  const category: DiagnosisCategory = categories[0] ?? 'unknown'
  const retryable =
    categories.includes('blockhash_expired')
    || categories.includes('slippage_exceeded')
    || categories.includes('compute_budget_exceeded')
    || categories.includes('missing_ata')

  const verdict: 'ok' | 'diagnosed' | 'partial' =
    category !== 'unknown' && findings.length > 0 ? 'diagnosed' : 'partial'

  return { verdict, category, categories, retryable, findings, repairPlan }
}

async function rpcCall(
  rpcUrl: string,
  fetcher: typeof fetch,
  method: string,
  params: unknown[],
): Promise<any> {
  const r = await fetcher(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  })
  if (!r.ok) throw new Error(`RPC HTTP ${r.status}`)
  const j = (await r.json()) as any
  if (j?.error) throw new Error(typeof j.error?.message === 'string' ? j.error.message : 'RPC error')
  return j?.result
}

async function checkMissingAtasAndSol(
  rpcUrl: string,
  fetcher: typeof fetch,
  payer: string,
  mints: string[],
): Promise<{ payerLamports: number | null; missingAtas: MissingAtaInfo[] }> {
  const ownerPk = new PublicKey(payer)
  const uniqueMints = [...new Set(mints)].slice(0, MAX_MINTS)

  // Step 1: fetch payer + mint accounts to determine SOL balance & Token vs Token-2022 owner
  const firstBatch = [payer, ...uniqueMints]
  const res1 = await rpcCall(rpcUrl, fetcher, 'getMultipleAccounts', [
    firstBatch,
    { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 0 } },
  ])
  const values1: any[] = Array.isArray(res1?.value) ? res1.value : []
  const payerInfo = values1[0]
  const payerLamports = payerInfo && typeof payerInfo.lamports === 'number' ? payerInfo.lamports : (values1.length > 0 ? 0 : null)

  if (uniqueMints.length === 0) return { payerLamports, missingAtas: [] }

  const ataCandidates: { mint: string; tokenProgram: string; ata: string }[] = []
  for (let i = 0; i < uniqueMints.length; i++) {
    const mint = uniqueMints[i]
    const mintInfo = values1[i + 1]
    const tokenProgStr = mintInfo?.owner === TOKEN_2022_ID ? TOKEN_2022_ID : SPL_TOKEN_ID
    const tokenProgPk = new PublicKey(tokenProgStr)
    const ataPk = getAssociatedTokenAddressSync(
      new PublicKey(mint),
      ownerPk,
      true,
      tokenProgPk,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    ataCandidates.push({ mint, tokenProgram: tokenProgStr, ata: ataPk.toBase58() })
  }

  const res2 = await rpcCall(rpcUrl, fetcher, 'getMultipleAccounts', [
    ataCandidates.map(c => c.ata),
    { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 0 } },
  ])
  const values2: any[] = Array.isArray(res2?.value) ? res2.value : []
  const missingAtas: MissingAtaInfo[] = []
  for (let i = 0; i < ataCandidates.length; i++) {
    if (!values2[i]) {
      missingAtas.push({
        mint: ataCandidates[i].mint,
        owner: payer,
        ata: ataCandidates[i].ata,
        tokenProgram: ataCandidates[i].tokenProgram,
        rentLamports: ATA_RENT_LAMPORTS,
      })
    }
  }
  return { payerLamports, missingAtas }
}

function sanitizeUpstreamError(raw: string, rpcUrl?: string): string {
  let out = redact(raw)
  if (rpcUrl) {
    out = out.split(rpcUrl).join('[rpc]')
    try {
      const u = new URL(rpcUrl)
      for (const v of u.searchParams.values()) {
        if (v.length >= 6) out = out.split(v).join('***')
      }
    } catch {
      // ignore invalid URL
    }
  }
  out = out.replace(/([?&](?:api[-_]?key|token|key)=)[^&\s]+/gi, '$1***')
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
  return out.slice(0, 300)
}

function badRequest(error: string, code: string): { status: number; body: Record<string, unknown> } {
  return { status: 400, body: { error, code } }
}

async function handleComposerDiagnose(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    if (!isPlainObject(body)) {
      return badRequest('Request body must be a JSON object', 'INVALID_BODY')
    }

    const composerProgramId = typeof ctx.composerProgramId === 'string' && validPublicKey(ctx.composerProgramId)
      ? ctx.composerProgramId
      : (config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID)
    const rpcUrl = typeof ctx.rpcUrl === 'string' && ctx.rpcUrl.trim()
      ? ctx.rpcUrl.trim()
      : (config.solanaQuoteRpc ?? config.solanaRpc)
    const fetcher = typeof ctx.fetch === 'function' ? ctx.fetch : solanaRpcFetch

    // Validate optional inputs strictly
    const hasSignature = body.signature !== undefined && body.signature !== null && body.signature !== ''
    const hasTransaction = body.transaction !== undefined && body.transaction !== null && body.transaction !== ''
    const hasLogs = body.logs !== undefined
    const hasError = body.error !== undefined || body.err !== undefined
    const hasInstructions = body.instructions !== undefined

    if (!hasSignature && !hasTransaction && !hasLogs && !hasError && !hasInstructions) {
      return badRequest(
        'Provide at least one of: signature, transaction, logs, error, or instructions',
        'MISSING_INPUT',
      )
    }

    let signature: string | null = null
    if (hasSignature) {
      if (!validSignature(body.signature)) {
        return badRequest('signature must be a valid base58 64-byte Solana transaction signature', 'INVALID_SIGNATURE')
      }
      signature = body.signature
    }

    let payer: string | null = null
    if (body.payer !== undefined && body.payer !== null && body.payer !== '') {
      if (!validPublicKey(body.payer)) {
        return badRequest('payer must be a valid base58 Solana public key', 'INVALID_PAYER')
      }
      payer = body.payer
    }

    let fallbackProgramId: string | null = null
    if (body.programId !== undefined && body.programId !== null && body.programId !== '') {
      if (!validPublicKey(body.programId)) {
        return badRequest('programId must be a valid base58 Solana public key', 'INVALID_PROGRAM_ID')
      }
      if (isSelfComposeProgram(body.programId, composerProgramId)) {
        return badRequest('Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
      }
      fallbackProgramId = body.programId
    }

    const mints: string[] = []
    if (body.mints !== undefined) {
      if (!Array.isArray(body.mints)) {
        return badRequest('mints must be an array of base58 mint addresses', 'INVALID_MINTS')
      }
      if (body.mints.length > MAX_MINTS) {
        return badRequest(`Maximum ${MAX_MINTS} mints per diagnose request`, 'TOO_MANY_MINTS')
      }
      for (const m of body.mints) {
        if (!validPublicKey(m)) {
          return badRequest('Every entry in mints must be a valid base58 Solana public key', 'INVALID_MINT')
        }
        mints.push(m)
      }
    }

    let inputLogs: string[] = []
    if (hasLogs) {
      if (!Array.isArray(body.logs)) {
        return badRequest('logs must be an array of strings', 'INVALID_LOGS')
      }
      if (body.logs.length > MAX_LOGS) {
        return badRequest(`Maximum ${MAX_LOGS} log lines per diagnose request`, 'TOO_MANY_LOGS')
      }
      for (const line of body.logs) {
        if (typeof line !== 'string') {
          return badRequest('Every entry in logs must be a string', 'INVALID_LOGS')
        }
        inputLogs.push(line.slice(0, MAX_LOG_LINE_LEN))
      }
    }

    let inputError: unknown = body.error !== undefined ? body.error : body.err
    if (inputError !== undefined && inputError !== null) {
      if (typeof inputError === 'string') {
        if (inputError.length > 4096) return badRequest('error string exceeds 4096 characters', 'INVALID_ERROR')
      } else if (isPlainObject(inputError)) {
        if (JSON.stringify(inputError).length > 8192) return badRequest('error object exceeds 8192 bytes', 'INVALID_ERROR')
      } else {
        return badRequest('error must be a string or object', 'INVALID_ERROR')
      }
    } else {
      inputError = null
    }

    const instructionProgramsFromBody: string[] = []
    if (hasInstructions) {
      if (!Array.isArray(body.instructions) || body.instructions.length === 0) {
        return badRequest('instructions must be a non-empty array', 'INVALID_INSTRUCTIONS')
      }
      if (body.instructions.length > MAX_STEPS) {
        return badRequest(`Maximum ${MAX_STEPS} instructions per diagnose request`, 'TOO_MANY_STEPS')
      }
      for (const step of body.instructions) {
        if (!isPlainObject(step)) {
          return badRequest('Every instruction step must be an object', 'INVALID_INSTRUCTIONS')
        }
        const pid = typeof step.programId === 'string' ? step.programId.trim() : ''
        if (!pid || (pid !== 'native' && !validPublicKey(pid))) {
          return badRequest('Each instruction step requires a valid base58 programId or "native"', 'INVALID_PROGRAM_ID')
        }
        if (isSelfComposeProgram(pid, composerProgramId)) {
          return badRequest('Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
        }
        instructionProgramsFromBody.push(pid)
        if (isPlainObject(step.accounts)) {
          for (const addr of Object.values(step.accounts)) {
            if (typeof addr !== 'string' || !validPublicKey(addr)) {
              return badRequest('Every instruction account address must be a valid base58 public key', 'INVALID_ACCOUNT')
            }
          }
        }
        if (isPlainObject(step.args) && typeof step.args.mint === 'string') {
          if (!validPublicKey(step.args.mint)) {
            return badRequest('Instruction args.mint must be a valid base58 public key', 'INVALID_MINT')
          }
          if (mints.length < MAX_MINTS && !mints.includes(step.args.mint)) mints.push(step.args.mint)
        }
      }
    }

    let requestedSlippageBps: number | null = null
    if (body.slippageBps !== undefined && body.slippageBps !== null) {
      const n = Number(body.slippageBps)
      if (!Number.isInteger(n) || n < 0 || n > 50_000) {
        return badRequest('slippageBps must be an integer between 0 and 50000', 'INVALID_SLIPPAGE')
      }
      requestedSlippageBps = n
    }

    let requestedCuLimit: number | null = null
    if (body.computeUnitLimit !== undefined && body.computeUnitLimit !== null) {
      const n = Number(body.computeUnitLimit)
      if (!Number.isInteger(n) || n < 1 || n > MAX_CU_LIMIT) {
        return badRequest(`computeUnitLimit must be an integer between 1 and ${MAX_CU_LIMIT}`, 'INVALID_CU_LIMIT')
      }
      requestedCuLimit = n
    }

    // Decode serialized transaction if supplied
    let txSummary: DecodedTxSummary | null = null
    if (hasTransaction) {
      if (typeof body.transaction !== 'string' || body.transaction.length > MAX_TX_BASE64_LEN) {
        return badRequest(`transaction must be a base64/base58 string <= ${MAX_TX_BASE64_LEN} chars`, 'INVALID_TRANSACTION')
      }
      try {
        txSummary = decodeSerializedTransaction(body.transaction, composerProgramId)
      } catch {
        return badRequest('Unable to deserialize Solana transaction payload', 'INVALID_TRANSACTION')
      }
      if (txSummary.hasSelfCompose) {
        return badRequest('Self-composition of lp-zap program is disallowed', 'SELF_COMPOSE_DISALLOWED')
      }
      if (!payer && txSummary.payer) payer = txSummary.payer
    }

    // Gather on-chain telemetry via Holosol RPC when signature or simulate requested
    let effectiveLogs = [...inputLogs]
    let effectiveErr: unknown = inputError
    let instructionPrograms: string[] = txSummary?.instructionPrograms ?? instructionProgramsFromBody
    let slot: number | null = null
    let blockTime: number | null = null
    let feeLamports: number | null = null
    let rpcUnitsConsumed: number | null = null
    let txSucceeded = false
    let sourceMode: 'signature' | 'simulation' | 'offline' = 'offline'
    let rpcEnrichment: 'completed' | 'skipped' | 'unavailable' = 'skipped'

    if (signature) {
      if (!rpcUrl) {
        return {
          status: 503,
          body: { error: 'Solana RPC not configured for signature lookup', code: 'RPC_UNAVAILABLE' },
        }
      }
      sourceMode = 'signature'
      let txResp: any
      try {
        txResp = await rpcCall(rpcUrl, fetcher, 'getTransaction', [
          signature,
          { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
        ])
      } catch (err) {
        return {
          status: 502,
          body: {
            error: sanitizeUpstreamError(err instanceof Error ? err.message : 'Failed to fetch transaction from RPC', rpcUrl),
            code: 'RPC_UPSTREAM_ERROR',
          },
        }
      }
      if (!txResp) {
        return {
          status: 404,
          body: { error: 'Transaction signature not found on chain', code: 'TX_NOT_FOUND', signature },
        }
      }
      slot = typeof txResp.slot === 'number' ? txResp.slot : null
      blockTime = typeof txResp.blockTime === 'number' ? txResp.blockTime : null
      const meta = txResp.meta ?? {}
      feeLamports = typeof meta.fee === 'number' ? meta.fee : null
      rpcUnitsConsumed = typeof meta.computeUnitsConsumed === 'number' ? meta.computeUnitsConsumed : null
      if (effectiveErr === null && meta.err !== undefined) effectiveErr = meta.err
      if (effectiveLogs.length === 0 && Array.isArray(meta.logMessages)) {
        effectiveLogs = meta.logMessages.slice(0, MAX_LOGS).map(String)
      }
      const msg = txResp.transaction?.message
      if (msg && Array.isArray(msg.accountKeys)) {
        const allKeys: string[] = [
          ...msg.accountKeys,
          ...(meta.loadedAddresses?.writable ?? []),
          ...(meta.loadedAddresses?.readonly ?? []),
        ]
        if (!payer && allKeys[0] && validPublicKey(allKeys[0])) payer = allKeys[0]
        if (Array.isArray(msg.instructions)) {
          instructionPrograms = msg.instructions
            .map((ix: any) => allKeys[ix?.programIdIndex])
            .filter((p: unknown): p is string => typeof p === 'string')
        }
      }
      for (const bal of [...(meta.preTokenBalances ?? []), ...(meta.postTokenBalances ?? [])]) {
        if (typeof bal?.mint === 'string' && validPublicKey(bal.mint) && mints.length < MAX_MINTS && !mints.includes(bal.mint)) {
          mints.push(bal.mint)
        }
      }
      txSucceeded = meta.err === null
      rpcEnrichment = 'completed'
    } else if (hasTransaction && txSummary && body.simulate !== false && (effectiveLogs.length === 0 && effectiveErr === null) && rpcUrl) {
      sourceMode = 'simulation'
      try {
        const simResp = await rpcCall(rpcUrl, fetcher, 'simulateTransaction', [
          (body.transaction as string).trim(),
          { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
        ])
        const val = simResp?.value ?? {}
        effectiveErr = val.err ?? null
        effectiveLogs = Array.isArray(val.logs) ? val.logs.slice(0, MAX_LOGS).map(String) : []
        rpcUnitsConsumed = typeof val.unitsConsumed === 'number' ? val.unitsConsumed : null
        txSucceeded = val.err === null
        rpcEnrichment = 'completed'
      } catch {
        rpcEnrichment = 'unavailable'
      }
    }

    // Optional on-chain ATA & SOL balance preflight
    let payerLamports: number | null = null
    let missingAtas: MissingAtaInfo[] = []
    const shouldCheckAccounts = body.checkAccounts !== false && Boolean(rpcUrl && payer && (mints.length > 0 || !txSucceeded))
    if (shouldCheckAccounts && rpcUrl && payer) {
      try {
        const acctCheck = await checkMissingAtasAndSol(rpcUrl, fetcher, payer, mints)
        payerLamports = acctCheck.payerLamports
        missingAtas = acctCheck.missingAtas
        rpcEnrichment = 'completed'
      } catch {
        if (rpcEnrichment === 'skipped') rpcEnrichment = 'unavailable'
      }
    }

    const parsedLogs = parseProgramLogs(effectiveLogs, composerProgramId)
    if (rpcUnitsConsumed !== null && parsedLogs.computeUnits.consumed === null) {
      parsedLogs.computeUnits.consumed = rpcUnitsConsumed
    }

    const decodedError = txSucceeded
      ? null
      : decodeErrorPayload(
          effectiveErr,
          parsedLogs,
          instructionPrograms,
          fallbackProgramId,
          composerProgramId,
        )

    const classification = classifyAndBuildRepairPlan({
      decodedError,
      parsedLogs,
      txSummary,
      missingAtas,
      payerLamports,
      payer,
      requestedSlippageBps,
      requestedCuLimit,
      txSucceeded,
      instructionCount: txSummary?.instructionCount ?? instructionPrograms.length,
    })

    return {
      status: 200,
      body: {
        ok: true,
        sourceMode,
        rpcEnrichment,
        verdict: classification.verdict,
        category: classification.category,
        categories: classification.categories,
        retryable: classification.retryable,
        ...(signature ? { signature } : {}),
        ...(slot !== null ? { slot } : {}),
        ...(blockTime !== null ? { blockTime } : {}),
        ...(feeLamports !== null ? { feeLamports } : {}),
        payer,
        decodedError,
        computeUnits: {
          consumed: parsedLogs.computeUnits.consumed,
          limit: txSummary?.computeUnitLimit ?? requestedCuLimit ?? parsedLogs.computeUnits.limit,
          utilizationPct: parsedLogs.computeUnits.utilizationPct,
          exhausted: parsedLogs.computeUnits.exhausted,
        },
        ...(txSummary ? {
          transactionInfo: {
            version: txSummary.version,
            bytes: txSummary.bytes,
            maxBytes: MAX_SOLANA_TX_BYTES,
            oversized: txSummary.oversized,
            instructionCount: txSummary.instructionCount,
            recentBlockhash: txSummary.recentBlockhash,
            computeUnitPriceMicroLamports: txSummary.computeUnitPriceMicroLamports,
          },
        } : {}),
        accounts: {
          payerLamports,
          missingAtas,
        },
        callStack: parsedLogs.frames,
        findings: classification.findings,
        repairPlan: classification.repairPlan,
        composerProgramId,
      },
    }
  } catch {
    return {
      status: 500,
      body: { error: 'Internal diagnostics error', code: 'DIAGNOSE_INTERNAL_ERROR' },
    }
  }
}

export const composerDiagnoseEndpoint: X402EndpointSpec = {
  id: 'composer-diagnose',
  path: COMPOSER_DIAGNOSE_PATH,
  method: 'POST',
  priceUsdcMicro: COMPOSER_DIAGNOSE_PRICE_USDC_MICRO,
  summary: 'Diagnose failed Solana transactions with repair hints',
  description:
    'Forensic analysis for failed Solana transactions by signature, serialized base64 tx, RPC error/logs, or instruction steps. Decodes runtime, Anchor, SPL Token/Token-2022, System, lp-zap v4, and 37-DEX IDL error codes, detects missing ATAs, compute budget exhaustion, expired blockhashes, and slippage failures, and returns a prioritized machine-readable repair plan.',
  tags: ['solana', 'composer', 'forensics', 'diagnostics', 'lp-zap'],
  inputExample: {
    payer: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    error: { InstructionError: [2, { Custom: 6001 }] },
    logs: [
      'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 invoke [1]',
      'Program log: AnchorError occurred. Error Code: SlippageToleranceExceeded. Error Number: 6001. Error Message: Slippage tolerance exceeded.',
      'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 consumed 142000 of 200000 compute units',
      'Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x1771',
    ],
    slippageBps: 100,
  },
  outputExample: {
    ok: true,
    sourceMode: 'offline',
    rpcEnrichment: 'skipped',
    verdict: 'diagnosed',
    category: 'slippage_exceeded',
    categories: ['slippage_exceeded'],
    retryable: true,
    payer: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
    decodedError: {
      raw: { InstructionError: [2, { Custom: 6001 }] },
      type: 'Custom',
      instructionIndex: 2,
      code: 6001,
      hexCode: '0x1771',
      name: 'SlippageToleranceExceeded',
      message: 'Slippage tolerance exceeded',
      programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
      programName: 'Jupiter v6',
      accountName: null,
      source: 'venue-table',
    },
    computeUnits: {
      consumed: 142000,
      limit: 200000,
      utilizationPct: 71,
      exhausted: false,
    },
    accounts: {
      payerLamports: null,
      missingAtas: [],
    },
    callStack: [
      {
        programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
        programName: 'Jupiter v6',
        depth: 1,
        status: 'failed',
        consumedUnits: 142000,
        allocatedUnits: 200000,
        errorText: 'custom program error: 0x1771',
      },
    ],
    findings: [
      {
        category: 'slippage_exceeded',
        severity: 'high',
        summary: 'Slippage or output-bound check failed (SlippageToleranceExceeded)',
        detail: 'Slippage tolerance exceeded',
      },
    ],
    repairPlan: [
      {
        priority: 1,
        action: 'widen_slippage_and_requote',
        title: 'Re-quote fresh pool state with 200 bps slippage',
        reason: 'Stale quote or volatile pool moved past minimum output tolerance.',
        patch: { requote: true, suggestedSlippageBps: 200, reduceTradeSizeIfImpactHigh: true },
      },
    ],
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
  },
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      signature: {
        type: 'string',
        minLength: 64,
        maxLength: 90,
        description: 'Base58 Solana transaction signature to fetch and diagnose from mainnet RPC',
      },
      transaction: {
        type: 'string',
        maxLength: MAX_TX_BASE64_LEN,
        description: 'Base64 (or base58) serialized Solana Legacy or V0 transaction',
      },
      logs: {
        type: 'array',
        maxItems: MAX_LOGS,
        items: { type: 'string', maxLength: MAX_LOG_LINE_LEN },
        description: 'Solana program log messages from sendTransaction or simulateTransaction',
      },
      error: {
        oneOf: [{ type: 'string', maxLength: 4096 }, { type: 'object' }],
        description: 'Solana RPC TransactionError object or error message string',
      },
      err: {
        oneOf: [{ type: 'string', maxLength: 4096 }, { type: 'object' }],
        description: 'Alias for error (Solana RPC meta.err shape)',
      },
      payer: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional fee payer base58 public key for SOL and ATA preflight checks',
      },
      programId: {
        type: 'string',
        minLength: 32,
        maxLength: 44,
        description: 'Optional target Solana program id (self-compose of lp-zap disallowed)',
      },
      mints: {
        type: 'array',
        maxItems: MAX_MINTS,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional SPL/Token-2022 mint addresses to check for missing ATAs (max 8)',
      },
      instructions: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_STEPS,
        items: {
          type: 'object',
          required: ['programId'],
          properties: {
            programId: { type: 'string' },
            instruction: { type: 'string' },
            accounts: { type: 'object', additionalProperties: { type: 'string' } },
            args: { type: 'object' },
          },
        },
        description: 'Optional Composer instruction steps to inspect (max 8, no lp-zap self-compose)',
      },
      slippageBps: {
        type: 'integer',
        minimum: 0,
        maximum: 50000,
        description: 'Slippage tolerance in basis points used by the failed transaction',
      },
      computeUnitLimit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_CU_LIMIT,
        description: 'Compute unit limit configured on the failed transaction',
      },
      simulate: {
        type: 'boolean',
        default: true,
        description: 'Simulate serialized transaction via RPC when logs/error are not supplied',
      },
      checkAccounts: {
        type: 'boolean',
        default: true,
        description: 'Run on-chain SOL balance and missing ATA checks when RPC and payer are available',
      },
    },
  },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    required: [
      'ok',
      'sourceMode',
      'rpcEnrichment',
      'verdict',
      'category',
      'categories',
      'retryable',
      'decodedError',
      'computeUnits',
      'accounts',
      'callStack',
      'findings',
      'repairPlan',
      'composerProgramId',
    ],
    properties: {
      ok: { type: 'boolean' },
      sourceMode: { type: 'string', enum: ['signature', 'simulation', 'offline'] },
      rpcEnrichment: { type: 'string', enum: ['completed', 'skipped', 'unavailable'] },
      verdict: { type: 'string', enum: ['ok', 'diagnosed', 'partial'] },
      category: { type: 'string' },
      categories: { type: 'array', items: { type: 'string' } },
      retryable: { type: 'boolean' },
      signature: { type: 'string' },
      slot: { type: 'integer' },
      blockTime: { type: 'integer' },
      feeLamports: { type: 'integer' },
      payer: { type: ['string', 'null'] },
      decodedError: { type: ['object', 'null'] },
      computeUnits: {
        type: 'object',
        required: ['consumed', 'limit', 'utilizationPct', 'exhausted'],
        properties: {
          consumed: { type: ['integer', 'null'] },
          limit: { type: ['integer', 'null'] },
          utilizationPct: { type: ['number', 'null'] },
          exhausted: { type: 'boolean' },
        },
      },
      transactionInfo: { type: 'object' },
      accounts: {
        type: 'object',
        required: ['payerLamports', 'missingAtas'],
        properties: {
          payerLamports: { type: ['integer', 'null'] },
          missingAtas: { type: 'array', items: { type: 'object' } },
        },
      },
      callStack: { type: 'array', items: { type: 'object' } },
      findings: { type: 'array', items: { type: 'object' } },
      repairPlan: {
        type: 'array',
        items: {
          type: 'object',
          required: ['priority', 'action', 'title', 'reason', 'patch'],
          properties: {
            priority: { type: 'integer', enum: [1, 2, 3] },
            action: { type: 'string' },
            title: { type: 'string' },
            reason: { type: 'string' },
            patch: { type: 'object' },
          },
        },
      },
      composerProgramId: { type: 'string' },
    },
  },
  handler: handleComposerDiagnose,
}

export const endpoint: X402EndpointSpec = composerDiagnoseEndpoint
export default composerDiagnoseEndpoint
