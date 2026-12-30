// Native FTL Composer HTTP service (/api/composer/*).
// Powered by Holosol RPC (with Helius failover) and mainnet lp-zap v4.
// Supports greedy/optimistic on-chain research (parallel IDL inflate + ProgramData
// inspection + recent mainnet tx sampling + CPI/PDA/recipe extraction) and
// multi-attempt build+simulate loops. Every builder returns an UNSIGNED transaction
// for the requested payer; nothing here holds keys or signs transactions.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import bs58 from 'bs58'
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
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import { FEE_BPS, FEE_RECIPIENT, LP_ZAP_DECLARED_PROGRAM_ID, composeInstructions } from './compose.ts'
import { ONE_BYTE_TAG_PROGRAMS, programIds, specs, venueOf } from './programs.ts'
import { validPublicKey } from './router.ts'
import {
  buildIntercomposeRecipeTx,
  getIntercomposeCatalog,
  getPrelearnedLearnResponse,
  resolvePrelearnedIdl,
} from './intercompose-recipes.ts'
import type { TokenSummary } from '../../../shared/types.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const idlDir = path.join(here, '..', '..', 'idl')
const SOL_MINT = NATIVE_MINT.toBase58()
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const BPF_LOADER_UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'

export interface ComposerRouterBridge {
  quote: (q: URLSearchParams) => Promise<any>
  buildSwap: (body: any) => Promise<any>
}

export interface ComposerServiceOptions {
  rpcUrl?: string
  fetch?: typeof fetch
  composerProgramId?: string
  router?: ComposerRouterBridge
  hotTokens?: (limit: number) => TokenSummary[]
  onLearn?: (learned: any) => void
  /**
   * Gate for the free /api/composer/* copies of the paid x402 composer routes.
   * Unset means open (library default, used by tests). Production passes one.
   * - token: operator/fleet token; a matching Bearer or x-holosol-fleet-token skips the budget.
   * - freePerMinute: anonymous calls per client IP per minute on heavy routes (0 = none).
   */
  gate?: ComposerGateOptions
}

export interface ComposerGateOptions {
  token?: string
  freePerMinute?: number
  now?: () => number
}

/** Set on in-process requests from paid x402 handlers so they skip the free gate. */
export const COMPOSER_INTERNAL_CALL: unique symbol = Symbol.for('ftl.composer.internal')

const PAID_EQUIVALENT: Record<string, string> = {
  intercompose: '/api/x402/composer/batch',
  learn: '/api/x402/composer/learn',
  research: '/api/x402/composer/learn',
  intent: '/api/x402/composer/intent',
  yolo: '/api/x402/composer/intent',
  tx: '/api/x402/composer/batch',
  diagnose: '/api/x402/composer/diagnose',
  send: '/api/x402/composer/batch',
}

function firstHeader(v: string | string[] | undefined): string {
  return String((Array.isArray(v) ? v[0] : v) ?? '').trim()
}

function gateTokenMatches(presented: string, expected: string): boolean {
  if (!presented || !expected) return false
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest()
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest()
  return crypto.timingSafeEqual(a, b)
}

/** Client IP: Fly's edge header (set by the proxy, not the caller), else the socket. */
function composerClientIp(req: IncomingMessage): string {
  return firstHeader(req.headers['fly-client-ip']) || req.socket?.remoteAddress || 'unknown'
}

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

const CORE_RECOGNIZED_PROGRAMS: Record<string, string> = {
  '11111111111111111111111111111111': 'System Program',
  ComputeBudget111111111111111111111111111111: 'Compute Budget',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'SPL Token',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'Token-2022',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'SPL Memo',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter v6',
  Hbu4EByGc17GxHYyiazxDMvtL6VvKxV4aRsZW95uzfu7: 'Stars War (Last-Bidder-Wins)',
  SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY: 'Sanctum StakePool (toroSOL LST)',
}

const shippedIdlCache = new Map<string, any>()
function loadShippedIdl(programId: string): any | null {
  if (shippedIdlCache.has(programId)) return shippedIdlCache.get(programId)
  const venue = venueOf.get(programId)
  const file = venue ? VENUE_IDL_FILE[venue] : undefined
  if (!file) return null
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(idlDir, file), 'utf8'))
    const cloned = { ...raw, address: programId }
    shippedIdlCache.set(programId, cloned)
    return cloned
  } catch {
    return null
  }
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const anchorDisc = (name: string): Buffer =>
  Buffer.from(crypto.createHash('sha256').update('global:' + name).digest().subarray(0, 8))

function reply(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }).end(JSON.stringify(data))
}

function flattenIdlAccounts(list: any[] = []): any[] {
  const out: any[] = []
  for (const item of list) {
    if (Array.isArray(item?.accounts)) out.push(...flattenIdlAccounts(item.accounts))
    else if (item && typeof item.name === 'string') out.push(item)
  }
  return out
}

function buildNativeInstruction(payer: PublicKey, instruction: string, args: Record<string, any>): TransactionInstruction {
  if (instruction === 'transfer') {
    const to = typeof args.to === 'string' && validPublicKey(args.to) ? new PublicKey(args.to) : payer
    const lamports = BigInt(String(args.lamports ?? '1000'))
    if (lamports < 0n || lamports > 10_000_000_000n) throw new Error('transfer lamports out of bounds')
    return SystemProgram.transfer({ fromPubkey: payer, toPubkey: to, lamports })
  }
  if (instruction === 'createAtaIdempotent') {
    const mintStr = typeof args.mint === 'string' && validPublicKey(args.mint) ? args.mint : SOL_MINT
    const ownerStr = typeof args.owner === 'string' && validPublicKey(args.owner) ? args.owner : payer.toBase58()
    const tokenProgStr = typeof args.tokenProgram === 'string' && validPublicKey(args.tokenProgram)
      ? args.tokenProgram : TOKEN_PROGRAM_ID.toBase58()
    const mint = new PublicKey(mintStr)
    const owner = new PublicKey(ownerStr)
    const tokenProgram = new PublicKey(tokenProgStr)
    const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID)
    return createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, mint, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID)
  }
  if (instruction === 'syncNative') {
    const ata = getAssociatedTokenAddressSync(NATIVE_MINT, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    return createSyncNativeInstruction(ata, TOKEN_PROGRAM_ID)
  }
  if (instruction === 'closeAccount') {
    const ata = getAssociatedTokenAddressSync(NATIVE_MINT, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    return createCloseAccountInstruction(ata, payer, payer, [], TOKEN_PROGRAM_ID)
  }
  if (instruction === 'memo') {
    const note = typeof args.message === 'string' ? args.message.slice(0, 128) : 'ftl-composer-lp-zap-v4'
    return new TransactionInstruction({
      programId: MEMO_PROGRAM_ID,
      keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
      data: Buffer.from(note, 'utf8'),
    })
  }
  throw new Error(`Unsupported native instruction: ${instruction}`)
}

function encodeUnsignedV0(payer: PublicKey, blockhash: string, instructions: TransactionInstruction[], computeUnitLimit = 400_000): { base64: string; bytes: number } {
  const hasBudget = instructions.some(ix => ix.programId.equals(ComputeBudgetProgram.programId))
  const all = hasBudget ? instructions : [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }), ...instructions]
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: all }).compileToV0Message()
  const tx = new VersionedTransaction(message)
  const raw = Buffer.from(tx.serialize())
  return { base64: raw.toString('base64'), bytes: raw.length }
}

function parseSolAmountLamports(raw: string): bigint {
  const m = raw.match(/(\d+(?:\.\d+)?)\s*sol/i)
  if (!m) return 10_000_000n // 0.01 SOL default
  const [whole, frac = ''] = m[1].split('.')
  const padded = (frac + '000000000').slice(0, 9)
  const lamports = BigInt(whole) * 1_000_000_000n + BigInt(padded)
  return lamports > 0n ? lamports : 10_000_000n
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

export function createComposerServiceHandler(options: ComposerServiceOptions) {
  const fetcher = options.fetch ?? fetch
  const composerProgramId = options.composerProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
  const composerPubkey = new PublicKey(composerProgramId)

  // A closed upgradeable program keeps its executable program account, so only
  // its ProgramData account shows whether it can still run. null = unreadable.
  let programLiveCache: { at: number; live: boolean } | null = null
  async function composerProgramLive(): Promise<boolean | null> {
    if (programLiveCache && Date.now() - programLiveCache.at < 60_000) return programLiveCache.live
    try {
      const [programData] = PublicKey.findProgramAddressSync(
        [composerPubkey.toBuffer()],
        new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
      )
      const r = await rpc('getAccountInfo', [programData.toBase58(), { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }])
      if (!r || typeof r !== 'object' || !('value' in r)) return null
      programLiveCache = { at: Date.now(), live: r.value !== null }
      return programLiveCache.live
    } catch {
      return null
    }
  }
  const onchainIdlCache = new Map<string, { at: number; idl: any | null }>()

  const recognizedPrograms: Record<string, string> = {
    ...CORE_RECOGNIZED_PROGRAMS,
    [composerProgramId]: `FTL lp-zap v4 (Atomic Composer · ${Number(FEE_BPS)} bp)`,
  }
  for (const [program, venue] of venueOf.entries()) {
    recognizedPrograms[program] = venue
  }

  let blockhashCache: { at: number; blockhash: string; lastValidBlockHeight: number } | null = null

  async function rpc(method: string, params: unknown[]): Promise<any> {
    if (!options.rpcUrl) throw new Error('Solana RPC not configured')
    let lastStatus = 0
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetcher(options.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      })
      if (r.ok) {
        const j = await r.json() as any
        if (j?.error) throw new Error(typeof j.error?.message === 'string' ? j.error.message : 'RPC error')
        return j?.result
      }
      lastStatus = r.status
      await r.body?.cancel().catch(() => {})
      if (attempt === 0 && (r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504)) {
        await new Promise<void>(resolve => setTimeout(resolve, 250))
        continue
      }
      throw new Error(`RPC HTTP ${r.status}`)
    }
    throw new Error(`RPC HTTP ${lastStatus}`)
  }

  async function getFreshBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number; builtAt: number; builtAtMs: number; expiresAtMs: number }> {
    const now = Date.now()
    if (blockhashCache && now - blockhashCache.at < 3_000) {
      return {
        blockhash: blockhashCache.blockhash,
        lastValidBlockHeight: blockhashCache.lastValidBlockHeight,
        builtAt: now,
        builtAtMs: now,
        expiresAtMs: now + 60_000,
      }
    }
    const res = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
    const value = res?.value ?? res
    if (!value?.blockhash) throw new Error('Could not fetch recent blockhash')
    const fetchedAt = Date.now()
    blockhashCache = {
      at: fetchedAt,
      blockhash: String(value.blockhash),
      lastValidBlockHeight: Number(value.lastValidBlockHeight ?? 0),
    }
    return {
      blockhash: blockhashCache.blockhash,
      lastValidBlockHeight: blockhashCache.lastValidBlockHeight,
      builtAt: fetchedAt,
      builtAtMs: fetchedAt,
      expiresAtMs: fetchedAt + 60_000,
    }
  }

  async function simulateTx(txBase64: string): Promise<{ ok: boolean; err: unknown; logs: string[]; unitsConsumed: number | null; fee: number }> {
    const res = await rpc('simulateTransaction', [txBase64, {
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'confirmed',
    }])
    const value = res?.value ?? {}
    return {
      ok: value.err === null,
      err: value.err ?? null,
      logs: Array.isArray(value.logs) ? value.logs.map(String) : [],
      unitsConsumed: typeof value.unitsConsumed === 'number' ? value.unitsConsumed : null,
      fee: 5000,
    }
  }

  async function inspectProgramAccount(programId: string): Promise<Record<string, unknown>> {
    try {
      const info = await rpc('getAccountInfo', [programId, { encoding: 'base64', commitment: 'confirmed' }])
      const val = info?.value
      if (!val) return { exists: false }
      const out: Record<string, unknown> = {
        exists: true,
        executable: !!val.executable,
        owner: val.owner ?? null,
        lamports: val.lamports ?? 0,
        recognizedAs: recognizedPrograms[programId] ?? null,
      }
      if (val.owner === BPF_LOADER_UPGRADEABLE && typeof val.data?.[0] === 'string') {
        const raw = Buffer.from(val.data[0], 'base64')
        if (raw.length >= 36 && raw.readUInt32LE(0) === 2) {
          const pd = bs58.encode(raw.subarray(4, 36))
          out.programData = pd
          const pdInfo = await rpc('getAccountInfo', [pd, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 45 } }])
          const pdVal = pdInfo?.value
          if (pdVal && typeof pdVal.data?.[0] === 'string') {
            const pdRaw = Buffer.from(pdVal.data[0], 'base64')
            if (pdRaw.length >= 13 && pdRaw.readUInt32LE(0) === 3) {
              out.lastDeploySlot = Number(pdRaw.readBigUInt64LE(4))
              const hasAuth = pdRaw[12] === 1
              out.upgradeAuthority = hasAuth && pdRaw.length >= 45 ? bs58.encode(pdRaw.subarray(13, 45)) : null
              out.dataSpace = pdVal.space ?? null
            }
          }
        }
      }
      return out
    } catch {
      return { exists: null }
    }
  }

  const BUILTIN_LP_ZAP_IDL = {
    address: composerProgramId,
    metadata: {
      name: 'lp_zap',
      version: '4.0.0',
      spec: '0.1.0',
      description: 'Non-custodial atomic Solana LP & multi-hop instruction composer (1 bp fee).',
      source: 'shipped',
    },
    instructions: [
      {
        name: 'compose',
        discriminator: [0],
        docs: [
          'Atomically executes up to 8 CPI steps in one transaction, patching downstream amounts from real observed SPL/Token-2022 balance deltas and charging a 1 bp (0.01%) fee to the fee recipient.',
        ],
        accounts: [
          { name: 'payer', signer: true, writable: true },
          { name: 'fee_recipient', address: FEE_RECIPIENT.toBase58(), signer: false, writable: false },
        ],
        args: [
          { name: 'steps', type: 'bytes' },
          { name: 'patches', type: 'bytes' },
        ],
      },
    ],
    constants: [
      { name: 'FEE_BPS', type: 'u64', value: String(FEE_BPS) },
      { name: 'FEE_RECIPIENT', type: 'pubkey', value: FEE_RECIPIENT.toBase58() },
      { name: 'MAX_STEPS', type: 'u8', value: '8' },
    ],
  }

  async function fetchIdl(programId: string): Promise<any | null> {
    if (programId === composerProgramId) return BUILTIN_LP_ZAP_IDL
    const shipped = loadShippedIdl(programId)
    if (shipped) return shipped
    const prelearned = resolvePrelearnedIdl(programId)
    if (prelearned) return prelearned
    const cached = onchainIdlCache.get(programId)
    const ttlMs = cached?.idl ? 6 * 60 * 60_000 : 10 * 60_000
    if (cached && Date.now() - cached.at < ttlMs) return cached.idl
    try {
      const pid = new PublicKey(programId)
      const [base] = PublicKey.findProgramAddressSync([], pid)
      const idlAddr = await PublicKey.createWithSeed(base, 'anchor:idl', pid)
      const info = await rpc('getAccountInfo', [idlAddr.toBase58(), { encoding: 'base64', commitment: 'confirmed' }])
      const b64 = info?.value?.data?.[0]
      if (typeof b64 !== 'string') {
        onchainIdlCache.set(programId, { at: Date.now(), idl: null })
        return null
      }
      const raw = Buffer.from(b64, 'base64')
      if (raw.length < 45) {
        onchainIdlCache.set(programId, { at: Date.now(), idl: null })
        return null
      }
      const len = raw.readUInt32LE(40)
      const compressed = raw.subarray(44, 44 + len)
      const idl = JSON.parse(zlib.inflateSync(compressed).toString('utf8'))
      idl.address = idl.address ?? programId
      onchainIdlCache.set(programId, { at: Date.now(), idl })
      return idl
    } catch {
      onchainIdlCache.set(programId, { at: Date.now(), idl: null })
      return null
    }
  }

  // Greedy & optimistic on-chain research: runs IDL lookup, ProgramData ELF inspection,
  // and parallel getSignaturesForAddress + getTransaction sampling simultaneously.
  async function greedyLearnProgram(programId: string, limit = 10): Promise<any> {
    const started = Date.now()
    const capped = Math.max(1, Math.min(20, limit))
    const [idlResult, progResult, sigsResult] = await Promise.allSettled([
      fetchIdl(programId),
      inspectProgramAccount(programId),
      rpc('getSignaturesForAddress', [programId, { limit: capped, commitment: 'confirmed' }]),
    ])
    const publishedIdl = idlResult.status === 'fulfilled' ? idlResult.value : null
    const programMeta = progResult.status === 'fulfilled' ? progResult.value : { exists: null }
    const rawSigs: any[] = sigsResult.status === 'fulfilled' && Array.isArray(sigsResult.value) ? sigsResult.value : []
    const okSigs = rawSigs.filter((s: any) => s && !s.err).slice(0, Math.min(10, capped))

    // Known discriminator -> instruction name lookup from published IDL or shipped specs
    const knownNames = new Map<string, string>([
      ['e445a52e51cb9a1d', 'anchor_self_cpi_event'],
    ])
    for (const ix of publishedIdl?.instructions ?? []) {
      const discHex = Array.isArray(ix.discriminator)
        ? Buffer.from(ix.discriminator).toString('hex')
        : anchorDisc(ix.name).toString('hex')
      knownNames.set(discHex, ix.name)
    }
    const shippedSpecs = specs.get(programId)
    if (shippedSpecs) {
      for (const [discHex, spec] of shippedSpecs.entries()) knownNames.set(discHex, spec.name)
    }

    const txs = await mapConcurrent(okSigs, 4, async item => {
      try {
        const tx = await rpc('getTransaction', [item.signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }])
        return { signature: item.signature, slot: item.slot ?? tx?.slot ?? null, tx }
      } catch {
        return { signature: item.signature, slot: item.slot ?? null, tx: null }
      }
    })

    const byDisc = new Map<string, {
      disc: number[]
      accounts: Map<number, { signer: boolean; writable: boolean; seen: Map<string, number> }>
      argsHex: Set<string>
      sigs: string[]
      cpiCallees: Set<string>
      mints: Set<string>
      count: number
    }>()
    const allCpiCallees = new Set<string>()
    const allMints = new Set<string>()
    let sampledTxs = 0

    for (const { signature, tx } of txs) {
      const msg = tx?.transaction?.message
      const meta = tx?.meta
      if (!msg || !Array.isArray(msg.accountKeys)) continue
      sampledTxs++
      const keys: string[] = [
        ...msg.accountKeys,
        ...(meta?.loadedAddresses?.writable ?? []),
        ...(meta?.loadedAddresses?.readonly ?? []),
      ]
      const header = msg.header ?? { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 }
      const isSigner = (idx: number) => idx < header.numRequiredSignatures
      const isWritable = (idx: number) => idx < header.numRequiredSignatures
        ? idx < header.numRequiredSignatures - header.numReadonlySignedAccounts
        : idx < msg.accountKeys.length
          ? idx < msg.accountKeys.length - header.numReadonlyUnsignedAccounts
          : idx < msg.accountKeys.length + (meta?.loadedAddresses?.writable?.length ?? 0)
      const txMints = [...new Set<string>([
        ...(meta?.preTokenBalances ?? []).map((b: any) => b?.mint).filter(Boolean),
        ...(meta?.postTokenBalances ?? []).map((b: any) => b?.mint).filter(Boolean),
      ])]
      for (const m of txMints) allMints.add(m)

      const innerByTop = new Map<number, any[]>()
      for (const g of meta?.innerInstructions ?? []) {
        innerByTop.set(g.index, g.instructions ?? [])
      }
      const processIx = (ix: any, topIndex: number | null) => {
        if (keys[ix.programIdIndex] !== programId || typeof ix.data !== 'string') return
        let raw: Uint8Array
        try { raw = bs58.decode(ix.data) } catch { return }
        if (!raw.length) return
        const discLen = ONE_BYTE_TAG_PROGRAMS.has(programId) || raw.length < 8 ? 1 : 8
        const discBytes = [...raw.subarray(0, discLen)]
        const discHex = Buffer.from(discBytes).toString('hex')
        let entry = byDisc.get(discHex)
        if (!entry) {
          entry = { disc: discBytes, accounts: new Map(), argsHex: new Set(), sigs: [], cpiCallees: new Set(), mints: new Set(), count: 0 }
          byDisc.set(discHex, entry)
        }
        entry.count++
        if (entry.sigs.length < 3 && !entry.sigs.includes(signature)) entry.sigs.push(signature)
        const argsTail = Buffer.from(raw.subarray(discLen)).toString('hex')
        if (entry.argsHex.size < 3) entry.argsHex.add(argsTail)
        for (const m of txMints.slice(0, 4)) entry.mints.add(m)
        if (topIndex !== null) {
          for (const inner of innerByTop.get(topIndex) ?? []) {
            const callee = keys[inner.programIdIndex]
            if (callee && callee !== programId) {
              entry.cpiCallees.add(callee)
              allCpiCallees.add(callee)
            }
          }
        }
        const accts: number[] = Array.isArray(ix.accounts) ? ix.accounts : []
        accts.forEach((ki, pos) => {
          const addr = keys[ki]
          if (!addr) return
          let slot = entry!.accounts.get(pos)
          if (!slot) { slot = { signer: false, writable: false, seen: new Map() }; entry!.accounts.set(pos, slot) }
          if (isSigner(ki)) slot.signer = true
          if (isWritable(ki)) slot.writable = true
          slot.seen.set(addr, (slot.seen.get(addr) ?? 0) + 1)
        })
      }

      ;(msg.instructions ?? []).forEach((ix: any, i: number) => processIx(ix, i))
      for (const g of meta?.innerInstructions ?? []) {
        for (const ix of g.instructions ?? []) processIx(ix, null)
      }
    }

    const sortedEntries = [...byDisc.entries()].sort((a, b) => b[1].count - a[1].count)
    const instructions = sortedEntries.map(([discHex, entry], idx) => {
      const name = knownNames.get(discHex) ?? `ix_${idx}_${discHex.slice(0, 8)}`
      return {
        name,
        nameSource: knownNames.has(discHex) ? 'idl' : 'discriminator',
        discriminator: entry.disc,
        accounts: [...entry.accounts.entries()].sort((a, b) => a[0] - b[0]).map(([pos, slot]) => {
          const constant = slot.seen.size === 1 && entry.count >= 2 ? [...slot.seen.keys()][0] : undefined
          const mostCommon = [...slot.seen.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
          return {
            name: `acct_${pos}`,
            signer: slot.signer,
            writable: slot.writable,
            ...(constant ? { address: constant } : {}),
            ...(mostCommon && !constant ? { evidence: `observed ${slot.seen.get(mostCommon)}/${entry.count}x: ${mostCommon}` } : {}),
          }
        }),
        argsHex: [...entry.argsHex],
        observedIn: entry.count,
        exampleSignatures: entry.sigs,
        cpiCallees: [...entry.cpiCallees].map(p => ({ program: p, name: recognizedPrograms[p] ?? null })),
        mints: [...entry.mints],
      }
    })

    // Build greedy ready-to-simulate atomic recipes from top callable learned instructions + live mints
    const callableIxs = instructions.filter(ix => ix.name !== 'anchor_self_cpi_event')
    const recipes: any[] = callableIxs.slice(0, 3).map(ix => ({
      title: `Replay ${ix.name} (${ix.observedIn}x live)`,
      programId,
      instruction: ix.name,
      argsHex: ix.argsHex[0] ?? '',
      accounts: Object.fromEntries(ix.accounts.filter((a: any) => a.address).map((a: any) => [a.name, a.address])),
      composeViaLpZap: composerProgramId,
    }))
    const nonSolMint = [...allMints].find(m => m !== SOL_MINT)
    if (nonSolMint) {
      recipes.push({
        title: `Atomic 0.01 SOL -> ${nonSolMint.slice(0, 6)}... via lp-zap v4`,
        intent: `buy 0.01 SOL of ${nonSolMint}`,
        composeViaLpZap: composerProgramId,
      })
    }

    const learned = {
      address: programId,
      recognizedAs: recognizedPrograms[programId] ?? null,
      program: programMeta,
      hasPublishedIdl: !!publishedIdl,
      idlInstructionCount: publishedIdl?.instructions?.length ?? 0,
      cached: false,
      instructions,
      cpiCallees: [...allCpiCallees].map(p => ({ program: p, name: recognizedPrograms[p] ?? null })),
      mintsObserved: [...allMints].slice(0, 12),
      recipes,
      evidence: {
        signaturesFound: rawSigs.length,
        signaturesSampled: sampledTxs,
        instructionsLearned: instructions.length,
        elapsedMs: Date.now() - started,
        source: 'holosol-greedy-research',
      },
      howToUse: 'Greedy on-chain research: parallel IDL inflate, ProgramData inspection, live tx sampling, CPI graph, and atomic lp-zap recipes via Holosol RPC.',
    }
    try { options.onLearn?.(learned) } catch {}
    return learned
  }

  function buildStepInstruction(payer: PublicKey, step: Record<string, any>, idl?: any): TransactionInstruction {
    if (!isObj(step)) throw new Error('Instruction step must be an object')
    const programId = String(step.programId ?? '')
    const instruction = String(step.instruction ?? '')
    if (step.args !== undefined && !isObj(step.args)) throw new Error('step.args must be an object')
    const args = isObj(step.args) ? step.args : {}
    if (step.accounts !== undefined && !isObj(step.accounts)) throw new Error('step.accounts must be an object')
    if (step.keys !== undefined && !Array.isArray(step.keys)) throw new Error('step.keys must be an array')
    if (step.extraAccounts !== undefined && !Array.isArray(step.extraAccounts)) throw new Error('step.extraAccounts must be an array')
    if (step.data !== undefined && typeof step.data !== 'string') throw new Error('step.data must be a string')
    if (step.dataBase64 !== undefined) {
      if (typeof step.dataBase64 !== 'string' || step.dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(step.dataBase64)) {
        throw new Error('step.dataBase64 must be valid base64')
      }
    }
    if (step.argsHex !== undefined && (typeof step.argsHex !== 'string' || !/^([0-9a-f]{2})*$/i.test(step.argsHex))) {
      throw new Error('step.argsHex must be even-length hex')
    }
    if (programId === 'native') return buildNativeInstruction(payer, instruction, args)
    if (!validPublicKey(programId)) throw new Error('Invalid programId')
    const pid = new PublicKey(programId)
    const accountsMap = isObj(step.accounts) ? step.accounts : {}
    for (const [k, v] of Object.entries(accountsMap)) {
      if (typeof v !== 'string' || !validPublicKey(v)) throw new Error(`Invalid account pubkey for ${k}`)
    }
    const idlIx = (idl?.instructions ?? []).find((x: any) => x.name === instruction)
    const keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[] = []
    if (idlIx) {
      for (const acc of flattenIdlAccounts(idlIx.accounts)) {
        const rawAddr = accountsMap[acc.name] ?? acc.address ?? (acc.signer ? payer.toBase58() : undefined)
        if (!rawAddr || !validPublicKey(rawAddr)) throw new Error(`Missing account ${acc.name}`)
        keys.push({ pubkey: new PublicKey(rawAddr), isSigner: !!acc.signer, isWritable: !!(acc.writable ?? acc.isMut) })
      }
    } else {
      for (const [, addr] of Object.entries(accountsMap)) {
        keys.push({ pubkey: new PublicKey(addr as string), isSigner: addr === payer.toBase58(), isWritable: true })
      }
    }
    for (const list of [step.keys, step.extraAccounts]) {
      if (!Array.isArray(list)) continue
      for (const extra of list) {
        if (!isObj(extra) || typeof extra.pubkey !== 'string' || !validPublicKey(extra.pubkey)) {
          throw new Error('Every account meta in keys/extraAccounts must have a valid base58 pubkey')
        }
        keys.push({
          pubkey: new PublicKey(extra.pubkey),
          isSigner: extra.signer === true || extra.isSigner === true,
          isWritable: extra.writable === true || extra.isWritable === true,
        })
      }
    }
    if (typeof step.dataBase64 === 'string') {
      return new TransactionInstruction({ programId: pid, keys, data: Buffer.from(step.dataBase64, 'base64') })
    }
    if (typeof step.data === 'string') {
      return new TransactionInstruction({ programId: pid, keys, data: Buffer.from(step.data, 'utf8') })
    }
    const disc = Array.isArray(idlIx?.discriminator) ? Buffer.from(idlIx.discriminator) : anchorDisc(instruction)
    const argsBytes = typeof step.argsHex === 'string' ? Buffer.from(step.argsHex, 'hex') : Buffer.alloc(0)
    return new TransactionInstruction({ programId: pid, keys, data: Buffer.concat([disc, argsBytes]) })
  }

  function parseComputeUnitLimit(raw: unknown, fallback: number): number {
    if (raw === undefined || raw === null) return fallback
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1_400_000) {
      throw new Error('computeUnitLimit must be an integer between 1 and 1400000')
    }
    return raw
  }

  async function buildAtomicWrapPlan(payer: PublicKey, lamports: bigint, atomicViaLpZap: boolean) {
    const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    const createAtaIx = createAssociatedTokenAccountIdempotentInstruction(payer, wsolAta, payer, NATIVE_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    const transferIx = SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports })
    const syncIx = createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID)
    const fresh = await getFreshBlockhash()
    let ixs: TransactionInstruction[]
    if (atomicViaLpZap) {
      const composeIx = composeInstructions({
        programId: composerPubkey,
        payer,
        steps: [
          { instruction: transferIx },
          { instruction: syncIx },
        ],
        checks: [{ watch: wsolAta, kind: 'min', bound: lamports }],
      })
      ixs = [createAtaIx, composeIx]
    } else {
      ixs = [createAtaIx, transferIx, syncIx]
    }
    const built = encodeUnsignedV0(payer, fresh.blockhash, ixs, 400_000)
    const simulation = await simulateTx(built.base64)
    return {
      summary: atomicViaLpZap
        ? `Atomic lp-zap wrap ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL -> wSOL (verified delta check)`
        : `Wrap ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL into wSOL`,
      why: atomicViaLpZap
        ? `CPIs System transfer + SyncNative inside mainnet lp-zap (${composerProgramId.slice(0, 8)}..., ${Number(FEE_BPS)} bp on fee'd hops) and enforces on-chain wSOL delta >= ${lamports}.`
        : 'Idempotently creates wSOL ATA, transfers SOL, and syncs native balance.',
      verdict: simulation.ok ? 'simulated' : 'simulation-failed',
      confidence: simulation.ok ? 1 : 0,
      transaction: built.base64,
      blockhash: fresh.blockhash,
      lastValidBlockHeight: fresh.lastValidBlockHeight,
      builtAt: fresh.builtAt,
      builtAtMs: fresh.builtAtMs,
      expiresAtMs: fresh.expiresAtMs,
      bytes: built.bytes,
      signers: [payer.toBase58()],
      composerProgramId,
      composerFeeBps: Number(FEE_BPS),
      composerFeeRecipient: FEE_RECIPIENT.toBase58(),
      simulation,
      instructions: [
        { programId: 'native', instruction: 'createAtaIdempotent', args: { mint: SOL_MINT }, accounts: {} },
        { programId: 'native', instruction: 'transfer', args: { to: wsolAta.toBase58(), lamports: lamports.toString() }, accounts: {} },
        { programId: 'native', instruction: 'syncNative', args: {}, accounts: {} },
      ],
    }
  }

  async function handleIntent(body: Record<string, any>) {
    const intent = typeof body.intent === 'string' ? body.intent.trim() : ''
    const payerStr = typeof body.payer === 'string' ? body.payer.trim() : ''
    if (!intent) return { status: 400, data: { error: 'intent is required' } }
    if (!validPublicKey(payerStr)) return { status: 400, data: { error: 'payer must be a valid base58 Solana public key' } }
    const payer = new PublicKey(payerStr)
    const plans: any[] = []
    const lower = intent.toLowerCase()
    const pubkeys = [...intent.matchAll(/[1-9A-HJ-NP-Za-km-z]{32,44}/g)].map(m => m[0]).filter(validPublicKey)

    // 1. Greedy swap / buy / zap intent via live DirectSolanaRouter (1-hop & 2-hop atomic lp-zap)
    const isExplicitSwapOrZap = /\b(buy|swap)\b/.test(lower) || (/(?<!lp-)\bzap\b/.test(lower) && !/\bwrap\b/.test(lower))
    if (isExplicitSwapOrZap && options.router) {
      const targetMint = pubkeys.find(k => k !== SOL_MINT && k !== payerStr)
        ?? options.hotTokens?.(5).find(t => t.address && t.address !== SOL_MINT)?.address
      if (targetMint) {
        const lamports = parseSolAmountLamports(intent)
        try {
          const q = new URLSearchParams({
            inputMint: SOL_MINT,
            outputMint: targetMint,
            amount: lamports.toString(),
            slippageBps: '100',
            swapMode: 'ExactIn',
            transactionVersion: '0',
          })
          const routeWithTimeout = async () => {
            const quote = await options.router!.quote(q)
            const built = await options.router!.buildSwap({
              userPublicKey: payerStr,
              quoteResponse: quote,
              wrapAndUnwrapSol: true,
              transactionVersion: '0',
            })
            return { quote, built }
          }
          const { quote, built } = await Promise.race([
            routeWithTimeout(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Direct swap quote timed out; falling back to atomic lp-zap plan')), 6_000)),
          ])
          const now = Date.now()
          const simulation = await simulateTx(built.swapTransaction)
          plans.push({
            summary: `${built.composed ? 'Atomic lp-zap ' : ''}Swap ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL -> ${targetMint.slice(0, 6)}...`,
            why: built.composed
              ? `2-hop atomic route composed via mainnet lp-zap (${composerProgramId}, ${Number(FEE_BPS)} bp/hop).`
              : `Direct on-chain pool route (${quote.routePlan?.[0]?.swapInfo?.label ?? 'FTL direct router'}).`,
            verdict: simulation.ok ? 'simulated' : 'simulation-failed',
            confidence: simulation.ok ? 1 : 0,
            transaction: built.swapTransaction,
            lastValidBlockHeight: built.lastValidBlockHeight,
            builtAt: now,
            builtAtMs: now,
            expiresAtMs: now + 60_000,
            signers: [payerStr],
            composerProgramId: built.composed ? composerProgramId : undefined,
            composerFeeBps: built.composed ? Number(FEE_BPS) : 0,
            quote,
            simulation,
          })
        } catch (err) {
          plans.push({
            summary: `Direct swap SOL -> ${targetMint.slice(0, 6)}...`,
            verdict: 'unbuildable',
            detail: err instanceof Error ? err.message : 'No direct pool route available yet for this mint',
          })
        }
      }
    }

    // 2. Unwrap wSOL
    if (/\bunwrap\b/.test(lower)) {
      const fresh = await getFreshBlockhash()
      const ix = buildNativeInstruction(payer, 'closeAccount', {})
      const built = encodeUnsignedV0(payer, fresh.blockhash, [ix], 200_000)
      const simulation = await simulateTx(built.base64)
      plans.push({
        summary: 'Unwrap wSOL back to native SOL',
        why: 'Closes the payer wSOL associated token account and reclaims lamports.',
        verdict: simulation.ok ? 'simulated' : 'simulation-failed',
        confidence: simulation.ok ? 1 : 0,
        transaction: built.base64,
        ...fresh,
        bytes: built.bytes,
        signers: [payerStr],
        simulation,
        instructions: [{ programId: 'native', instruction: 'closeAccount', args: {}, accounts: {} }],
      })
    }

    // 3. Create ATA
    if (/\b(create|ata|token account)\b/.test(lower) && !/\bwrap\b/.test(lower)) {
      const mint = pubkeys.find(k => k !== payerStr) ?? SOL_MINT
      const fresh = await getFreshBlockhash()
      const ix = buildNativeInstruction(payer, 'createAtaIdempotent', { mint })
      const built = encodeUnsignedV0(payer, fresh.blockhash, [ix], 200_000)
      const simulation = await simulateTx(built.base64)
      plans.push({
        summary: `Create token account (ATA) for ${mint.slice(0, 6)}...`,
        why: 'Idempotent SPL Associated Token Account creation.',
        verdict: simulation.ok ? 'simulated' : 'simulation-failed',
        confidence: simulation.ok ? 1 : 0,
        transaction: built.base64,
        ...fresh,
        bytes: built.bytes,
        signers: [payerStr],
        simulation,
        instructions: [{ programId: 'native', instruction: 'createAtaIdempotent', args: { mint }, accounts: {} }],
      })
    }

    // 4. Send / Transfer SOL
    if (/\b(send|transfer)\b/.test(lower)) {
      const to = pubkeys.find(k => k !== payerStr) ?? payerStr
      const lamports = parseSolAmountLamports(intent)
      const fresh = await getFreshBlockhash()
      const ix = buildNativeInstruction(payer, 'transfer', { to, lamports: lamports.toString() })
      const built = encodeUnsignedV0(payer, fresh.blockhash, [ix], 200_000)
      const simulation = await simulateTx(built.base64)
      plans.push({
        summary: `Transfer ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL to ${to.slice(0, 6)}...`,
        why: 'Direct SystemProgram transfer simulated on live mainnet state.',
        verdict: simulation.ok ? 'simulated' : 'simulation-failed',
        confidence: simulation.ok ? 1 : 0,
        transaction: built.base64,
        ...fresh,
        bytes: built.bytes,
        signers: [payerStr],
        simulation,
        instructions: [{ programId: 'native', instruction: 'transfer', args: { to, lamports: lamports.toString() }, accounts: {} }],
      })
    }

    // 5. Optimistic atomic lp-zap compose plan (always provides a verified mainnet simulation)
    if (/\b(wrap|wsol|atomic|compose|lp-zap|zap)\b/.test(lower) || plans.length === 0 || !plans.some(p => p.verdict === 'simulated')) {
      const lamports = parseSolAmountLamports(intent)
      const atomicPlan = await buildAtomicWrapPlan(payer, lamports, true)
      plans.unshift(atomicPlan)
    }

    // Rank simulated plans first
    plans.sort((a, b) => (b.verdict === 'simulated' ? 1 : 0) - (a.verdict === 'simulated' ? 1 : 0))
    const maxPlans = Math.max(1, Math.min(8, Number(body.maxPlans ?? 3)))
    return {
      status: 200,
      data: {
        intent,
        payer: payerStr,
        composerProgramId,
        composerFeeBps: Number(FEE_BPS),
        programsConsidered: programIds.length,
        plans: plans.slice(0, maxPlans),
        ranking: 'Ranked optimistically by live mainnet simulateTransaction via Holosol RPC.',
      },
    }
  }

  const freeBuckets = new Map<string, { start: number; count: number }>()

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, rawBody: string): Promise<boolean> {
    if (!url.pathname.startsWith('/api/composer')) return false
    const subPath = url.pathname.slice('/api/composer'.length) || '/'
    const parts = subPath.split('/').filter(Boolean)

    const heavy =
      (req.method === 'POST' && parts[0] === 'intercompose') ||
      ((req.method === 'GET' || req.method === 'POST') && (parts[0] === 'learn' || parts[0] === 'research')) ||
      (req.method === 'POST' && ['intent', 'yolo', 'tx', 'diagnose', 'send', 'research'].includes(parts[0] ?? ''))
    if (heavy && options.gate && !(req as any)[COMPOSER_INTERNAL_CALL]) {
      const gate = options.gate
      const auth = firstHeader(req.headers.authorization)
      const presented = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : firstHeader(req.headers['x-holosol-fleet-token'])
      if (!gateTokenMatches(presented, (gate.token ?? '').trim())) {
        const limit = Math.max(0, Math.floor(gate.freePerMinute ?? 0))
        const now = (gate.now ?? Date.now)()
        const ip = composerClientIp(req)
        const bucket = freeBuckets.get(ip)
        const windowStart = bucket && now - bucket.start < 60_000 ? bucket.start : now
        const used = bucket && windowStart === bucket.start ? bucket.count : 0
        if (used >= limit) {
          const retryAfter = Math.max(1, Math.ceil((windowStart + 60_000 - now) / 1000))
          res.writeHead(402, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'retry-after': String(retryAfter),
          }).end(JSON.stringify({
            ok: false,
            code: 'free_quota_exhausted',
            error: 'Free composer quota used up. Use the paid x402 route.',
            paidRoute: PAID_EQUIVALENT[parts[0] ?? ''] ?? '/api/x402/composer/intent',
            retryAfterSeconds: retryAfter,
          }))
          return true
        }
        freeBuckets.set(ip, { start: windowStart, count: used + 1 })
        if (freeBuckets.size > 50_000) {
          for (const [k, v] of freeBuckets) if (now - v.start >= 60_000) freeBuckets.delete(k)
        }
      }
    }

    try {
      if (req.method === 'GET' && (subPath === '/' || subPath === '/health')) {
        const programLive = await composerProgramLive()
        reply(res, 200, {
          ok: programLive !== false,
          programLive,
          version: '4.1.0',
          programId: composerProgramId,
          feeBps: Number(FEE_BPS),
          feeRecipient: FEE_RECIPIENT.toBase58(),
          indexedPrograms: programIds.length,
          recognizedPrograms,
          note: 'FTL Composer · Greedy Research · Holosol RPC · lp-zap v4 (1 bp)',
        })
        return true
      }

      if (req.method === 'GET' && parts[0] === 'idl' && parts[1]) {
        const programId = decodeURIComponent(parts[1])
        if (!validPublicKey(programId)) { reply(res, 400, { error: 'Invalid program id' }); return true }
        const idl = await fetchIdl(programId)
        if (!idl) { reply(res, 404, { error: 'No published IDL found for this program' }); return true }
        if (parts[2] === 'requirements' && parts[3]) {
          const ixName = decodeURIComponent(parts[3])
          const ix = (idl.instructions ?? []).find((x: any) => x.name === ixName)
          if (!ix) { reply(res, 404, { error: `Instruction ${ixName} not found in IDL` }); return true }
          const autoFilled: string[] = []
          const derived: string[] = []
          const mustProvide: any[] = []
          for (const acc of flattenIdlAccounts(ix.accounts)) {
            if (acc.address) autoFilled.push(acc.name)
            else if (acc.pda) derived.push(acc.name)
            else mustProvide.push({ name: acc.name, signer: !!acc.signer, writable: !!(acc.writable ?? acc.isMut), optional: !!acc.optional })
          }
          reply(res, 200, { programId, instruction: ix.name, accounts: { autoFilled, derived, mustProvide }, args: ix.args ?? [] })
          return true
        }
        reply(res, 200, idl)
        return true
      }

      if (req.method === 'GET' && parts[0] === 'intercompose' && !parts[1]) {
        const catalog = getIntercomposeCatalog({
          category: url.searchParams.get('category') ?? undefined,
          programId: url.searchParams.get('programId') ?? undefined,
          recipeId: url.searchParams.get('recipeId') ?? undefined,
        })
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=30, stale-while-revalidate=60',
          'access-control-allow-origin': '*',
        }).end(JSON.stringify(catalog))
        return true
      }

      if (req.method === 'POST' && parts[0] === 'intercompose' && !parts[1]) {
        let body: any = {}
        if (rawBody) {
          try { body = JSON.parse(rawBody) } catch { reply(res, 400, { ok: false, error: 'Invalid JSON body' }); return true }
        }
        try {
          const built = await buildIntercomposeRecipeTx(body, {
            rpcUrl: options.rpcUrl,
            fetch: fetcher,
          })
          reply(res, 200, built)
        } catch (err) {
          reply(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Intercompose build failed' })
        }
        return true
      }

      // Greedy on-chain learner: supports BOTH GET and POST /learn/:program (plus /research/:program)
      if ((req.method === 'GET' || req.method === 'POST') && (parts[0] === 'learn' || parts[0] === 'research') && parts[1]) {
        const programId = decodeURIComponent(parts[1])
        if (!validPublicKey(programId)) { reply(res, 400, { error: 'Invalid program id' }); return true }
        let bodyLimit: number | undefined
        if (req.method === 'POST' && rawBody) {
          try { const j = JSON.parse(rawBody); if (Number.isFinite(Number(j?.limit))) bodyLimit = Number(j.limit) } catch {}
        }
        const limit = bodyLimit ?? Number(url.searchParams.get('limit') ?? url.searchParams.get('signatures') ?? 10)
        const learned = await greedyLearnProgram(programId, Number.isFinite(limit) ? limit : 10)
        const prelearned = getPrelearnedLearnResponse(programId)
        if (prelearned) {
          const mergedRecipes = [
            ...(Array.isArray(learned.recipes) ? learned.recipes : []),
            ...(Array.isArray(prelearned.recipes) ? prelearned.recipes : []),
          ]
          reply(res, 200, {
            ...prelearned,
            ...learned,
            recognizedAs: learned.recognizedAs ?? prelearned.recognizedAs,
            recipes: mergedRecipes,
            prelearned,
          })
        } else {
          reply(res, 200, learned)
        }
        return true
      }

      if (req.method === 'GET' && parts[0] === 'recipes' && parts[1]) {
        const programId = decodeURIComponent(parts[1])
        if (!validPublicKey(programId)) { reply(res, 400, { error: 'Invalid program id' }); return true }
        const idl = await fetchIdl(programId)
        const derivable: Record<string, any> = {}
        for (const ix of idl?.instructions ?? []) {
          for (const acc of flattenIdlAccounts(ix.accounts)) {
            if (acc.pda && !derivable[acc.name]) {
              derivable[acc.name] = {
                account: acc.name,
                needs_accounts: [],
                needs_args: [],
                program: programId,
                seeds: (acc.pda.seeds ?? []).map((s: any) => s.kind === 'const' ? Buffer.from(s.value ?? []).toString('utf8') : String(s.path ?? s.kind ?? 'seed')),
                seen_on: [ix.name],
              }
            }
          }
        }
        reply(res, 200, { programId, name: idl?.metadata?.name ?? idl?.name ?? recognizedPrograms[programId] ?? null, derivable, queryable: [] })
        return true
      }

      if (req.method === 'POST') {
        let body: Record<string, any>
        try {
          const parsed = JSON.parse(rawBody || '{}')
          if (!isObj(parsed)) { reply(res, 400, { error: 'Invalid JSON body' }); return true }
          body = parsed
        } catch { reply(res, 400, { error: 'Invalid JSON body' }); return true }

        if (subPath === '/research') {
          const target = typeof body.programId === 'string' ? body.programId.trim() : typeof body.target === 'string' ? body.target.trim() : ''
          if (!validPublicKey(target)) { reply(res, 400, { error: 'Valid base58 programId or target is required' }); return true }
          reply(res, 200, await greedyLearnProgram(target, Number(body.limit ?? 10)))
          return true
        }

        if (subPath === '/intent' || subPath === '/yolo') {
          const started = Date.now()
          const result = await handleIntent(body)
          if (subPath === '/yolo' && result.status === 200) {
            const plans: any[] = result.data.plans ?? []
            const winner = plans.find(p => p.verdict === 'simulated') ?? plans[0]
            const log = plans.map((p, idx) => ({
              attempt: idx + 1,
              summary: p.summary,
              verdict: p.verdict,
              detail: p.detail ?? (p.simulation?.ok ? `Simulated clean (${p.simulation?.unitsConsumed ?? 0} CU)` : JSON.stringify(p.simulation?.err ?? '')),
              instructions: p.instructions,
            }))
            reply(res, 200, {
              verdict: winner?.verdict ?? 'unbuildable',
              attempts: log.length,
              elapsedMs: Date.now() - started,
              modelCalls: 0,
              spentMicros: 0,
              composerProgramId,
              composerFeeBps: Number(FEE_BPS),
              transaction: winner?.transaction,
              blockhash: winner?.blockhash,
              lastValidBlockHeight: winner?.lastValidBlockHeight,
              builtAt: winner?.builtAt ?? Date.now(),
              builtAtMs: winner?.builtAtMs ?? Date.now(),
              expiresAtMs: winner?.expiresAtMs ?? Date.now() + 60_000,
              signers: winner?.signers ?? [body.payer],
              simulation: winner?.simulation,
              closest: winner,
              log,
            })
            return true
          }
          reply(res, result.status, result.data)
          return true
        }

        if (subPath === '/tx/build' || subPath === '/diagnose') {
          const payerStr = typeof body.payer === 'string' ? body.payer.trim() : ''
          if (!validPublicKey(payerStr)) { reply(res, 400, { error: 'payer must be a valid base58 public key' }); return true }
          let cu: number
          try { cu = parseComputeUnitLimit(body.computeUnitLimit ?? body.options?.computeUnitLimit, 400_000) }
          catch (err) { reply(res, 400, { error: err instanceof Error ? err.message : 'Invalid computeUnitLimit' }); return true }
          const payer = new PublicKey(payerStr)
          const idl = isObj(body.idl) ? body.idl : typeof body.programId === 'string' && validPublicKey(body.programId) ? await fetchIdl(body.programId) : null
          let ix: TransactionInstruction
          try { ix = buildStepInstruction(payer, body, idl) }
          catch (err) { reply(res, 400, { error: err instanceof Error ? err.message : 'Invalid instruction' }); return true }
          const fresh = await getFreshBlockhash()
          const built = encodeUnsignedV0(payer, fresh.blockhash, [ix], cu)
          const shouldSim = body.options?.simulate !== false
          const simulation = shouldSim ? await simulateTx(built.base64) : undefined
          const resolvedAccounts = ix.keys.map((k, i) => ({ name: `acct_${i}`, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable }))
          reply(res, 200, {
            transaction: built.base64,
            ...fresh,
            bytes: built.bytes,
            signers: [payerStr],
            resolvedAccounts,
            ...(simulation ? { simulation } : {}),
            ...(subPath === '/diagnose' ? {
              diagnosis: {
                verdict: simulation?.ok ? 'simulated' : 'simulation-failed',
                accountsChecked: resolvedAccounts.length,
                findings: simulation?.ok ? [] : [{ message: JSON.stringify(simulation?.err ?? 'simulation failed') }],
              },
            } : {}),
          })
          return true
        }

        if (subPath === '/tx/batch') {
          const payerStr = typeof body.payer === 'string' ? body.payer.trim() : ''
          if (!validPublicKey(payerStr)) { reply(res, 400, { error: 'payer must be a valid base58 public key' }); return true }
          if (!Array.isArray(body.instructions) || !body.instructions.length) {
            reply(res, 400, { error: 'instructions array is required' }); return true
          }
          if (body.instructions.length > 8) {
            reply(res, 400, { error: 'Maximum 8 instructions per batch' }); return true
          }
          for (const step of body.instructions) {
            const pid = typeof step?.programId === 'string' ? step.programId.trim() : ''
            if (pid === composerProgramId || pid === LP_ZAP_DECLARED_PROGRAM_ID) {
              reply(res, 400, { error: 'Self-composition of lp-zap program is disallowed' }); return true
            }
          }
          const payer = new PublicKey(payerStr)
          const stepIxs: TransactionInstruction[] = []
          for (const step of body.instructions) {
            const idl = typeof step?.programId === 'string' && validPublicKey(step.programId) ? await fetchIdl(step.programId) : null
            try {
              stepIxs.push(buildStepInstruction(payer, step, idl))
            } catch (err) {
              reply(res, 400, { error: err instanceof Error ? err.message : 'Invalid batch instruction' }); return true
            }
          }
          const useCompose = isObj(body.compose) || body.compose === true
          let cu: number
          try { cu = parseComputeUnitLimit(body.computeUnitLimit ?? body.options?.computeUnitLimit, useCompose ? 1_000_000 : 600_000) }
          catch (err) { reply(res, 400, { error: err instanceof Error ? err.message : 'Invalid computeUnitLimit' }); return true }
          let finalIxs: TransactionInstruction[]
          try {
            finalIxs = useCompose
              ? [composeInstructions({ programId: composerPubkey, payer, steps: stepIxs.map(instruction => ({ instruction })) })]
              : stepIxs
          } catch (err) {
            reply(res, 400, { error: err instanceof Error ? err.message : 'Invalid compose payload' }); return true
          }
          const fresh = await getFreshBlockhash()
          const built = encodeUnsignedV0(payer, fresh.blockhash, finalIxs, cu)
          const simulation = body.options?.simulate !== false ? await simulateTx(built.base64) : undefined
          reply(res, 200, {
            transaction: built.base64,
            ...fresh,
            bytes: built.bytes,
            signers: [payerStr],
            composed: useCompose,
            ...(useCompose ? { composerProgramId, composerFeeBps: Number(FEE_BPS), composerFeeRecipient: FEE_RECIPIENT.toBase58() } : {}),
            steps: body.instructions.map((s: any, i: number) => ({
              programId: s.programId,
              instruction: s.instruction,
              resolvedAccounts: stepIxs[i].keys.map((k, idx) => ({ name: `acct_${idx}`, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable })),
            })),
            ...(simulation ? { simulation } : {}),
          })
          return true
        }

        if (subPath === '/send') {
          const tx = typeof body.transaction === 'string' ? body.transaction.trim() : ''
          if (!tx || tx.length < 100) { reply(res, 400, { error: 'Valid base64 signed transaction is required' }); return true }
          const signature = await rpc('sendTransaction', [tx, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }])
          reply(res, 200, { signature })
          return true
        }
      }

      reply(res, 404, { error: `Unknown composer route: ${subPath}` })
      return true
    } catch (error) {
      reply(res, 502, { error: error instanceof Error ? error.message : 'Composer request failed' })
      return true
    }
  }

  return Object.assign(handle, { fetchIdl, learnProgram: greedyLearnProgram })
}
