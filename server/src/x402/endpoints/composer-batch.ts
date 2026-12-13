// Specialized x402 v2 endpoint: POST /api/x402/composer/batch ($0.0004 / 400 micro-USDC).
// Wraps 1..8 Solana instructions into a single atomic mainnet lp-zap v4 CPI call
// (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp in-kind fee on fee-enabled hops)
// with runtime u64 balance delta-patching, final min/max balance delta assertions,
// strict self-compose rejection (HTTP 400), and live mainnet simulateTransaction.

import crypto from 'node:crypto'
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import {
  ComposeError,
  FEE_BPS,
  FEE_RECIPIENT,
  LIMITS,
  LP_ZAP_DECLARED_PROGRAM_ID,
  composeInstructions,
  decodeCompose,
  type ComposeCheckInput,
  type ComposeStepInput,
  type PatchMode,
} from '../../solana/compose.ts'
import { createComposerServiceHandler } from '../../solana/composer-service.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { validPublicKey } from '../../solana/router.ts'
import { config, redact } from '../../config.ts'

export interface X402HandlerContext {
  requestId?: string
  endpointId?: string
  path?: string
  url?: URL
  headers?: Record<string, string | string[] | undefined>
  payment?: unknown
  services?: Record<string, unknown>
  rpcUrl?: string
  quoteRpcUrl?: string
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

export const COMPOSER_BATCH_PATH = '/api/x402/composer/batch'
export const COMPOSER_BATCH_PRICE_USDC_MICRO = 400
export const SELF_COMPOSE_ERROR = 'Self-composition of lp-zap program is disallowed'

const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const SOL_MINT = NATIVE_MINT.toBase58()
const DEFAULT_RPC_URL = 'https://rpc.holosol.xyz/'
const MAX_BEFORE_AFTER = 8
const MAX_V0_TX_BYTES = 1232
const MIN_CU_LIMIT = 50_000
const MAX_CU_LIMIT = 1_400_000
const DEFAULT_CU_LIMIT = 1_000_000
const MAX_PRIORITY_FEE_MICRO_LAMPORTS = 50_000_000
const MAX_NATIVE_LAMPORTS = 1_000_000_000_000n // 1,000 SOL safety bound
const MAX_MEMO_BYTES = 256
const U32_MAX = 0xffff_ffff
const U64_MAX = (1n << 64n) - 1n
const I64_MIN = -(1n << 63n)
const I64_MAX = (1n << 63n) - 1n
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const STRICT_HEX_RE = /^(?:[0-9a-fA-F]{2})*$/
const UINT_STR_RE = /^(?:0|[1-9][0-9]*)$/
const INT_STR_RE = /^-?(?:0|[1-9][0-9]*)$/

const EXAMPLE_PAYER = 'GThUX1Atko4tqhN2NaiTazWSeFWMuiUiswQrunPiLazg'
const EXAMPLE_WSOL_ATA = getAssociatedTokenAddressSync(
  NATIVE_MINT,
  new PublicKey(EXAMPLE_PAYER),
  true,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
).toBase58()

class ValidationError extends Error {
  readonly status = 400
  readonly code: string
  constructor(message: string, code = 'VALIDATION_ERROR') {
    super(message)
    this.code = code
  }
}

class RpcError extends Error {
  readonly status = 502
  readonly code = 'RPC_ERROR'
  constructor(message: string) {
    super(message)
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function anchorDisc(name: string): Buffer {
  return Buffer.from(crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8))
}

function flattenIdlAccounts(list: unknown[] = []): Record<string, any>[] {
  const out: Record<string, any>[] = []
  for (const item of list) {
    if (isPlainObject(item) && Array.isArray(item.accounts)) {
      out.push(...flattenIdlAccounts(item.accounts))
    } else if (isPlainObject(item) && typeof item.name === 'string') {
      out.push(item)
    }
  }
  return out
}

function sanitizeRpcMessage(raw: string): string {
  const stripped = redact(raw)
    .replace(/https?:\/\/\S+/gi, '[rpc]')
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.slice(0, 220) || 'Solana RPC request failed'
}

function assertNotSelfCompose(pubkey: string, forbidden: Set<string>): void {
  if (forbidden.has(pubkey)) {
    throw new ValidationError(SELF_COMPOSE_ERROR, 'SELF_COMPOSE_DISALLOWED')
  }
}

function requirePubkey(value: unknown, label: string, forbidden: Set<string>): PublicKey {
  if (typeof value !== 'string' || !validPublicKey(value)) {
    throw new ValidationError(`${label} must be a valid base58 Solana public key`, 'INVALID_PUBKEY')
  }
  assertNotSelfCompose(value, forbidden)
  return new PublicKey(value)
}

function parseUnsignedBigInt(value: unknown, label: string, max: bigint): bigint {
  let out: bigint
  if (typeof value === 'bigint') {
    out = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ValidationError(`${label} must be a non-negative integer`, 'INVALID_INTEGER')
    }
    out = BigInt(value)
  } else if (typeof value === 'string' && UINT_STR_RE.test(value)) {
    out = BigInt(value)
  } else {
    throw new ValidationError(`${label} must be a non-negative integer or base-10 string`, 'INVALID_INTEGER')
  }
  if (out < 0n || out > max) {
    throw new ValidationError(`${label} is out of allowed bounds`, 'OUT_OF_BOUNDS')
  }
  return out
}

function parseSignedInt64(value: unknown, label: string): bigint {
  let out: bigint
  if (typeof value === 'bigint') {
    out = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new ValidationError(`${label} must be a safe integer or base-10 integer string`, 'INVALID_INTEGER')
    }
    out = BigInt(value)
  } else if (typeof value === 'string' && INT_STR_RE.test(value)) {
    out = BigInt(value)
  } else {
    throw new ValidationError(`${label} must be a signed i64 integer or base-10 string`, 'INVALID_INTEGER')
  }
  if (out < I64_MIN || out > I64_MAX) {
    throw new ValidationError(`${label} must fit in signed i64`, 'OUT_OF_BOUNDS')
  }
  return out
}

function decodeStrictBase64(value: string, label: string): Buffer {
  if (value.length === 0) return Buffer.alloc(0)
  if (!STRICT_BASE64_RE.test(value)) {
    throw new ValidationError(`${label} must be valid canonical base64`, 'INVALID_ENCODING')
  }
  const buf = Buffer.from(value, 'base64')
  if (buf.toString('base64') !== value) {
    throw new ValidationError(`${label} must be valid canonical base64`, 'INVALID_ENCODING')
  }
  return buf
}

function decodeStrictHex(value: string, label: string): Buffer {
  if (!STRICT_HEX_RE.test(value)) {
    throw new ValidationError(`${label} must be an even-length hex string`, 'INVALID_ENCODING')
  }
  return Buffer.from(value, 'hex')
}

function buildNativeStep(
  payer: PublicKey,
  instruction: string,
  args: Record<string, unknown>,
  label: string,
  forbidden: Set<string>,
): TransactionInstruction {
  if (instruction === 'transfer') {
    const to = args.to === undefined ? payer : requirePubkey(args.to, `${label}.args.to`, forbidden)
    const lamports = args.lamports === undefined
      ? 1000n
      : parseUnsignedBigInt(args.lamports, `${label}.args.lamports`, MAX_NATIVE_LAMPORTS)
    return SystemProgram.transfer({ fromPubkey: payer, toPubkey: to, lamports })
  }

  if (instruction === 'createAtaIdempotent') {
    const mint = args.mint === undefined ? NATIVE_MINT : requirePubkey(args.mint, `${label}.args.mint`, forbidden)
    const owner = args.owner === undefined ? payer : requirePubkey(args.owner, `${label}.args.owner`, forbidden)
    const tokenProgram = args.tokenProgram === undefined
      ? TOKEN_PROGRAM_ID
      : requirePubkey(args.tokenProgram, `${label}.args.tokenProgram`, forbidden)
    if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      throw new ValidationError(`${label}.args.tokenProgram must be SPL Token or Token-2022`, 'INVALID_OPTION')
    }
    const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID)
    return createAssociatedTokenAccountIdempotentInstruction(
      payer,
      ata,
      owner,
      mint,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    )
  }

  if (instruction === 'syncNative') {
    const owner = args.owner === undefined ? payer : requirePubkey(args.owner, `${label}.args.owner`, forbidden)
    const ata = args.account !== undefined
      ? requirePubkey(args.account, `${label}.args.account`, forbidden)
      : getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    return createSyncNativeInstruction(ata, TOKEN_PROGRAM_ID)
  }

  if (instruction === 'closeAccount') {
    const destination = args.destination === undefined
      ? payer
      : requirePubkey(args.destination, `${label}.args.destination`, forbidden)
    const ata = args.account !== undefined
      ? requirePubkey(args.account, `${label}.args.account`, forbidden)
      : getAssociatedTokenAddressSync(NATIVE_MINT, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    return createCloseAccountInstruction(ata, destination, payer, [], TOKEN_PROGRAM_ID)
  }

  if (instruction === 'memo') {
    if (args.message !== undefined && typeof args.message !== 'string') {
      throw new ValidationError(`${label}.args.message must be a string`, 'INVALID_INSTRUCTION')
    }
    const note = args.message ?? 'ftl-x402-composer-batch'
    const buf = Buffer.from(note, 'utf8')
    if (buf.length > MAX_MEMO_BYTES) {
      throw new ValidationError(`${label}.args.message exceeds ${MAX_MEMO_BYTES} bytes`, 'LIMIT_EXCEEDED')
    }
    return new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
      data: buf,
    })
  }

  throw new ValidationError(`Unsupported native instruction: ${instruction}`, 'INVALID_INSTRUCTION')
}

async function resolveStepInstruction(
  payer: PublicKey,
  rawStep: unknown,
  label: string,
  forbidden: Set<string>,
  fetchIdl: (programId: string) => Promise<any | null>,
): Promise<{ instruction: TransactionInstruction; instructionName: string | null }> {
  if (!isPlainObject(rawStep)) {
    throw new ValidationError(`${label} must be an object`, 'INVALID_INSTRUCTION')
  }

  const rawProgramId = rawStep.programId
  if (typeof rawProgramId !== 'string' || !rawProgramId.length) {
    throw new ValidationError(`${label}.programId is required`, 'INVALID_INSTRUCTION')
  }

  if (rawProgramId === 'native') {
    if (typeof rawStep.instruction !== 'string' || !rawStep.instruction.trim()) {
      throw new ValidationError(`${label}.instruction is required for native steps`, 'INVALID_INSTRUCTION')
    }
    if (rawStep.args !== undefined && !isPlainObject(rawStep.args)) {
      throw new ValidationError(`${label}.args must be an object`, 'INVALID_INSTRUCTION')
    }
    const ixName = rawStep.instruction.trim()
    const ix = buildNativeStep(payer, ixName, (rawStep.args ?? {}) as Record<string, unknown>, label, forbidden)
    return { instruction: ix, instructionName: ixName }
  }

  const programId = requirePubkey(rawProgramId, `${label}.programId`, forbidden)
  const payerStr = payer.toBase58()

  const hasDataBase64 = rawStep.dataBase64 !== undefined
  const hasData = rawStep.data !== undefined
  const hasDataHex = rawStep.dataHex !== undefined
  const rawEncodings = Number(hasDataBase64) + Number(hasData) + Number(hasDataHex)
  if (rawEncodings > 1) {
    throw new ValidationError(`${label} must specify at most one of data, dataBase64, or dataHex`, 'INVALID_INSTRUCTION')
  }

  const instructionName = typeof rawStep.instruction === 'string' && rawStep.instruction.trim()
    ? rawStep.instruction.trim()
    : null
  if (rawStep.instruction !== undefined && !instructionName) {
    throw new ValidationError(`${label}.instruction must be a non-empty string`, 'INVALID_INSTRUCTION')
  }
  if (rawEncodings === 0 && !instructionName) {
    throw new ValidationError(`${label} requires instruction name or raw data (dataBase64/dataHex/data)`, 'INVALID_INSTRUCTION')
  }

  if (rawStep.accounts !== undefined) {
    if (!isPlainObject(rawStep.accounts)) {
      throw new ValidationError(`${label}.accounts must be an object`, 'INVALID_INSTRUCTION')
    }
    for (const [accName, rawAddr] of Object.entries(rawStep.accounts)) {
      requirePubkey(rawAddr, `${label}.accounts.${accName}`, forbidden)
    }
  }
  if (rawStep.extraAccounts !== undefined) {
    if (!Array.isArray(rawStep.extraAccounts)) {
      throw new ValidationError(`${label}.extraAccounts must be an array`, 'INVALID_INSTRUCTION')
    }
    for (let j = 0; j < rawStep.extraAccounts.length; j++) {
      const extra = rawStep.extraAccounts[j]
      if (!isPlainObject(extra)) {
        throw new ValidationError(`${label}.extraAccounts[${j}] must be an object`, 'INVALID_INSTRUCTION')
      }
      requirePubkey(extra.pubkey, `${label}.extraAccounts[${j}].pubkey`, forbidden)
    }
  }

  const shouldLookupIdl = rawStep.keys === undefined && instructionName !== null
  const idl = shouldLookupIdl ? await fetchIdl(programId.toBase58()) : null
  const idlIx = idl && instructionName
    ? (idl.instructions ?? []).find((x: any) => x?.name === instructionName)
    : null

  const keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] = []

  if (rawStep.keys !== undefined) {
    if (!Array.isArray(rawStep.keys)) {
      throw new ValidationError(`${label}.keys must be an array`, 'INVALID_INSTRUCTION')
    }
    if (rawStep.keys.length > LIMITS.stepAccounts) {
      throw new ValidationError(`${label}.keys exceeds maximum of ${LIMITS.stepAccounts} accounts`, 'LIMIT_EXCEEDED')
    }
    for (let j = 0; j < rawStep.keys.length; j++) {
      const k = rawStep.keys[j]
      if (!isPlainObject(k)) {
        throw new ValidationError(`${label}.keys[${j}] must be an object`, 'INVALID_INSTRUCTION')
      }
      const pubkey = requirePubkey(k.pubkey, `${label}.keys[${j}].pubkey`, forbidden)
      const isSigner = Boolean(k.isSigner ?? k.signer ?? false)
      const isWritable = Boolean(k.isWritable ?? k.writable ?? false)
      if (isSigner && pubkey.toBase58() !== payerStr) {
        throw new ValidationError(
          `${label}.keys[${j}] requires a signer other than payer`,
          'UNSUPPORTED_SIGNER',
        )
      }
      keys.push({ pubkey, isSigner, isWritable })
    }
  } else if (rawStep.accounts !== undefined) {
    if (!isPlainObject(rawStep.accounts)) {
      throw new ValidationError(`${label}.accounts must be an object`, 'INVALID_INSTRUCTION')
    }
    const accountsMap = rawStep.accounts as Record<string, unknown>
    if (idlIx) {
      for (const acc of flattenIdlAccounts(idlIx.accounts)) {
        const provided = accountsMap[acc.name]
        const rawAddr = provided ?? acc.address ?? (acc.signer ? payerStr : undefined)
        if (rawAddr === undefined) {
          throw new ValidationError(`${label} is missing required IDL account ${acc.name}`, 'INVALID_INSTRUCTION')
        }
        const pubkey = requirePubkey(rawAddr, `${label}.accounts.${acc.name}`, forbidden)
        const isSigner = Boolean(acc.signer)
        if (isSigner && pubkey.toBase58() !== payerStr) {
          throw new ValidationError(`${label}.accounts.${acc.name} requires a signer other than payer`, 'UNSUPPORTED_SIGNER')
        }
        keys.push({ pubkey, isSigner, isWritable: Boolean(acc.writable ?? acc.isMut) })
      }
    } else {
      for (const [accName, rawAddr] of Object.entries(accountsMap)) {
        const pubkey = requirePubkey(rawAddr, `${label}.accounts.${accName}`, forbidden)
        keys.push({ pubkey, isSigner: pubkey.toBase58() === payerStr, isWritable: true })
      }
    }
  } else if (idlIx) {
    for (const acc of flattenIdlAccounts(idlIx.accounts)) {
      const rawAddr = acc.address ?? (acc.signer ? payerStr : undefined)
      if (rawAddr === undefined) {
        throw new ValidationError(`${label} is missing required IDL account ${acc.name}`, 'INVALID_INSTRUCTION')
      }
      const pubkey = requirePubkey(rawAddr, `${label}.accounts.${acc.name}`, forbidden)
      const isSigner = Boolean(acc.signer)
      if (isSigner && pubkey.toBase58() !== payerStr) {
        throw new ValidationError(`${label}.accounts.${acc.name} requires a signer other than payer`, 'UNSUPPORTED_SIGNER')
      }
      keys.push({ pubkey, isSigner, isWritable: Boolean(acc.writable ?? acc.isMut) })
    }
  }

  if (rawStep.extraAccounts !== undefined) {
    if (!Array.isArray(rawStep.extraAccounts)) {
      throw new ValidationError(`${label}.extraAccounts must be an array`, 'INVALID_INSTRUCTION')
    }
    for (let j = 0; j < rawStep.extraAccounts.length; j++) {
      const extra = rawStep.extraAccounts[j]
      if (!isPlainObject(extra)) {
        throw new ValidationError(`${label}.extraAccounts[${j}] must be an object`, 'INVALID_INSTRUCTION')
      }
      const pubkey = requirePubkey(extra.pubkey, `${label}.extraAccounts[${j}].pubkey`, forbidden)
      const isSigner = Boolean(extra.isSigner ?? extra.signer ?? false)
      const isWritable = Boolean(extra.isWritable ?? extra.writable ?? false)
      if (isSigner && pubkey.toBase58() !== payerStr) {
        throw new ValidationError(`${label}.extraAccounts[${j}] requires a signer other than payer`, 'UNSUPPORTED_SIGNER')
      }
      keys.push({ pubkey, isSigner, isWritable })
    }
  }

  if (keys.length > LIMITS.stepAccounts) {
    throw new ValidationError(`${label} exceeds maximum of ${LIMITS.stepAccounts} accounts`, 'LIMIT_EXCEEDED')
  }

  let data: Buffer
  if (hasDataBase64) {
    if (typeof rawStep.dataBase64 !== 'string') {
      throw new ValidationError(`${label}.dataBase64 must be a base64 string`, 'INVALID_ENCODING')
    }
    data = decodeStrictBase64(rawStep.dataBase64, `${label}.dataBase64`)
  } else if (hasData) {
    if (typeof rawStep.data !== 'string') {
      throw new ValidationError(`${label}.data must be a base64 string`, 'INVALID_ENCODING')
    }
    data = decodeStrictBase64(rawStep.data, `${label}.data`)
  } else if (hasDataHex) {
    if (typeof rawStep.dataHex !== 'string') {
      throw new ValidationError(`${label}.dataHex must be a hex string`, 'INVALID_ENCODING')
    }
    data = decodeStrictHex(rawStep.dataHex, `${label}.dataHex`)
  } else {
    const disc = Array.isArray(idlIx?.discriminator)
      ? Buffer.from(idlIx.discriminator)
      : anchorDisc(instructionName!)
    let argsBytes = Buffer.alloc(0)
    if (rawStep.argsHex !== undefined) {
      if (typeof rawStep.argsHex !== 'string') {
        throw new ValidationError(`${label}.argsHex must be a hex string`, 'INVALID_ENCODING')
      }
      argsBytes = decodeStrictHex(rawStep.argsHex, `${label}.argsHex`)
    }
    data = Buffer.concat([disc, argsBytes])
  }

  if (data.length > LIMITS.stepData) {
    throw new ValidationError(`${label} data exceeds maximum of ${LIMITS.stepData} bytes`, 'LIMIT_EXCEEDED')
  }

  return {
    instruction: new TransactionInstruction({ programId, keys, data }),
    instructionName,
  }
}

function parseStepPatches(
  rawPatches: unknown,
  stepIndex: number,
  stepDataLength: number,
  forbidden: Set<string>,
): NonNullable<ComposeStepInput['patches']> {
  if (rawPatches === undefined || rawPatches === null) return []
  if (!Array.isArray(rawPatches)) {
    throw new ValidationError(`instructions[${stepIndex}].patches must be an array`, 'INVALID_PATCH')
  }
  if (rawPatches.length > LIMITS.patches) {
    throw new ValidationError(
      `instructions[${stepIndex}].patches exceeds maximum of ${LIMITS.patches} patches`,
      'LIMIT_EXCEEDED',
    )
  }

  return rawPatches.map((raw, j) => {
    const label = `instructions[${stepIndex}].patches[${j}]`
    if (!isPlainObject(raw)) {
      throw new ValidationError(`${label} must be an object`, 'INVALID_PATCH')
    }
    const dataOffset = raw.dataOffset
    if (typeof dataOffset !== 'number' || !Number.isInteger(dataOffset) || dataOffset < 0 || dataOffset + 8 > stepDataLength) {
      throw new ValidationError(`${label}.dataOffset must leave 8 bytes inside step data`, 'INVALID_PATCH')
    }
    const watchRaw = raw.watch !== undefined ? raw.watch : raw.account
    const watch = requirePubkey(watchRaw, `${label}.watch`, forbidden)

    const fromStepRaw = raw.fromStep !== undefined ? raw.fromStep : raw.step
    if (typeof fromStepRaw !== 'number' || !Number.isInteger(fromStepRaw) || fromStepRaw < 0 || fromStepRaw >= stepIndex) {
      const detail = stepIndex === 0
        ? `${label} cannot patch step 0 because no earlier step exists`
        : `${label}.fromStep must reference an earlier step (0..${stepIndex - 1})`
      throw new ValidationError(detail, 'INVALID_PATCH')
    }

    const modeRaw = raw.mode === undefined ? 0 : raw.mode
    if (modeRaw !== 0 && modeRaw !== 1 && modeRaw !== 2 && modeRaw !== 3) {
      throw new ValidationError(`${label}.mode must be 0, 1, 2, or 3`, 'INVALID_PATCH')
    }
    const mode = modeRaw as PatchMode

    const numRaw = raw.num === undefined ? 0 : raw.num
    if (typeof numRaw !== 'number' || !Number.isInteger(numRaw) || numRaw < 0 || numRaw > U32_MAX) {
      throw new ValidationError(`${label}.num must be a u32 integer`, 'INVALID_PATCH')
    }

    const denRaw = raw.den === undefined ? 0 : raw.den
    if (typeof denRaw !== 'number' || !Number.isInteger(denRaw) || denRaw < 0 || denRaw > U32_MAX) {
      throw new ValidationError(`${label}.den must be a u32 integer`, 'INVALID_PATCH')
    }
    if ((mode === 1 || mode === 2) && denRaw === 0) {
      throw new ValidationError(`${label}.den must be non-zero for scaled patch modes 1 and 2`, 'INVALID_PATCH')
    }

    const sub = raw.sub === undefined ? 0n : parseUnsignedBigInt(raw.sub, `${label}.sub`, U64_MAX)
    return { dataOffset, watch, fromStep: fromStepRaw, mode, num: numRaw, den: denRaw, sub }
  })
}

function parseStepFee(
  rawFee: unknown,
  stepIndex: number,
  forbidden: Set<string>,
): ComposeStepInput['fee'] {
  if (rawFee === undefined || rawFee === null) return null
  const label = `instructions[${stepIndex}].fee`
  if (!isPlainObject(rawFee)) {
    throw new ValidationError(`${label} must be an object or null`, 'INVALID_FEE')
  }
  const watch = requirePubkey(rawFee.watch, `${label}.watch`, forbidden)
  const mint = requirePubkey(rawFee.mint, `${label}.mint`, forbidden)
  let tokenProgram: PublicKey | undefined
  if (rawFee.tokenProgram !== undefined) {
    tokenProgram = requirePubkey(rawFee.tokenProgram, `${label}.tokenProgram`, forbidden)
    if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      throw new ValidationError(`${label}.tokenProgram must be SPL Token or Token-2022`, 'INVALID_FEE')
    }
  }
  return { watch, mint, tokenProgram }
}

function parseChecks(rawChecks: unknown, forbidden: Set<string>): ComposeCheckInput[] {
  if (rawChecks === undefined || rawChecks === null) return []
  if (!Array.isArray(rawChecks)) {
    throw new ValidationError('checks must be an array', 'INVALID_CHECK')
  }
  if (rawChecks.length > LIMITS.checks) {
    throw new ValidationError(`checks exceeds maximum of ${LIMITS.checks}`, 'LIMIT_EXCEEDED')
  }
  return rawChecks.map((raw, i) => {
    const label = `checks[${i}]`
    if (!isPlainObject(raw)) {
      throw new ValidationError(`${label} must be an object`, 'INVALID_CHECK')
    }
    const watch = requirePubkey(raw.watch, `${label}.watch`, forbidden)
    if (raw.kind !== 'min' && raw.kind !== 'max') {
      throw new ValidationError(`${label}.kind must be "min" or "max"`, 'INVALID_CHECK')
    }
    const bound = parseSignedInt64(raw.bound, `${label}.bound`)
    return { watch, kind: raw.kind, bound }
  })
}

function parseOptions(rawOptions: unknown): {
  simulate: boolean
  computeUnitLimit: number
  priorityFeeMicroLamports: number
} {
  if (rawOptions === undefined || rawOptions === null) {
    return { simulate: true, computeUnitLimit: DEFAULT_CU_LIMIT, priorityFeeMicroLamports: 0 }
  }
  if (!isPlainObject(rawOptions)) {
    throw new ValidationError('options must be an object', 'INVALID_OPTION')
  }
  if (rawOptions.simulate !== undefined && typeof rawOptions.simulate !== 'boolean') {
    throw new ValidationError('options.simulate must be a boolean', 'INVALID_OPTION')
  }
  const simulate = rawOptions.simulate ?? true

  let computeUnitLimit = DEFAULT_CU_LIMIT
  if (rawOptions.computeUnitLimit !== undefined) {
    const cu = rawOptions.computeUnitLimit
    if (typeof cu !== 'number' || !Number.isInteger(cu) || cu < MIN_CU_LIMIT || cu > MAX_CU_LIMIT) {
      throw new ValidationError(
        `options.computeUnitLimit must be an integer between ${MIN_CU_LIMIT} and ${MAX_CU_LIMIT}`,
        'INVALID_OPTION',
      )
    }
    computeUnitLimit = cu
  }

  let priorityFeeMicroLamports = 0
  if (rawOptions.priorityFeeMicroLamports !== undefined) {
    const pf = rawOptions.priorityFeeMicroLamports
    if (typeof pf !== 'number' || !Number.isInteger(pf) || pf < 0 || pf > MAX_PRIORITY_FEE_MICRO_LAMPORTS) {
      throw new ValidationError(
        `options.priorityFeeMicroLamports must be an integer between 0 and ${MAX_PRIORITY_FEE_MICRO_LAMPORTS}`,
        'INVALID_OPTION',
      )
    }
    priorityFeeMicroLamports = pf
  }

  return { simulate, computeUnitLimit, priorityFeeMicroLamports }
}

async function rpcCall(rpcUrl: string, fetcher: typeof fetch, method: string, params: unknown[]): Promise<any> {
  let response: Response
  try {
    response = await fetcher(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new RpcError(err instanceof Error ? err.message : 'Solana RPC network failure')
  }
  if (!response.ok) {
    throw new RpcError(`Solana RPC HTTP ${response.status}`)
  }
  let payload: any
  try {
    payload = await response.json()
  } catch {
    throw new RpcError('Solana RPC returned invalid JSON')
  }
  if (payload?.error) {
    const msg = typeof payload.error?.message === 'string' ? payload.error.message : 'Solana RPC error'
    throw new RpcError(msg)
  }
  return payload?.result
}

function encodeUnsignedV0(
  payer: PublicKey,
  blockhash: string,
  instructions: TransactionInstruction[],
  computeUnitLimit: number,
  priorityFeeMicroLamports: number,
): { base64: string; bytes: number } {
  const budgetIxs: TransactionInstruction[] = []
  const hasBudget = instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId))
  if (!hasBudget) {
    budgetIxs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }))
    if (priorityFeeMicroLamports > 0) {
      budgetIxs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports }))
    }
  }
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: [...budgetIxs, ...instructions],
  }).compileToV0Message()
  const tx = new VersionedTransaction(message)
  const raw = Buffer.from(tx.serialize())
  if (raw.length > MAX_V0_TX_BYTES) {
    throw new ValidationError(
      `Composed v0 transaction (${raw.length} bytes) exceeds ${MAX_V0_TX_BYTES}-byte Solana packet limit`,
      'TX_TOO_LARGE',
    )
  }
  return { base64: raw.toString('base64'), bytes: raw.length }
}

async function handleComposerBatch(
  body: Record<string, unknown>,
  ctx: X402HandlerContext = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    if (!isPlainObject(body)) {
      throw new ValidationError('Request body must be a JSON object', 'INVALID_BODY')
    }

    if (body.compose === false) {
      throw new ValidationError(
        'composer/batch always wraps instructions via lp-zap v4; compose cannot be false',
        'INVALID_OPTION',
      )
    }

    const services = isPlainObject(ctx.services) ? ctx.services : {}
    const ctxComposerProgramId = typeof ctx.composerProgramId === 'string'
      ? ctx.composerProgramId
      : typeof services.composerProgramId === 'string'
        ? services.composerProgramId
        : undefined
    const composerProgramId = ctxComposerProgramId && validPublicKey(ctxComposerProgramId)
      ? ctxComposerProgramId
      : (config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID)
    const composerPubkey = new PublicKey(composerProgramId)
    const forbidden = new Set<string>([LP_ZAP_DECLARED_PROGRAM_ID, composerProgramId])

    const payer = requirePubkey(body.payer, 'payer', forbidden)
    const payerStr = payer.toBase58()

    const rawInstructions = body.instructions !== undefined ? body.instructions : body.steps
    if (!Array.isArray(rawInstructions) || rawInstructions.length === 0) {
      throw new ValidationError('instructions array with 1..8 steps is required', 'INVALID_INSTRUCTION')
    }
    if (rawInstructions.length > LIMITS.steps) {
      throw new ValidationError(`Maximum ${LIMITS.steps} instructions per composed batch`, 'LIMIT_EXCEEDED')
    }

    if (body.before !== undefined && !Array.isArray(body.before)) {
      throw new ValidationError('before must be an array of instructions', 'INVALID_INSTRUCTION')
    }
    if (Array.isArray(body.before) && body.before.length > MAX_BEFORE_AFTER) {
      throw new ValidationError(`before exceeds maximum of ${MAX_BEFORE_AFTER} instructions`, 'LIMIT_EXCEEDED')
    }

    if (body.after !== undefined && !Array.isArray(body.after)) {
      throw new ValidationError('after must be an array of instructions', 'INVALID_INSTRUCTION')
    }
    if (Array.isArray(body.after) && body.after.length > MAX_BEFORE_AFTER) {
      throw new ValidationError(`after exceeds maximum of ${MAX_BEFORE_AFTER} instructions`, 'LIMIT_EXCEEDED')
    }

    const options = parseOptions(body.options)
    const checks = parseChecks(body.checks, forbidden)

    const rpcUrl = (typeof ctx.quoteRpcUrl === 'string' && ctx.quoteRpcUrl)
      || (typeof ctx.rpcUrl === 'string' && ctx.rpcUrl)
      || (typeof services.quoteRpcUrl === 'string' && services.quoteRpcUrl)
      || (typeof services.rpcUrl === 'string' && services.rpcUrl)
      || config.solanaQuoteRpc
      || config.solanaRpc
      || DEFAULT_RPC_URL
    const fetcher: typeof fetch = typeof ctx.fetch === 'function'
      ? ctx.fetch
      : typeof services.fetch === 'function'
        ? (services.fetch as typeof fetch)
        : solanaRpcFetch

    let idlLoader: ((programId: string) => Promise<any | null>) | null = null
    const fetchIdl = async (programId: string): Promise<any | null> => {
      if (!idlLoader) {
        const svc = createComposerServiceHandler({ rpcUrl, fetch: fetcher, composerProgramId })
        idlLoader = svc.fetchIdl
      }
      return idlLoader(programId)
    }

    const beforeIxs: TransactionInstruction[] = []
    for (let i = 0; i < (body.before?.length ?? 0); i++) {
      const resolved = await resolveStepInstruction(payer, (body.before as unknown[])[i], `before[${i}]`, forbidden, fetchIdl)
      beforeIxs.push(resolved.instruction)
    }

    const composeSteps: ComposeStepInput[] = []
    const stepSummaries: Record<string, unknown>[] = []
    for (let i = 0; i < rawInstructions.length; i++) {
      const rawStep = rawInstructions[i]
      const { instruction, instructionName } = await resolveStepInstruction(
        payer,
        rawStep,
        `instructions[${i}]`,
        forbidden,
        fetchIdl,
      )
      const stepObj = rawStep as Record<string, unknown>
      const patches = parseStepPatches(stepObj.patches, i, instruction.data.length, forbidden)
      const fee = parseStepFee(stepObj.fee, i, forbidden)

      composeSteps.push({ instruction, patches, fee })
      stepSummaries.push({
        index: i,
        programId: instruction.programId.toBase58(),
        instruction: instructionName,
        dataBytes: instruction.data.length,
        patchCount: patches.length,
        feeEnabled: fee !== null,
        resolvedAccounts: instruction.keys.map((k, idx) => ({
          name: `acct_${idx}`,
          pubkey: k.pubkey.toBase58(),
          signer: k.isSigner,
          writable: k.isWritable,
        })),
      })
    }

    const afterIxs: TransactionInstruction[] = []
    for (let i = 0; i < (body.after?.length ?? 0); i++) {
      const resolved = await resolveStepInstruction(payer, (body.after as unknown[])[i], `after[${i}]`, forbidden, fetchIdl)
      afterIxs.push(resolved.instruction)
    }

    const composeIx = composeInstructions({
      programId: composerPubkey,
      payer,
      steps: composeSteps,
      checks,
    })

    const decoded = decodeCompose(composeIx.data)
    const watchedAccounts = decoded.watch.map(outerIdx => composeIx.keys[outerIdx].pubkey.toBase58())
    const patchCount = decoded.steps.reduce((sum, s) => sum + s.patches.length, 0)
    const feeHopCount = decoded.steps.filter(s => s.fee !== null).length

    const blockhashRes = await rpcCall(rpcUrl, fetcher, 'getLatestBlockhash', [{ commitment: 'confirmed' }])
    const bhValue = blockhashRes?.value ?? blockhashRes
    if (!bhValue?.blockhash) {
      throw new RpcError('Could not fetch recent blockhash')
    }
    const blockhash = String(bhValue.blockhash)
    const lastValidBlockHeight = Number(bhValue.lastValidBlockHeight ?? 0)
    const builtAt = Date.now()
    const expiresAtMs = builtAt + 60_000

    const built = encodeUnsignedV0(
      payer,
      blockhash,
      [...beforeIxs, composeIx, ...afterIxs],
      options.computeUnitLimit,
      options.priorityFeeMicroLamports,
    )

    let simulation: Record<string, unknown> | undefined
    if (options.simulate) {
      const simRes = await rpcCall(rpcUrl, fetcher, 'simulateTransaction', [
        built.base64,
        {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: 'confirmed',
        },
      ])
      const simVal = simRes?.value ?? {}
      simulation = {
        ok: simVal.err === null,
        err: simVal.err ?? null,
        logs: Array.isArray(simVal.logs) ? simVal.logs.map(String) : [],
        unitsConsumed: typeof simVal.unitsConsumed === 'number' ? simVal.unitsConsumed : null,
        fee: 5000,
      }
    }

    return {
      status: 200,
      body: {
        transaction: built.base64,
        blockhash,
        lastValidBlockHeight,
        builtAt,
        builtAtMs: builtAt,
        expiresAtMs,
        bytes: built.bytes,
        signers: [payerStr],
        composed: true,
        composerProgramId,
        composerFeeBps: Number(FEE_BPS),
        composerFeeRecipient: FEE_RECIPIENT.toBase58(),
        composeSummary: {
          stepCount: decoded.steps.length,
          watchedAccounts,
          patchCount,
          feeHopCount,
          checkCount: decoded.checks.length,
          beforeCount: beforeIxs.length,
          afterCount: afterIxs.length,
          composeDataBytes: composeIx.data.length,
          outerAccountCount: composeIx.keys.length,
        },
        steps: stepSummaries,
        ...(simulation ? { simulation } : {}),
      },
    }
  } catch (err) {
    if (err instanceof ValidationError) {
      return { status: err.status, body: { error: err.message, code: err.code } }
    }
    if (err instanceof ComposeError) {
      return { status: 400, body: { error: err.message, code: 'COMPOSE_ERROR' } }
    }
    if (err instanceof RpcError) {
      return { status: err.status, body: { error: sanitizeRpcMessage(err.message), code: err.code } }
    }
    return { status: 500, body: { error: 'Internal composer batch error', code: 'INTERNAL_ERROR' } }
  }
}

const stepSchema: Record<string, unknown> = {
  type: 'object',
  required: ['programId'],
  properties: {
    programId: {
      type: 'string',
      description: 'Base58 Solana program ID (never lp-zap ETZVHjJs...) or "native" for built-in System/SPL/Memo helpers.',
    },
    instruction: {
      type: 'string',
      description: 'Native helper name (transfer, createAtaIdempotent, syncNative, closeAccount, memo) or Anchor IDL instruction name.',
    },
    args: {
      type: 'object',
      description: 'Arguments for native instruction helpers.',
    },
    keys: {
      type: 'array',
      maxItems: LIMITS.stepAccounts,
      items: {
        type: 'object',
        required: ['pubkey'],
        properties: {
          pubkey: { type: 'string' },
          isSigner: { type: 'boolean' },
          isWritable: { type: 'boolean' },
        },
      },
    },
    accounts: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Named account map for IDL or generic program instructions.',
    },
    extraAccounts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['pubkey'],
        properties: {
          pubkey: { type: 'string' },
          isSigner: { type: 'boolean' },
          isWritable: { type: 'boolean' },
        },
      },
    },
    dataBase64: { type: 'string', description: 'Raw base64-encoded instruction data (<= 1024 bytes).' },
    dataHex: { type: 'string', description: 'Raw even-length hex instruction data (<= 1024 bytes).' },
    argsHex: { type: 'string', description: 'Even-length hex Anchor args appended to 8-byte discriminator.' },
    patches: {
      type: 'array',
      maxItems: LIMITS.patches,
      description: 'Runtime u64 LE delta patches overwriting 8 bytes at dataOffset from an earlier step balance delta.',
      items: {
        type: 'object',
        required: ['dataOffset', 'watch', 'fromStep'],
        properties: {
          dataOffset: { type: 'integer', minimum: 0 },
          watch: { type: 'string', description: 'Base58 token or system account watched for balance delta.' },
          fromStep: { type: 'integer', minimum: 0, maximum: LIMITS.steps - 2 },
          mode: { type: 'integer', enum: [0, 1, 2, 3], description: '0=delta, 1=delta*num/den, 2=sat(delta*num/den-sub), 3=min(delta,num).' },
          num: { type: 'integer', minimum: 0, maximum: U32_MAX },
          den: { type: 'integer', minimum: 0, maximum: U32_MAX },
          sub: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] },
        },
      },
    },
    fee: {
      type: ['object', 'null'],
      description: 'Optional 1 bp in-kind fee config collected from positive token balance delta produced by this step.',
      required: ['watch', 'mint'],
      properties: {
        watch: { type: 'string' },
        mint: { type: 'string' },
        tokenProgram: { type: 'string' },
      },
    },
  },
}

export const composerBatchEndpoint: X402EndpointSpec = {
  id: 'composer-batch',
  path: COMPOSER_BATCH_PATH,
  method: 'POST',
  priceUsdcMicro: COMPOSER_BATCH_PRICE_USDC_MICRO,
  summary: 'Compose up to 8 Solana CPI steps with live delta patching',
  description:
    'Wraps 1 to 8 Solana instructions into a single atomic mainnet lp-zap v4 CPI instruction (ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ, 1 bp on fee-enabled hops) with dynamic u64 balance delta-patching, final min/max delta checks, strict self-compose rejection, and live mainnet simulation returning an unsigned v0 transaction.',
  tags: ['solana', 'composer', 'cpi', 'lp-zap', 'atomic', 'delta-patch'],
  inputExample: {
    payer: EXAMPLE_PAYER,
    before: [
      {
        programId: 'native',
        instruction: 'createAtaIdempotent',
        args: { mint: SOL_MINT },
      },
    ],
    instructions: [
      {
        programId: 'native',
        instruction: 'transfer',
        args: { to: EXAMPLE_WSOL_ATA, lamports: '1000000' },
      },
      {
        programId: 'native',
        instruction: 'transfer',
        args: { to: EXAMPLE_PAYER, lamports: '1000000' },
        patches: [
          {
            dataOffset: 4,
            watch: EXAMPLE_WSOL_ATA,
            fromStep: 0,
            mode: 0,
          },
        ],
      },
    ],
    checks: [
      {
        watch: EXAMPLE_WSOL_ATA,
        kind: 'min',
        bound: '1000000',
      },
    ],
    options: {
      simulate: true,
      computeUnitLimit: 600000,
    },
  },
  outputExample: {
    transaction: '<base64-unsigned-v0-transaction>',
    blockhash: '11111111111111111111111111111111',
    lastValidBlockHeight: 310000000,
    builtAt: 1765600000000,
    builtAtMs: 1765600000000,
    expiresAtMs: 1765600060000,
    bytes: 342,
    signers: [EXAMPLE_PAYER],
    composed: true,
    composerProgramId: LP_ZAP_DECLARED_PROGRAM_ID,
    composerFeeBps: 1,
    composerFeeRecipient: FEE_RECIPIENT.toBase58(),
    composeSummary: {
      stepCount: 2,
      watchedAccounts: [EXAMPLE_WSOL_ATA],
      patchCount: 1,
      feeHopCount: 0,
      checkCount: 1,
      beforeCount: 1,
      afterCount: 0,
      composeDataBytes: 69,
      outerAccountCount: 3,
    },
    steps: [
      {
        index: 0,
        programId: '11111111111111111111111111111111',
        instruction: 'transfer',
        dataBytes: 12,
        patchCount: 0,
        feeEnabled: false,
        resolvedAccounts: [
          { name: 'acct_0', pubkey: EXAMPLE_PAYER, signer: true, writable: true },
          { name: 'acct_1', pubkey: EXAMPLE_WSOL_ATA, signer: false, writable: true },
        ],
      },
    ],
    simulation: {
      ok: true,
      err: null,
      logs: [`Program ${LP_ZAP_DECLARED_PROGRAM_ID} invoke [1]`, `Program ${LP_ZAP_DECLARED_PROGRAM_ID} success`],
      unitsConsumed: 18400,
      fee: 5000,
    },
  },
  inputSchema: {
    type: 'object',
    required: ['payer', 'instructions'],
    properties: {
      payer: { type: 'string', description: 'Base58 Solana wallet public key that pays fees and signs.' },
      before: {
        type: 'array',
        maxItems: MAX_BEFORE_AFTER,
        items: stepSchema,
        description: 'Optional setup instructions (e.g., idempotent ATA creation) run before compose.',
      },
      instructions: {
        type: 'array',
        minItems: 1,
        maxItems: LIMITS.steps,
        items: stepSchema,
        description: '1 to 8 instructions composed atomically inside lp-zap v4.',
      },
      after: {
        type: 'array',
        maxItems: MAX_BEFORE_AFTER,
        items: stepSchema,
        description: 'Optional cleanup instructions (e.g., close wSOL account) run after compose.',
      },
      checks: {
        type: 'array',
        maxItems: LIMITS.checks,
        description: 'Final-vs-initial balance delta checks enforced on-chain after the last step.',
        items: {
          type: 'object',
          required: ['watch', 'kind', 'bound'],
          properties: {
            watch: { type: 'string' },
            kind: { type: 'string', enum: ['min', 'max'] },
            bound: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
          },
        },
      },
      options: {
        type: 'object',
        properties: {
          simulate: { type: 'boolean', default: true },
          computeUnitLimit: { type: 'integer', minimum: MIN_CU_LIMIT, maximum: MAX_CU_LIMIT, default: DEFAULT_CU_LIMIT },
          priorityFeeMicroLamports: { type: 'integer', minimum: 0, maximum: MAX_PRIORITY_FEE_MICRO_LAMPORTS, default: 0 },
        },
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: [
      'transaction',
      'blockhash',
      'lastValidBlockHeight',
      'builtAt',
      'builtAtMs',
      'expiresAtMs',
      'bytes',
      'signers',
      'composed',
      'composerProgramId',
      'composerFeeBps',
      'composerFeeRecipient',
      'composeSummary',
      'steps',
    ],
    properties: {
      transaction: { type: 'string', description: 'Base64-encoded unsigned Solana v0 transaction.' },
      blockhash: { type: 'string' },
      lastValidBlockHeight: { type: 'integer' },
      builtAt: { type: 'integer' },
      builtAtMs: { type: 'integer' },
      expiresAtMs: { type: 'integer' },
      bytes: { type: 'integer' },
      signers: { type: 'array', items: { type: 'string' } },
      composed: { type: 'boolean', const: true },
      composerProgramId: { type: 'string' },
      composerFeeBps: { type: 'integer' },
      composerFeeRecipient: { type: 'string' },
      composeSummary: {
        type: 'object',
        required: [
          'stepCount',
          'watchedAccounts',
          'patchCount',
          'feeHopCount',
          'checkCount',
          'beforeCount',
          'afterCount',
          'composeDataBytes',
          'outerAccountCount',
        ],
        properties: {
          stepCount: { type: 'integer' },
          watchedAccounts: { type: 'array', items: { type: 'string' } },
          patchCount: { type: 'integer' },
          feeHopCount: { type: 'integer' },
          checkCount: { type: 'integer' },
          beforeCount: { type: 'integer' },
          afterCount: { type: 'integer' },
          composeDataBytes: { type: 'integer' },
          outerAccountCount: { type: 'integer' },
        },
      },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          required: ['index', 'programId', 'instruction', 'dataBytes', 'patchCount', 'feeEnabled', 'resolvedAccounts'],
          properties: {
            index: { type: 'integer' },
            programId: { type: 'string' },
            instruction: { type: ['string', 'null'] },
            dataBytes: { type: 'integer' },
            patchCount: { type: 'integer' },
            feeEnabled: { type: 'boolean' },
            resolvedAccounts: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'pubkey', 'signer', 'writable'],
                properties: {
                  name: { type: 'string' },
                  pubkey: { type: 'string' },
                  signer: { type: 'boolean' },
                  writable: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
      simulation: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          err: {},
          logs: { type: 'array', items: { type: 'string' } },
          unitsConsumed: { type: ['integer', 'null'] },
          fee: { type: 'integer' },
        },
      },
    },
  },
  handler: handleComposerBatch,
}

export const endpoint: X402EndpointSpec = composerBatchEndpoint
export default composerBatchEndpoint
