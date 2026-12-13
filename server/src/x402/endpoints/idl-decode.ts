// Specialized x402 v2 endpoint: POST /api/x402/idl/decode ($0.0002 / 200 micro-USDC)
// Solana program IDL fetcher + raw base64/hex/base58 instruction decoder across
// all 37 shipped FTL DEX programs + on-chain Anchor IDL PDA zlib inflate.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import bs58 from 'bs58'
import { PublicKey } from '@solana/web3.js'
import { config, redact } from '../../config.ts'
import { LP_ZAP_DECLARED_PROGRAM_ID, decodeCompose } from '../../solana/compose.ts'
import { solanaRpcFetch } from '../../solana/holosol-rpc.ts'
import { selectorFor } from '../../solana/program-interface.ts'
import { ONE_BYTE_TAG_PROGRAMS, programIds, specs, venueOf } from '../../solana/programs.ts'
import { validPublicKey } from '../../solana/router.ts'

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

const here = path.dirname(fileURLToPath(import.meta.url))
const idlDir = path.join(here, '..', '..', '..', 'idl')

const MAX_INSTRUCTIONS_PER_BATCH = 8
const MAX_ACCOUNTS_PER_IX = 64
const MAX_DATA_CHARS = 16_384
const MAX_DATA_BYTES = 4_096
const MAX_IDL_COMPRESSED_BYTES = 2 * 1024 * 1024
const MAX_IDL_INFLATED_BYTES = 8 * 1024 * 1024
const MAX_BORSH_DEPTH = 16
const MAX_BORSH_VEC_LEN = 256
const ONCHAIN_IDL_TTL_MS = 6 * 60 * 60_000
const ONCHAIN_IDL_MISS_TTL_MS = 10 * 60_000
const ONCHAIN_IDL_CACHE_MAX = 1_024

const EVENT_CPI_DISC_HEX = 'e445a52e51cb9a1d'
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const STRICT_HEX_RE = /^(?:[0-9a-fA-F]{2})+$/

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

type IdlSource = 'shipped-idl' | 'shipped-registry' | 'onchain-anchor-idl' | 'native-composer'

interface LoadedIdl {
  idl: Record<string, any>
  source: IdlSource
  venue: string | null
  idlPda: string | null
  idlAuthority: string | null
  oneByteTag: boolean
}

const shippedIdlCache = new Map<string, Record<string, any>>()
const onchainIdlCache = new Map<string, { at: number; entry: LoadedIdl | null }>()

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function toSnakeCase(name: string): string {
  return name.replace(/[A-Z]/g, c => '_' + c.toLowerCase())
}

function anchorEventDiscHex(name: string): string {
  return crypto.createHash('sha256').update(`event:${name}`).digest().subarray(0, 8).toString('hex')
}

function flattenIdlAccounts(list: unknown): any[] {
  if (!Array.isArray(list)) return []
  const out: any[] = []
  for (const item of list) {
    if (item && typeof item === 'object') {
      if (Array.isArray((item as any).accounts)) {
        out.push(...flattenIdlAccounts((item as any).accounts))
      } else if (typeof (item as any).name === 'string') {
        out.push(item)
      }
    }
  }
  return out
}

function loadShippedJsonIdl(programId: string): LoadedIdl | null {
  const venue = venueOf.get(programId) ?? null
  if (!venue || !Object.hasOwn(VENUE_IDL_FILE, venue)) return null
  const file = VENUE_IDL_FILE[venue]
  let cached = shippedIdlCache.get(programId)
  if (!cached) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(idlDir, file), 'utf8'))
      cached = { ...parsed, address: programId }
      shippedIdlCache.set(programId, cached)
    } catch {
      return null
    }
  }
  return {
    idl: cached,
    source: 'shipped-idl',
    venue,
    idlPda: null,
    idlAuthority: null,
    oneByteTag: false,
  }
}

function buildShippedRegistryIdl(programId: string): LoadedIdl | null {
  const map = specs.get(programId)
  const venue = venueOf.get(programId) ?? null
  if (!map || !venue) return null
  const oneByteTag = ONE_BYTE_TAG_PROGRAMS.has(programId)
  const instructions = [...map.entries()].map(([discHex, spec]) => ({
    name: spec.name,
    kind: spec.kind,
    discriminator: [...Buffer.from(discHex, 'hex')],
    accounts: spec.accounts.map(name => ({ name })),
    args: [],
  }))
  return {
    idl: {
      address: programId,
      metadata: {
        name: venue.replace(/-/g, '_'),
        spec: oneByteTag ? 'ftl-1byte-registry' : 'ftl-anchor-registry',
        venue,
      },
      instructions,
    },
    source: 'shipped-registry',
    venue,
    idlPda: null,
    idlAuthority: null,
    oneByteTag,
  }
}

export async function deriveAnchorIdlPda(programId: string): Promise<string> {
  const pid = new PublicKey(programId)
  const [base] = PublicKey.findProgramAddressSync([], pid)
  const idlAddr = await PublicKey.createWithSeed(base, 'anchor:idl', pid)
  return idlAddr.toBase58()
}

function cacheOnchainEntry(cacheKey: string, entry: LoadedIdl | null) {
  if (onchainIdlCache.size >= ONCHAIN_IDL_CACHE_MAX) {
    const oldest = onchainIdlCache.keys().next().value
    if (oldest !== undefined) onchainIdlCache.delete(oldest)
  }
  onchainIdlCache.set(cacheKey, { at: Date.now(), entry })
}

export function clearOnchainIdlCache() {
  onchainIdlCache.clear()
}

async function fetchOnchainAnchorIdl(
  programId: string,
  rpcUrl: string | undefined,
  fetcher: typeof fetch,
  bypassCache: boolean,
): Promise<{ entry: LoadedIdl | null; idlPda: string; rpcError?: string }> {
  const idlPda = await deriveAnchorIdlPda(programId)
  const cacheKey = `${rpcUrl ?? 'none'}:${programId}`
  if (!bypassCache) {
    const cached = onchainIdlCache.get(cacheKey)
    const ttl = cached?.entry ? ONCHAIN_IDL_TTL_MS : ONCHAIN_IDL_MISS_TTL_MS
    if (cached && Date.now() - cached.at < ttl) {
      return { entry: cached.entry, idlPda }
    }
  }
  if (!rpcUrl) {
    return { entry: null, idlPda }
  }
  try {
    const res = await fetcher(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getAccountInfo',
        params: [idlPda, { encoding: 'base64', commitment: 'confirmed' }],
      }),
      signal: AbortSignal.timeout(12_000),
    })
    if (!res.ok) {
      return { entry: null, idlPda, rpcError: `RPC HTTP ${res.status}` }
    }
    const payload = await res.json() as any
    if (payload?.error) {
      return { entry: null, idlPda, rpcError: 'RPC getAccountInfo error' }
    }
    const b64 = payload?.result?.value?.data?.[0]
    if (typeof b64 !== 'string' || !b64.length) {
      cacheOnchainEntry(cacheKey, null)
      return { entry: null, idlPda }
    }
    const raw = Buffer.from(b64, 'base64')
    if (raw.length < 45) {
      cacheOnchainEntry(cacheKey, null)
      return { entry: null, idlPda }
    }
    const authority = bs58.encode(raw.subarray(8, 40))
    const dataLen = raw.readUInt32LE(40)
    if (dataLen === 0 || dataLen > MAX_IDL_COMPRESSED_BYTES || 44 + dataLen > raw.length) {
      return { entry: null, idlPda, rpcError: 'Malformed on-chain Anchor IDL account length' }
    }
    const compressed = raw.subarray(44, 44 + dataLen)
    const inflated = zlib.inflateSync(compressed, { maxOutputLength: MAX_IDL_INFLATED_BYTES })
    const parsed = JSON.parse(inflated.toString('utf8'))
    if (!isPlainObject(parsed) || !Array.isArray(parsed.instructions)) {
      return { entry: null, idlPda, rpcError: 'Inflated Anchor IDL is missing instructions array' }
    }
    const idl = { ...parsed, address: (parsed.address as string | undefined) ?? programId }
    const entry: LoadedIdl = {
      idl,
      source: 'onchain-anchor-idl',
      venue: venueOf.get(programId) ?? null,
      idlPda,
      idlAuthority: authority,
      oneByteTag: false,
    }
    cacheOnchainEntry(cacheKey, entry)
    return { entry, idlPda }
  } catch (err) {
    const code = (err as any)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'Z_DATA_ERROR' || code === 'Z_BUF_ERROR') {
      return { entry: null, idlPda, rpcError: 'On-chain Anchor IDL failed zlib inflate bounds check' }
    }
    return { entry: null, idlPda, rpcError: 'On-chain Anchor IDL lookup failed' }
  }
}

async function resolveProgramIdl(
  programId: string,
  opts: { rpcUrl?: string; fetcher: typeof fetch; allowOnchain: boolean; bypassCache: boolean },
): Promise<{ loaded: LoadedIdl | null; idlPda: string | null; rpcError?: string }> {
  const shipped = loadShippedJsonIdl(programId)
  if (shipped) return { loaded: shipped, idlPda: null }

  const registry = buildShippedRegistryIdl(programId)
  if (registry?.oneByteTag) {
    return { loaded: registry, idlPda: null }
  }

  if (opts.allowOnchain) {
    const onchain = await fetchOnchainAnchorIdl(programId, opts.rpcUrl, opts.fetcher, opts.bypassCache)
    if (onchain.entry) {
      return { loaded: onchain.entry, idlPda: onchain.idlPda }
    }
    if (registry) {
      return { loaded: registry, idlPda: onchain.idlPda, rpcError: onchain.rpcError }
    }
    return { loaded: null, idlPda: onchain.idlPda, rpcError: onchain.rpcError }
  }

  return { loaded: registry, idlPda: null }
}

export function decodeInstructionBytes(
  raw: string,
  encoding: string = 'auto',
): { ok: true; bytes: Buffer; detectedEncoding: 'hex' | 'base64' | 'base58' } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed.length) return { ok: false, error: 'Instruction data must be a non-empty string' }
  if (trimmed.length > MAX_DATA_CHARS) {
    return { ok: false, error: `Instruction data exceeds maximum length of ${MAX_DATA_CHARS} characters` }
  }

  const enc = encoding.toLowerCase()
  if (!['auto', 'base64', 'hex', 'base58'].includes(enc)) {
    return { ok: false, error: 'encoding must be one of: auto, base64, hex, base58' }
  }

  let bytes: Buffer
  let detectedEncoding: 'hex' | 'base64' | 'base58'

  if (enc === 'hex') {
    const clean = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed.slice(2) : trimmed
    if (!STRICT_HEX_RE.test(clean)) return { ok: false, error: 'Invalid hex instruction data' }
    bytes = Buffer.from(clean, 'hex')
    detectedEncoding = 'hex'
  } else if (enc === 'base64') {
    if (!STRICT_BASE64_RE.test(trimmed)) return { ok: false, error: 'Invalid base64 instruction data' }
    bytes = Buffer.from(trimmed, 'base64')
    if (!bytes.length) return { ok: false, error: 'Decoded instruction data is empty' }
    detectedEncoding = 'base64'
  } else if (enc === 'base58') {
    try {
      bytes = Buffer.from(bs58.decode(trimmed))
    } catch {
      return { ok: false, error: 'Invalid base58 instruction data' }
    }
    if (!bytes.length) return { ok: false, error: 'Decoded instruction data is empty' }
    detectedEncoding = 'base58'
  } else {
    // auto detection: explicit 0x prefix -> hex; pure even hex (with >= 2 chars and no '=') -> hex;
    // otherwise strict base64, then base58 fallback.
    if (trimmed.startsWith('0x') || trimmed.startsWith('0X')) {
      const clean = trimmed.slice(2)
      if (!STRICT_HEX_RE.test(clean)) return { ok: false, error: 'Invalid 0x-prefixed hex instruction data' }
      bytes = Buffer.from(clean, 'hex')
      detectedEncoding = 'hex'
    } else if (STRICT_HEX_RE.test(trimmed) && trimmed.length >= 2) {
      bytes = Buffer.from(trimmed, 'hex')
      detectedEncoding = 'hex'
    } else if (STRICT_BASE64_RE.test(trimmed)) {
      bytes = Buffer.from(trimmed, 'base64')
      if (!bytes.length) return { ok: false, error: 'Decoded instruction data is empty' }
      detectedEncoding = 'base64'
    } else {
      try {
        bytes = Buffer.from(bs58.decode(trimmed))
      } catch {
        return { ok: false, error: 'Instruction data is not valid base64, hex, or base58' }
      }
      if (!bytes.length) return { ok: false, error: 'Decoded instruction data is empty' }
      detectedEncoding = 'base58'
    }
  }

  if (bytes.length > MAX_DATA_BYTES) {
    return { ok: false, error: `Decoded instruction data exceeds ${MAX_DATA_BYTES} byte limit` }
  }
  return { ok: true, bytes, detectedEncoding }
}

// ---- Bounded Anchor Borsh Decoder (supports v0.29 & v0.30 IDL schemas) ----

interface BorshCursor {
  buf: Buffer
  offset: number
}

function buildTypeMap(idl: Record<string, any>): Map<string, any> {
  const map = new Map<string, any>()
  for (const list of [idl.types, idl.accounts]) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (entry && typeof entry.name === 'string' && entry.type) {
        map.set(entry.name, entry.type)
      }
    }
  }
  return map
}

function readBytes(c: BorshCursor, n: number): Buffer {
  if (n < 0 || c.offset + n > c.buf.length) {
    throw new Error(`Truncated borsh payload at offset ${c.offset} (needed ${n} bytes)`)
  }
  const slice = c.buf.subarray(c.offset, c.offset + n)
  c.offset += n
  return slice
}

function readU128LE(buf: Buffer): bigint {
  const lo = buf.readBigUInt64LE(0)
  const hi = buf.readBigUInt64LE(8)
  return (hi << 64n) | lo
}

function readI128LE(buf: Buffer): bigint {
  const unsigned = readU128LE(buf)
  const signBit = 1n << 127n
  return unsigned >= signBit ? unsigned - (1n << 128n) : unsigned
}

function decodeBorshType(typeDef: any, c: BorshCursor, types: Map<string, any>, depth: number): unknown {
  if (depth > MAX_BORSH_DEPTH) throw new Error('IDL type nesting exceeds maximum depth')

  if (typeof typeDef === 'string') {
    switch (typeDef) {
      case 'bool': {
        const b = readBytes(c, 1)[0]
        if (b > 1) throw new Error(`Invalid bool byte 0x${b.toString(16)}`)
        return b === 1
      }
      case 'u8': return readBytes(c, 1).readUInt8(0)
      case 'i8': return readBytes(c, 1).readInt8(0)
      case 'u16': return readBytes(c, 2).readUInt16LE(0)
      case 'i16': return readBytes(c, 2).readInt16LE(0)
      case 'u32': return readBytes(c, 4).readUInt32LE(0)
      case 'i32': return readBytes(c, 4).readInt32LE(0)
      case 'u64': return readBytes(c, 8).readBigUInt64LE(0).toString()
      case 'i64': return readBytes(c, 8).readBigInt64LE(0).toString()
      case 'u128': return readU128LE(readBytes(c, 16)).toString()
      case 'i128': return readI128LE(readBytes(c, 16)).toString()
      case 'f32': return readBytes(c, 4).readFloatLE(0)
      case 'f64': return readBytes(c, 8).readDoubleLE(0)
      case 'publicKey':
      case 'pubkey':
        return bs58.encode(readBytes(c, 32))
      case 'bytes': {
        const len = readBytes(c, 4).readUInt32LE(0)
        if (len > MAX_DATA_BYTES) throw new Error('Bytes field length exceeds bound')
        return '0x' + readBytes(c, len).toString('hex')
      }
      case 'string': {
        const len = readBytes(c, 4).readUInt32LE(0)
        if (len > MAX_DATA_BYTES) throw new Error('String field length exceeds bound')
        return readBytes(c, len).toString('utf8')
      }
      default: {
        // Mini-IDLs (e.g. orca_whirlpool.json) may use bare type names like "WhirlpoolBumps"
        const resolved = types.get(typeDef)
        if (resolved) return decodeDefined(resolved, c, types, depth + 1)
        throw new Error(`Unsupported or missing IDL type: ${typeDef}`)
      }
    }
  }

  if (!typeDef || typeof typeDef !== 'object') {
    throw new Error('Malformed IDL type definition')
  }

  if ('option' in typeDef) {
    const tag = readBytes(c, 1)[0]
    if (tag === 0) return null
    if (tag === 1) return decodeBorshType(typeDef.option, c, types, depth + 1)
    throw new Error(`Invalid option tag ${tag}`)
  }

  if ('coption' in typeDef) {
    const tag = readBytes(c, 4).readUInt32LE(0)
    if (tag === 0) return null
    if (tag === 1) return decodeBorshType(typeDef.coption, c, types, depth + 1)
    throw new Error(`Invalid coption tag ${tag}`)
  }

  if ('vec' in typeDef) {
    const len = readBytes(c, 4).readUInt32LE(0)
    if (len > MAX_BORSH_VEC_LEN) throw new Error(`Vec length ${len} exceeds bound`)
    if (typeDef.vec === 'u8') {
      return '0x' + readBytes(c, len).toString('hex')
    }
    const items: unknown[] = []
    for (let i = 0; i < len; i++) {
      items.push(decodeBorshType(typeDef.vec, c, types, depth + 1))
    }
    return items
  }

  if ('array' in typeDef && Array.isArray(typeDef.array) && typeDef.array.length === 2) {
    const [elemType, len] = typeDef.array
    if (!Number.isInteger(len) || len < 0 || len > MAX_BORSH_VEC_LEN) {
      throw new Error('Invalid IDL fixed array length')
    }
    if (elemType === 'u8') {
      return '0x' + readBytes(c, len).toString('hex')
    }
    const items: unknown[] = []
    for (let i = 0; i < len; i++) {
      items.push(decodeBorshType(elemType, c, types, depth + 1))
    }
    return items
  }

  if ('defined' in typeDef) {
    const name = typeof typeDef.defined === 'string'
      ? typeDef.defined
      : typeof typeDef.defined?.name === 'string'
        ? typeDef.defined.name
        : null
    if (!name) throw new Error('Malformed defined type reference')
    const resolved = types.get(name)
    if (!resolved) throw new Error(`Unknown defined type: ${name}`)
    return decodeDefined(resolved, c, types, depth + 1)
  }

  throw new Error('Unsupported composite IDL type')
}

function decodeDefined(def: any, c: BorshCursor, types: Map<string, any>, depth: number): unknown {
  if (depth > MAX_BORSH_DEPTH) throw new Error('IDL type nesting exceeds maximum depth')
  if (def.kind === 'struct') {
    const fields = Array.isArray(def.fields) ? def.fields : []
    if (!fields.length) return {}
    if (typeof fields[0] === 'object' && fields[0] !== null && typeof fields[0].name === 'string') {
      const obj: Record<string, unknown> = {}
      for (const f of fields) {
        if (f.name === '__proto__' || f.name === 'constructor' || f.name === 'prototype') continue
        obj[f.name] = decodeBorshType(f.type, c, types, depth + 1)
      }
      return obj
    }
    return fields.map((f: any) => decodeBorshType(f, c, types, depth + 1))
  }
  if (def.kind === 'enum') {
    const variants = Array.isArray(def.variants) ? def.variants : []
    const tag = readBytes(c, 1)[0]
    const variant = variants[tag]
    if (!variant) throw new Error(`Enum variant index ${tag} out of range`)
    if (!variant.fields || (Array.isArray(variant.fields) && !variant.fields.length)) {
      return { [variant.name]: {} }
    }
    if (Array.isArray(variant.fields) && typeof variant.fields[0]?.name === 'string') {
      const fieldsObj: Record<string, unknown> = {}
      for (const f of variant.fields) {
        if (f.name === '__proto__' || f.name === 'constructor' || f.name === 'prototype') continue
        fieldsObj[f.name] = decodeBorshType(f.type, c, types, depth + 1)
      }
      return { [variant.name]: fieldsObj }
    }
    const tuple = (variant.fields as any[]).map((f: any) => decodeBorshType(f, c, types, depth + 1))
    return { [variant.name]: tuple }
  }
  if (def.kind === 'type' && def.alias) {
    return decodeBorshType(def.alias, c, types, depth + 1)
  }
  throw new Error(`Unsupported defined type kind: ${String(def.kind)}`)
}

function summarizeIdlInstruction(ix: any) {
  const disc = Buffer.from(selectorFor(ix))
  const flatAccounts = flattenIdlAccounts(ix.accounts)
  return {
    name: String(ix.name),
    discriminatorHex: disc.toString('hex'),
    discriminatorBytes: [...disc],
    accountCount: flatAccounts.length,
    accounts: flatAccounts.map((acc, index) => ({
      index,
      name: String(acc.name),
      signer: !!(acc.signer ?? acc.isSigner),
      writable: !!(acc.writable ?? acc.isMut),
      optional: !!acc.optional,
      ...(typeof acc.address === 'string' ? { address: acc.address } : {}),
      ...(acc.pda ? { hasPda: true } : {}),
    })),
    args: Array.isArray(ix.args)
      ? ix.args.map((a: any) => ({ name: String(a.name), type: a.type }))
      : [],
  }
}

function decodeSingleInstruction(
  programId: string,
  bytes: Buffer,
  detectedEncoding: 'hex' | 'base64' | 'base58',
  providedAccounts: string[],
  loaded: LoadedIdl | null,
  composerProgramId: string,
): { selfComposeRejected?: true; result: Record<string, unknown> } {
  // Special handling for native lp-zap compose binary layout
  if (programId === LP_ZAP_DECLARED_PROGRAM_ID || programId === composerProgramId) {
    try {
      const desc = decodeCompose(bytes)
      // Check if any inner compose step resolves back to lp-zap (self-compose)
      for (const step of desc.steps) {
        const stepProg = providedAccounts[step.programIndex]
        if (stepProg === LP_ZAP_DECLARED_PROGRAM_ID || stepProg === composerProgramId) {
          return { selfComposeRejected: true, result: {} }
        }
      }
      return {
        result: {
          programId,
          matched: true,
          source: 'native-composer',
          encoding: detectedEncoding,
          byteLength: bytes.length,
          instructionName: 'compose',
          discriminatorHex: '00',
          discriminatorBytes: [0],
          args: {
            watch: desc.watch,
            steps: desc.steps.map((s, idx) => ({
              stepIndex: idx,
              programIndex: s.programIndex,
              ...(providedAccounts[s.programIndex] ? { programId: providedAccounts[s.programIndex] } : {}),
              accounts: s.accounts,
              dataHex: Buffer.from(s.data).toString('hex'),
              patches: s.patches.map(p => ({ ...p, sub: p.sub.toString() })),
              fee: s.fee,
            })),
            checks: desc.checks.map(c => ({ ...c, bound: c.bound.toString() })),
          },
          remainingBytesHex: '',
        },
      }
    } catch (err) {
      return {
        result: {
          programId,
          matched: false,
          source: 'native-composer',
          encoding: detectedEncoding,
          byteLength: bytes.length,
          discriminatorHex: bytes.subarray(0, 1).toString('hex'),
          error: err instanceof Error ? err.message : 'Unable to decode lp-zap compose payload',
        },
      }
    }
  }

  // Anchor self-CPI event prefix (e445a52e51cb9a1d + 8-byte event discriminator)
  if (bytes.length >= 16 && bytes.subarray(0, 8).toString('hex') === EVENT_CPI_DISC_HEX) {
    const eventDiscHex = bytes.subarray(8, 16).toString('hex')
    const idl = loaded?.idl
    const types = idl ? buildTypeMap(idl) : new Map<string, any>()
    const matchedEvent = Array.isArray(idl?.events)
      ? idl.events.find((ev: any) => {
          const hex = Array.isArray(ev?.discriminator)
            ? Buffer.from(ev.discriminator).toString('hex')
            : anchorEventDiscHex(String(ev?.name ?? ''))
          return hex === eventDiscHex
        })
      : undefined
    let decodedFields: Record<string, unknown> | null = null
    let argsDecodeError: string | undefined
    let remainingBytesHex = bytes.subarray(16).toString('hex')
    if (matchedEvent) {
      const def = matchedEvent.fields ? { kind: 'struct', fields: matchedEvent.fields } : types.get(matchedEvent.name)
      if (def) {
        const cursor: BorshCursor = { buf: bytes, offset: 16 }
        try {
          decodedFields = decodeDefined(def, cursor, types, 0) as Record<string, unknown>
          remainingBytesHex = bytes.subarray(cursor.offset).toString('hex')
        } catch (err) {
          argsDecodeError = err instanceof Error ? err.message : 'Event decode failed'
        }
      }
    }
    return {
      result: {
        programId,
        venue: loaded?.venue ?? null,
        source: loaded?.source ?? null,
        matched: true,
        isAnchorEvent: true,
        encoding: detectedEncoding,
        byteLength: bytes.length,
        instructionName: matchedEvent ? `event:${matchedEvent.name}` : 'anchor_self_cpi_event',
        discriminatorHex: EVENT_CPI_DISC_HEX,
        eventDiscriminatorHex: eventDiscHex,
        ...(decodedFields ? { eventData: decodedFields } : {}),
        ...(argsDecodeError ? { argsDecodeError } : {}),
        remainingBytesHex,
      },
    }
  }

  if (!loaded) {
    const discLen = ONE_BYTE_TAG_PROGRAMS.has(programId) || bytes.length < 8 ? 1 : 8
    return {
      result: {
        programId,
        venue: venueOf.get(programId) ?? null,
        source: null,
        matched: false,
        encoding: detectedEncoding,
        byteLength: bytes.length,
        discriminatorHex: bytes.subarray(0, discLen).toString('hex'),
        discriminatorBytes: [...bytes.subarray(0, discLen)],
        payloadHex: bytes.subarray(discLen).toString('hex'),
        reason: 'No shipped or on-chain Anchor IDL found for programId',
      },
    }
  }

  const instructions: any[] = Array.isArray(loaded.idl.instructions) ? loaded.idl.instructions : []
  let matchedIx: any = null
  let matchedDisc: Buffer = Buffer.alloc(0)

  for (const ix of instructions) {
    const disc = Buffer.from(selectorFor(ix))
    if (disc.length > 0 && bytes.length >= disc.length && bytes.subarray(0, disc.length).equals(disc)) {
      matchedIx = ix
      matchedDisc = disc
      break
    }
  }

  if (!matchedIx) {
    const discLen = loaded.oneByteTag || bytes.length < 8 ? 1 : 8
    return {
      result: {
        programId,
        venue: loaded.venue,
        source: loaded.source,
        matched: false,
        encoding: detectedEncoding,
        byteLength: bytes.length,
        discriminatorHex: bytes.subarray(0, discLen).toString('hex'),
        discriminatorBytes: [...bytes.subarray(0, discLen)],
        payloadHex: bytes.subarray(discLen).toString('hex'),
        reason: 'Discriminator did not match any instruction in resolved IDL',
      },
    }
  }

  const types = buildTypeMap(loaded.idl)
  const cursor: BorshCursor = { buf: bytes, offset: matchedDisc.length }
  const decodedArgs: Record<string, unknown> = {}
  let argsDecoded = true
  let argsDecodeError: string | undefined

  const ixArgs: any[] = Array.isArray(matchedIx.args) ? matchedIx.args : []
  if (ixArgs.length > 0) {
    try {
      for (const arg of ixArgs) {
        const argName = String(arg.name)
        if (argName === '__proto__' || argName === 'constructor' || argName === 'prototype') continue
        decodedArgs[argName] = decodeBorshType(arg.type, cursor, types, 0)
      }
    } catch (err) {
      argsDecoded = false
      argsDecodeError = err instanceof Error ? err.message : 'Argument decode error'
    }
  } else if (bytes.length > matchedDisc.length && loaded.source === 'shipped-registry') {
    argsDecoded = false
  }

  const remainingBytesHex = bytes.subarray(cursor.offset).toString('hex')
  const flatAccounts = flattenIdlAccounts(matchedIx.accounts)
  const mappedAccounts = flatAccounts.map((acc, index) => ({
    index,
    name: String(acc.name),
    signer: !!(acc.signer ?? acc.isSigner),
    writable: !!(acc.writable ?? acc.isMut),
    optional: !!acc.optional,
    ...(typeof acc.address === 'string' ? { fixedAddress: acc.address } : {}),
    ...(providedAccounts[index] ? { pubkey: providedAccounts[index] } : {}),
  }))
  const remainingAccounts = providedAccounts.length > flatAccounts.length
    ? providedAccounts.slice(flatAccounts.length).map((pubkey, i) => ({
        index: flatAccounts.length + i,
        name: `remaining_account_${i}`,
        pubkey,
      }))
    : []

  return {
    result: {
      programId,
      venue: loaded.venue,
      source: loaded.source,
      matched: true,
      encoding: detectedEncoding,
      byteLength: bytes.length,
      instructionName: String(matchedIx.name),
      ...(matchedIx.kind ? { kind: matchedIx.kind } : {}),
      discriminatorHex: matchedDisc.toString('hex'),
      discriminatorBytes: [...matchedDisc],
      args: decodedArgs,
      argsDecoded,
      ...(argsDecodeError ? { argsDecodeError } : {}),
      remainingBytesHex,
      accounts: mappedAccounts,
      ...(remainingAccounts.length ? { remainingAccounts } : {}),
    },
  }
}

function validateAccountsList(raw: unknown): { ok: true; accounts: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, accounts: [] }
  if (!Array.isArray(raw)) return { ok: false, error: 'accounts must be an array of base58 public keys' }
  if (raw.length > MAX_ACCOUNTS_PER_IX) {
    return { ok: false, error: `Maximum ${MAX_ACCOUNTS_PER_IX} accounts per instruction` }
  }
  const out: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i]
    if (typeof val !== 'string' || !validPublicKey(val.trim())) {
      return { ok: false, error: `accounts[${i}] must be a valid base58 Solana public key` }
    }
    out.push(val.trim())
  }
  return { ok: true, accounts: out }
}

function isSelfComposeAddress(addr: string, composerProgramId: string): boolean {
  return addr === LP_ZAP_DECLARED_PROGRAM_ID || addr === composerProgramId
}

export const idlDecodeEndpoint: X402EndpointSpec = {
  id: 'idl-decode',
  path: '/api/x402/idl/decode',
  method: 'POST',
  priceUsdcMicro: 200,
  summary: 'Decode Solana program IDLs and raw instructions',
  description:
    'Fetch Solana program Anchor IDLs across 37 shipped DEX venues or inflate on-chain Anchor IDL PDAs via zlib, and decode up to 8 raw base64/hex/base58 instruction payloads into instruction names, discriminators, Borsh arguments, and named accounts.',
  tags: ['solana', 'idl', 'decode', 'anchor', 'dex'],
  inputExample: {
    programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    data: '8fbe5adac41e33de40420f0000000000301b0f0000000000',
    encoding: 'hex',
    includeIdl: false,
  },
  outputExample: {
    ok: true,
    programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    venue: 'raydium-cpmm',
    source: 'shipped-idl',
    shippedDexCount: 37,
    idlSummary: {
      name: 'raydium_cp_swap',
      version: '0.2.0',
      spec: '0.1.0',
      instructionCount: 14,
      typeCount: 8,
    },
    decoded: {
      programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
      venue: 'raydium-cpmm',
      source: 'shipped-idl',
      matched: true,
      encoding: 'hex',
      byteLength: 24,
      instructionName: 'swap_base_input',
      discriminatorHex: '8fbe5adac41e33de',
      discriminatorBytes: [143, 190, 90, 218, 196, 30, 51, 222],
      args: {
        amount_in: '1000000',
        minimum_amount_out: '990000',
      },
      argsDecoded: true,
      remainingBytesHex: '',
    },
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      programId: {
        type: 'string',
        description: 'Base58 Solana program public key (required unless each entry in instructions supplies programId).',
        minLength: 32,
        maxLength: 44,
      },
      data: {
        type: 'string',
        description: 'Single raw instruction payload encoded in base64, hex (optional 0x prefix), or base58.',
        maxLength: MAX_DATA_CHARS,
      },
      encoding: {
        type: 'string',
        enum: ['auto', 'base64', 'hex', 'base58'],
        default: 'auto',
      },
      accounts: {
        type: 'array',
        maxItems: MAX_ACCOUNTS_PER_IX,
        items: { type: 'string', minLength: 32, maxLength: 44 },
        description: 'Optional ordered base58 account keys to map onto IDL account names.',
      },
      instructions: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_INSTRUCTIONS_PER_BATCH,
        description: 'Optional batch of up to 8 raw instructions to decode in one request.',
        items: {
          type: 'object',
          required: ['data'],
          properties: {
            programId: { type: 'string', minLength: 32, maxLength: 44 },
            data: { type: 'string', maxLength: MAX_DATA_CHARS },
            encoding: { type: 'string', enum: ['auto', 'base64', 'hex', 'base58'] },
            accounts: {
              type: 'array',
              maxItems: MAX_ACCOUNTS_PER_IX,
              items: { type: 'string', minLength: 32, maxLength: 44 },
            },
          },
        },
      },
      instructionName: {
        type: 'string',
        maxLength: 128,
        description: 'Optional instruction name to filter IDL schema inspection.',
      },
      includeIdl: {
        type: 'boolean',
        description: 'Include full Anchor IDL JSON in response (defaults to true when no raw data is supplied).',
      },
      onchain: {
        type: 'boolean',
        default: true,
        description: 'Allow on-chain Anchor IDL PDA zlib inflate fallback when program is not in shipped JSON IDLs.',
      },
      bypassCache: {
        type: 'boolean',
        default: false,
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['ok', 'shippedDexCount'],
    properties: {
      ok: { type: 'boolean' },
      programId: { type: 'string' },
      venue: { type: ['string', 'null'] },
      source: { type: ['string', 'null'] },
      idlPda: { type: ['string', 'null'] },
      idlAuthority: { type: ['string', 'null'] },
      shippedDexCount: { type: 'integer' },
      idlSummary: { type: 'object' },
      idl: { type: 'object' },
      instructionsSummary: { type: 'array' },
      decoded: { type: 'object' },
      decodedInstructions: { type: 'array' },
      error: { type: 'string' },
    },
  },

  async handler(body: Record<string, unknown>, ctx: X402HandlerContext = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    try {
      if (!isPlainObject(body)) {
        return { status: 400, body: { ok: false, error: 'Request body must be a JSON object' } }
      }

      const services = isPlainObject(ctx?.services) ? ctx.services : undefined
      const rawComposerId =
        typeof ctx?.composerProgramId === 'string'
          ? ctx.composerProgramId
          : typeof services?.composerProgramId === 'string'
            ? services.composerProgramId
            : undefined
      const composerProgramId =
        rawComposerId && validPublicKey(rawComposerId)
          ? rawComposerId
          : config.lpZapProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
      const rawRpcUrl =
        typeof ctx?.rpcUrl === 'string' && ctx.rpcUrl.trim()
          ? ctx.rpcUrl.trim()
          : typeof services?.rpcUrl === 'string' && services.rpcUrl.trim()
            ? services.rpcUrl.trim()
            : undefined
      const rpcUrl = rawRpcUrl ?? config.solanaRpc
      const fetcher =
        typeof ctx?.fetch === 'function'
          ? ctx.fetch
          : typeof services?.fetch === 'function'
            ? (services.fetch as typeof fetch)
            : solanaRpcFetch

      // Reject oversized steps array or self-compose attempts explicitly
      if (body.steps !== undefined) {
        if (!Array.isArray(body.steps)) {
          return { status: 400, body: { ok: false, error: 'steps must be an array' } }
        }
        if (body.steps.length > MAX_INSTRUCTIONS_PER_BATCH) {
          return { status: 400, body: { ok: false, error: `Maximum ${MAX_INSTRUCTIONS_PER_BATCH} steps allowed` } }
        }
        for (const step of body.steps) {
          const spid = isPlainObject(step) && typeof step.programId === 'string' ? step.programId.trim() : ''
          if (isSelfComposeAddress(spid, composerProgramId)) {
            return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed' } }
          }
        }
      }

      const topProgramId = typeof body.programId === 'string' ? body.programId.trim() : undefined
      if (body.programId !== undefined && (!topProgramId || !validPublicKey(topProgramId))) {
        return { status: 400, body: { ok: false, error: 'programId must be a valid base58 Solana public key' } }
      }

      if (body.compose) {
        if (topProgramId && isSelfComposeAddress(topProgramId, composerProgramId)) {
          return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed' } }
        }
        if (Array.isArray(body.instructions)) {
          for (const item of body.instructions) {
            const ipid = isPlainObject(item) && typeof item.programId === 'string' ? item.programId.trim() : topProgramId ?? ''
            if (isSelfComposeAddress(ipid, composerProgramId)) {
              return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed' } }
            }
          }
        }
      }

      const allowOnchain = body.onchain !== false
      const bypassCache = body.bypassCache === true
      const instructionNameFilter = typeof body.instructionName === 'string' ? body.instructionName.trim() : undefined
      if (body.instructionName !== undefined && (typeof body.instructionName !== 'string' || body.instructionName.length > 128)) {
        return { status: 400, body: { ok: false, error: 'instructionName must be a string up to 128 characters' } }
      }

      // ---- Batch mode: body.instructions[] (1..8 items) ----
      if (body.instructions !== undefined) {
        if (!Array.isArray(body.instructions) || body.instructions.length === 0) {
          return { status: 400, body: { ok: false, error: 'instructions must be a non-empty array' } }
        }
        if (body.instructions.length > MAX_INSTRUCTIONS_PER_BATCH) {
          return { status: 400, body: { ok: false, error: `Maximum ${MAX_INSTRUCTIONS_PER_BATCH} instructions per decode request` } }
        }

        const parsedItems: { programId: string; bytes: Buffer; detectedEncoding: 'hex' | 'base64' | 'base58'; accounts: string[] }[] = []
        for (let i = 0; i < body.instructions.length; i++) {
          const item = body.instructions[i]
          if (!isPlainObject(item)) {
            return { status: 400, body: { ok: false, error: `instructions[${i}] must be an object` } }
          }
          const pid = typeof item.programId === 'string' ? item.programId.trim() : topProgramId ?? ''
          if (!validPublicKey(pid)) {
            return { status: 400, body: { ok: false, error: `instructions[${i}].programId must be a valid base58 Solana public key` } }
          }
          if (typeof item.data !== 'string') {
            return { status: 400, body: { ok: false, error: `instructions[${i}].data must be a string` } }
          }
          const enc = typeof item.encoding === 'string' ? item.encoding : 'auto'
          const decodedBytes = decodeInstructionBytes(item.data, enc)
          if (!decodedBytes.ok) {
            return { status: 400, body: { ok: false, error: `instructions[${i}]: ${decodedBytes.error}` } }
          }
          const acctsCheck = validateAccountsList(item.accounts)
          if (!acctsCheck.ok) {
            return { status: 400, body: { ok: false, error: `instructions[${i}]: ${acctsCheck.error}` } }
          }
          parsedItems.push({
            programId: pid,
            bytes: decodedBytes.bytes,
            detectedEncoding: decodedBytes.detectedEncoding,
            accounts: acctsCheck.accounts,
          })
        }

        const uniquePrograms = [...new Set(parsedItems.map(p => p.programId))]
        const resolvedMap = new Map<string, Awaited<ReturnType<typeof resolveProgramIdl>>>()
        await Promise.all(
          uniquePrograms.map(async pid => {
            if (isSelfComposeAddress(pid, composerProgramId)) {
              resolvedMap.set(pid, { loaded: null, idlPda: null })
              return
            }
            resolvedMap.set(pid, await resolveProgramIdl(pid, { rpcUrl, fetcher, allowOnchain, bypassCache }))
          }),
        )

        const decodedInstructions: Record<string, unknown>[] = []
        for (const item of parsedItems) {
          const resolved = resolvedMap.get(item.programId)
          const dec = decodeSingleInstruction(
            item.programId,
            item.bytes,
            item.detectedEncoding,
            item.accounts,
            resolved?.loaded ?? null,
            composerProgramId,
          )
          if (dec.selfComposeRejected) {
            return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed' } }
          }
          decodedInstructions.push(dec.result)
        }

        return {
          status: 200,
          body: {
            ok: true,
            ...(topProgramId ? { programId: topProgramId } : {}),
            shippedDexCount: programIds.length,
            decodedCount: decodedInstructions.length,
            matchedCount: decodedInstructions.filter(d => d.matched === true).length,
            decodedInstructions,
          },
        }
      }

      // ---- Single-program IDL fetch and/or single instruction decode ----
      if (!topProgramId) {
        return { status: 400, body: { ok: false, error: 'programId is required (valid base58 Solana public key)' } }
      }

      let decodedInput: { bytes: Buffer; detectedEncoding: 'hex' | 'base64' | 'base58' } | null = null
      if (body.data !== undefined) {
        if (typeof body.data !== 'string') {
          return { status: 400, body: { ok: false, error: 'data must be a base64, hex, or base58 string' } }
        }
        const enc = typeof body.encoding === 'string' ? body.encoding : 'auto'
        const parsed = decodeInstructionBytes(body.data, enc)
        if (!parsed.ok) {
          return { status: 400, body: { ok: false, error: parsed.error } }
        }
        decodedInput = { bytes: parsed.bytes, detectedEncoding: parsed.detectedEncoding }
      }

      const acctsCheck = validateAccountsList(body.accounts)
      if (!acctsCheck.ok) {
        return { status: 400, body: { ok: false, error: acctsCheck.error } }
      }

      // Reject bare self-compose target when caller tries to inspect/compose lp-zap with no raw compose bytes
      if (isSelfComposeAddress(topProgramId, composerProgramId)) {
        if (!decodedInput) {
          return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed' } }
        }
        const dec = decodeSingleInstruction(
          topProgramId,
          decodedInput.bytes,
          decodedInput.detectedEncoding,
          acctsCheck.accounts,
          null,
          composerProgramId,
        )
        if (dec.selfComposeRejected) {
          return { status: 400, body: { ok: false, error: 'Self-composition of lp-zap program is disallowed' } }
        }
        return {
          status: 200,
          body: {
            ok: true,
            programId: topProgramId,
            venue: 'ftl-lp-zap',
            source: 'native-composer',
            shippedDexCount: programIds.length,
            decoded: dec.result,
          },
        }
      }

      const { loaded, idlPda, rpcError } = await resolveProgramIdl(topProgramId, {
        rpcUrl,
        fetcher,
        allowOnchain,
        bypassCache,
      })

      if (!loaded && !decodedInput) {
        return {
          status: 404,
          body: {
            ok: false,
            programId: topProgramId,
            idlPda,
            shippedDexCount: programIds.length,
            error: rpcError ?? 'No shipped or on-chain Anchor IDL found for this program',
          },
        }
      }

      const includeIdl = typeof body.includeIdl === 'boolean' ? body.includeIdl : !decodedInput
      const idl = loaded?.idl ?? null
      const allIxs: any[] = Array.isArray(idl?.instructions) ? idl.instructions : []
      const filteredIxs = instructionNameFilter
        ? allIxs.filter(
            ix =>
              String(ix.name) === instructionNameFilter ||
              toSnakeCase(String(ix.name)) === toSnakeCase(instructionNameFilter),
          )
        : allIxs

      if (instructionNameFilter && idl && filteredIxs.length === 0) {
        return {
          status: 404,
          body: {
            ok: false,
            programId: topProgramId,
            venue: loaded?.venue ?? null,
            source: loaded?.source ?? null,
            error: `Instruction "${instructionNameFilter}" not found in resolved IDL`,
          },
        }
      }

      const idlSummary = idl
        ? {
            name: idl.metadata?.name ?? idl.name ?? loaded?.venue ?? null,
            version: idl.metadata?.version ?? idl.version ?? null,
            spec: idl.metadata?.spec ?? null,
            instructionCount: allIxs.length,
            accountCount: Array.isArray(idl.accounts) ? idl.accounts.length : 0,
            typeCount: Array.isArray(idl.types) ? idl.types.length : 0,
            eventCount: Array.isArray(idl.events) ? idl.events.length : 0,
          }
        : null

      const decoded = decodedInput
        ? decodeSingleInstruction(
            topProgramId,
            decodedInput.bytes,
            decodedInput.detectedEncoding,
            acctsCheck.accounts,
            loaded,
            composerProgramId,
          ).result
        : undefined

      return {
        status: 200,
        body: {
          ok: true,
          programId: topProgramId,
          venue: loaded?.venue ?? null,
          source: loaded?.source ?? null,
          idlPda: loaded?.idlPda ?? idlPda,
          idlAuthority: loaded?.idlAuthority ?? null,
          shippedDexCount: programIds.length,
          ...(idlSummary ? { idlSummary } : {}),
          ...(instructionNameFilter || !decodedInput
            ? { instructionsSummary: filteredIxs.map(summarizeIdlInstruction) }
            : {}),
          ...(includeIdl && idl ? { idl } : {}),
          ...(decoded ? { decoded } : {}),
          ...(rpcError && !loaded ? { warning: rpcError } : {}),
        },
      }
    } catch (err) {
      const safeMessage = redact(err instanceof Error ? err.message : 'IDL decode failed')
      return {
        status: 502,
        body: {
          ok: false,
          error: safeMessage.slice(0, 240),
        },
      }
    }
  },
}

export const endpoint: X402EndpointSpec = idlDecodeEndpoint
export default idlDecodeEndpoint
