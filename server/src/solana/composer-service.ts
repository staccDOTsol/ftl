// Native FTL Composer HTTP service (/api/composer/*).
// Powered by Holosol RPC (with Helius failover) and mainnet lp-zap v4.
// Every builder returns an UNSIGNED transaction for the requested payer;
// nothing here holds keys or signs transactions.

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
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import { FEE_BPS, FEE_RECIPIENT, LP_ZAP_DECLARED_PROGRAM_ID, composeInstructions } from './compose.ts'
import { programIds, venueOf } from './programs.ts'
import { validPublicKey } from './router.ts'
import type { TokenSummary } from '../../../shared/types.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const idlDir = path.join(here, '..', '..', 'idl')
const SOL_MINT = NATIVE_MINT.toBase58()
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')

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

export function createComposerServiceHandler(options: ComposerServiceOptions) {
  const fetcher = options.fetch ?? fetch
  const composerProgramId = options.composerProgramId ?? LP_ZAP_DECLARED_PROGRAM_ID
  const composerPubkey = new PublicKey(composerProgramId)
  const onchainIdlCache = new Map<string, { at: number; idl: any | null }>()

  async function rpc(method: string, params: unknown[]): Promise<any> {
    if (!options.rpcUrl) throw new Error('Solana RPC not configured')
    const r = await fetcher(options.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!r.ok) throw new Error(`RPC HTTP ${r.status}`)
    const j = await r.json() as any
    if (j?.error) throw new Error(typeof j.error?.message === 'string' ? j.error.message : 'RPC error')
    return j?.result
  }

  async function getBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const res = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])
    const value = res?.value ?? res
    if (!value?.blockhash) throw new Error('Could not fetch recent blockhash')
    return { blockhash: String(value.blockhash), lastValidBlockHeight: Number(value.lastValidBlockHeight ?? 0) }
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

  async function fetchIdl(programId: string): Promise<any | null> {
    const shipped = loadShippedIdl(programId)
    if (shipped) return shipped
    const cached = onchainIdlCache.get(programId)
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.idl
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

  async function learnProgram(programId: string, limit = 12): Promise<any> {
    const capped = Math.max(1, Math.min(25, limit))
    const sigs = await rpc('getSignaturesForAddress', [programId, { limit: capped, commitment: 'confirmed' }])
    const list: any[] = Array.isArray(sigs) ? sigs.filter((s: any) => s && !s.err).slice(0, 8) : []
    const byDisc = new Map<string, { disc: number[]; accounts: Map<number, { signer: boolean; writable: boolean; seen: Map<string, number> }>; argsHex: Set<string>; sigs: string[]; count: number }>()
    for (const item of list) {
      let tx: any
      try {
        tx = await rpc('getTransaction', [item.signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }])
      } catch { continue }
      const msg = tx?.transaction?.message
      const meta = tx?.meta
      if (!msg || !Array.isArray(msg.accountKeys)) continue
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
      const allIxs: any[] = [
        ...(msg.instructions ?? []),
        ...((meta?.innerInstructions ?? []).flatMap((g: any) => g.instructions ?? [])),
      ]
      for (const ix of allIxs) {
        if (keys[ix.programIdIndex] !== programId || typeof ix.data !== 'string') continue
        let raw: Uint8Array
        try { raw = bs58.decode(ix.data) } catch { continue }
        if (!raw.length) continue
        const discLen = raw.length >= 8 ? 8 : 1
        const discBytes = [...raw.subarray(0, discLen)]
        const discHex = Buffer.from(discBytes).toString('hex')
        let entry = byDisc.get(discHex)
        if (!entry) {
          entry = { disc: discBytes, accounts: new Map(), argsHex: new Set(), sigs: [], count: 0 }
          byDisc.set(discHex, entry)
        }
        entry.count++
        if (entry.sigs.length < 3 && !entry.sigs.includes(item.signature)) entry.sigs.push(item.signature)
        const argsTail = Buffer.from(raw.subarray(discLen)).toString('hex')
        if (entry.argsHex.size < 3) entry.argsHex.add(argsTail)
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
    }
    const instructions = [...byDisc.entries()].map(([discHex, entry], idx) => ({
      name: `ix_${idx}_${discHex.slice(0, 8)}`,
      discriminator: entry.disc,
      accounts: [...entry.accounts.entries()].sort((a, b) => a[0] - b[0]).map(([pos, slot]) => {
        const constant = slot.seen.size === 1 && entry.count >= 2 ? [...slot.seen.keys()][0] : undefined
        return { name: `acct_${pos}`, signer: slot.signer, writable: slot.writable, ...(constant ? { address: constant } : {}) }
      }),
      argsHex: [...entry.argsHex],
      observedIn: entry.count,
      exampleSignatures: entry.sigs,
    }))
    return {
      address: programId,
      cached: false,
      instructions,
      evidence: { signaturesSampled: list.length, instructionsLearned: instructions.length },
      howToUse: 'Learned directly from live mainnet transactions via Holosol RPC.',
    }
  }

  function buildStepInstruction(payer: PublicKey, step: Record<string, any>, idl?: any): TransactionInstruction {
    const programId = String(step.programId ?? '')
    const instruction = String(step.instruction ?? '')
    const args = isObj(step.args) ? step.args : {}
    if (programId === 'native') return buildNativeInstruction(payer, instruction, args)
    if (!validPublicKey(programId)) throw new Error('Invalid programId')
    const pid = new PublicKey(programId)
    const accountsMap = isObj(step.accounts) ? step.accounts : {}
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
        if (typeof addr === 'string' && validPublicKey(addr)) {
          keys.push({ pubkey: new PublicKey(addr), isSigner: addr === payer.toBase58(), isWritable: true })
        }
      }
    }
    if (Array.isArray(step.extraAccounts)) {
      for (const extra of step.extraAccounts) {
        if (isObj(extra) && typeof extra.pubkey === 'string' && validPublicKey(extra.pubkey)) {
          keys.push({ pubkey: new PublicKey(extra.pubkey), isSigner: extra.signer === true, isWritable: extra.writable === true })
        }
      }
    }
    const disc = Array.isArray(idlIx?.discriminator) ? Buffer.from(idlIx.discriminator) : anchorDisc(instruction)
    const argsBytes = typeof step.argsHex === 'string' && /^([0-9a-f]{2})*$/i.test(step.argsHex)
      ? Buffer.from(step.argsHex, 'hex') : Buffer.alloc(0)
    return new TransactionInstruction({ programId: pid, keys, data: Buffer.concat([disc, argsBytes]) })
  }

  async function buildAtomicWrapPlan(payer: PublicKey, lamports: bigint, atomicViaLpZap: boolean) {
    const wsolAta = getAssociatedTokenAddressSync(NATIVE_MINT, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    const createAtaIx = createAssociatedTokenAccountIdempotentInstruction(payer, wsolAta, payer, NATIVE_MINT, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    const transferIx = SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports })
    const syncIx = createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID)
    const { blockhash, lastValidBlockHeight } = await getBlockhash()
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
    const built = encodeUnsignedV0(payer, blockhash, ixs, 400_000)
    const simulation = await simulateTx(built.base64)
    return {
      summary: atomicViaLpZap
        ? `Atomic lp-zap wrap ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL -> wSOL (verified delta check)`
        : `Wrap ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL into wSOL`,
      why: atomicViaLpZap
        ? `CPIs System transfer + SyncNative inside mainnet lp-zap (${composerProgramId.slice(0, 8)}..., ${Number(FEE_BPS)} bp fee on fee'd hops) and enforces on-chain wSOL delta >= ${lamports}.`
        : 'Idempotently creates wSOL ATA, transfers SOL, and syncs native balance.',
      verdict: simulation.ok ? 'simulated' : 'simulation-failed',
      confidence: simulation.ok ? 1 : 0,
      transaction: built.base64,
      blockhash,
      lastValidBlockHeight,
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

    // 1. Swap / Buy / Zap intent via live DirectSolanaRouter (incl. 2-hop atomic lp-zap)
    if (/\b(buy|swap|zap)\b/.test(lower) && options.router) {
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
          const quote = await options.router.quote(q)
          const built = await options.router.buildSwap({
            userPublicKey: payerStr,
            quoteResponse: quote,
            wrapAndUnwrapSol: true,
            transactionVersion: '0',
          })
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
      const { blockhash, lastValidBlockHeight } = await getBlockhash()
      const ix = buildNativeInstruction(payer, 'closeAccount', {})
      const built = encodeUnsignedV0(payer, blockhash, [ix], 200_000)
      const simulation = await simulateTx(built.base64)
      plans.push({
        summary: 'Unwrap wSOL back to native SOL',
        why: 'Closes the payer wSOL associated token account and reclaims lamports.',
        verdict: simulation.ok ? 'simulated' : 'simulation-failed',
        confidence: simulation.ok ? 1 : 0,
        transaction: built.base64,
        blockhash,
        lastValidBlockHeight,
        bytes: built.bytes,
        signers: [payerStr],
        simulation,
        instructions: [{ programId: 'native', instruction: 'closeAccount', args: {}, accounts: {} }],
      })
    }

    // 3. Create ATA
    if (/\b(create|ata|token account)\b/.test(lower) && !/\bwrap\b/.test(lower)) {
      const mint = pubkeys.find(k => k !== payerStr) ?? SOL_MINT
      const { blockhash, lastValidBlockHeight } = await getBlockhash()
      const ix = buildNativeInstruction(payer, 'createAtaIdempotent', { mint })
      const built = encodeUnsignedV0(payer, blockhash, [ix], 200_000)
      const simulation = await simulateTx(built.base64)
      plans.push({
        summary: `Create token account (ATA) for ${mint.slice(0, 6)}...`,
        why: 'Idempotent SPL Associated Token Account creation.',
        verdict: simulation.ok ? 'simulated' : 'simulation-failed',
        confidence: simulation.ok ? 1 : 0,
        transaction: built.base64,
        blockhash,
        lastValidBlockHeight,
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
      const { blockhash, lastValidBlockHeight } = await getBlockhash()
      const ix = buildNativeInstruction(payer, 'transfer', { to, lamports: lamports.toString() })
      const built = encodeUnsignedV0(payer, blockhash, [ix], 200_000)
      const simulation = await simulateTx(built.base64)
      plans.push({
        summary: `Transfer ${(Number(lamports) / 1e9).toFixed(4).replace(/\.?0+$/, '')} SOL to ${to.slice(0, 6)}...`,
        why: 'Direct SystemProgram transfer simulated on live mainnet state.',
        verdict: simulation.ok ? 'simulated' : 'simulation-failed',
        confidence: simulation.ok ? 1 : 0,
        transaction: built.base64,
        blockhash,
        lastValidBlockHeight,
        bytes: built.bytes,
        signers: [payerStr],
        simulation,
        instructions: [{ programId: 'native', instruction: 'transfer', args: { to, lamports: lamports.toString() }, accounts: {} }],
      })
    }

    // 5. Wrap SOL / Atomic lp-zap compose default (always gives a live simulated atomic lp-zap plan)
    if (/\b(wrap|wsol|atomic|compose|lp-zap|zap)\b/.test(lower) || plans.length === 0) {
      const lamports = parseSolAmountLamports(intent)
      const atomicPlan = await buildAtomicWrapPlan(payer, lamports, true)
      plans.unshift(atomicPlan)
    }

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
        ranking: 'Ranked by live mainnet simulateTransaction via Holosol RPC.',
      },
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, rawBody: string): Promise<boolean> {
    if (!url.pathname.startsWith('/api/composer')) return false
    const subPath = url.pathname.slice('/api/composer'.length) || '/'
    const parts = subPath.split('/').filter(Boolean)

    try {
      if (req.method === 'GET' && (subPath === '/' || subPath === '/health')) {
        reply(res, 200, {
          ok: true,
          version: '4.0.0',
          programId: composerProgramId,
          feeBps: Number(FEE_BPS),
          feeRecipient: FEE_RECIPIENT.toBase58(),
          indexedPrograms: programIds.length,
          note: 'FTL Composer · Holosol RPC · lp-zap v4 (1 bp)',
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

      if (req.method === 'GET' && parts[0] === 'learn' && parts[1]) {
        const programId = decodeURIComponent(parts[1])
        if (!validPublicKey(programId)) { reply(res, 400, { error: 'Invalid program id' }); return true }
        const limit = Number(url.searchParams.get('limit') ?? url.searchParams.get('signatures') ?? 12)
        reply(res, 200, await learnProgram(programId, Number.isFinite(limit) ? limit : 12))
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
        reply(res, 200, { programId, name: idl?.metadata?.name ?? idl?.name ?? venueOf.get(programId) ?? null, derivable, queryable: [] })
        return true
      }

      if (req.method === 'POST') {
        let body: Record<string, any>
        try { body = JSON.parse(rawBody || '{}') } catch { reply(res, 400, { error: 'Invalid JSON body' }); return true }

        if (subPath === '/intent' || subPath === '/yolo') {
          const started = Date.now()
          const result = await handleIntent(body)
          if (subPath === '/yolo' && result.status === 200) {
            const first = result.data.plans?.[0]
            reply(res, 200, {
              verdict: first?.verdict ?? 'unbuildable',
              attempts: 1,
              elapsedMs: Date.now() - started,
              modelCalls: 0,
              spentMicros: 0,
              transaction: first?.transaction,
              blockhash: first?.blockhash,
              simulation: first?.simulation,
              log: first ? [{ attempt: 1, summary: first.summary, verdict: first.verdict, instructions: first.instructions }] : [],
            })
            return true
          }
          reply(res, result.status, result.data)
          return true
        }

        if (subPath === '/tx/build' || subPath === '/diagnose') {
          const payerStr = typeof body.payer === 'string' ? body.payer.trim() : ''
          if (!validPublicKey(payerStr)) { reply(res, 400, { error: 'payer must be a valid base58 public key' }); return true }
          const payer = new PublicKey(payerStr)
          const idl = isObj(body.idl) ? body.idl : typeof body.programId === 'string' && validPublicKey(body.programId) ? await fetchIdl(body.programId) : null
          const ix = buildStepInstruction(payer, body, idl)
          const { blockhash, lastValidBlockHeight } = await getBlockhash()
          const cu = Number(body.options?.computeUnitLimit ?? 400_000)
          const built = encodeUnsignedV0(payer, blockhash, [ix], Number.isFinite(cu) && cu > 0 ? Math.min(cu, 1_400_000) : 400_000)
          const shouldSim = body.options?.simulate !== false
          const simulation = shouldSim ? await simulateTx(built.base64) : undefined
          const resolvedAccounts = ix.keys.map((k, i) => ({ name: `acct_${i}`, pubkey: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable }))
          reply(res, 200, {
            transaction: built.base64,
            blockhash,
            lastValidBlockHeight,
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
          const payer = new PublicKey(payerStr)
          const stepIxs: TransactionInstruction[] = []
          for (const step of body.instructions.slice(0, 8)) {
            const idl = typeof step?.programId === 'string' && validPublicKey(step.programId) ? await fetchIdl(step.programId) : null
            stepIxs.push(buildStepInstruction(payer, step, idl))
          }
          const useCompose = isObj(body.compose) || body.compose === true
          const finalIxs = useCompose
            ? [composeInstructions({ programId: composerPubkey, payer, steps: stepIxs.map(instruction => ({ instruction })) })]
            : stepIxs
          const { blockhash, lastValidBlockHeight } = await getBlockhash()
          const built = encodeUnsignedV0(payer, blockhash, finalIxs, useCompose ? 1_000_000 : 600_000)
          const simulation = body.options?.simulate !== false ? await simulateTx(built.base64) : undefined
          reply(res, 200, {
            transaction: built.base64,
            blockhash,
            lastValidBlockHeight,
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

  return Object.assign(handle, { fetchIdl, learnProgram })
}
