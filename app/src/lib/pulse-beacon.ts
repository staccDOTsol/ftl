// 3-way live feedback loop helpers (ON-CHAIN <-> x402 <-> UI/UX) + neutral
// Wallet Standard + multi-wallet Solana discovery/signing + social flex sharing.
// Never stores keys and never biases toward any single wallet provider.
import { VersionedTransaction } from '@solana/web3.js'
import bs58 from 'bs58'
import { getWallets } from '@wallet-standard/app'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import { StandardConnect, StandardDisconnect } from '@wallet-standard/features'
import {
  SolanaSignAndSendTransaction,
  SolanaSignTransaction,
} from '@solana/wallet-standard-features'
import { sendSignedSwap } from '@/lib/solana'

export const HX402_MINT = 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D'
export const HX402_DECODE_URL = `https://holosol.xyz/api/x402/t22/${HX402_MINT}`
export const PULSE_URL = 'https://holosol.xyz/pulse'
export const PULSE_LOOP_URL = 'https://holosol.xyz/pulse/api/loop'
export const PULSE_INGEST_URL = 'https://holosol.xyz/pulse/api/ingest'
export const HOLOSOL_SOL_WALLET_KEY = 'holosol_sol_wallet'

export interface PulsePlay {
  player: string
  badge?: string
  game?: string
  action?: string
  amount?: string
  evBps?: number | null
  txSig?: string | null
  agoSec?: number | null
  origin?: string
}

export interface PulseLoopPayload {
  slot?: number | null
  toroSolNavSol?: number | null
  hx402Mint?: string
  live402PerHr?: number | null
  settledExt?: number | null
  originsCount?: number | null
  recentPlays?: PulsePlay[]
  recentEvents?: Array<Record<string, unknown>>
}

export function emitPulseBeacon(event: {
  kind: 'ui_cta' | 'x402_402' | 'x402_paid' | 'onchain_sim'
  slot?: number | null
  evBps?: number | null
  txSig?: string | null
}): void {
  if (typeof window === 'undefined') return
  try {
    const isAuto = typeof navigator !== 'undefined' && Boolean((navigator as unknown as { webdriver?: boolean }).webdriver)
    const payload = JSON.stringify({
      origin: window.location.host || 'ftl.holosol.xyz',
      kind: event.kind,
      slot: typeof event.slot === 'number' && event.slot > 0 ? event.slot : null,
      evBps: typeof event.evBps === 'number' ? event.evBps : null,
      txSig: event.txSig ?? null,
      source: isAuto ? 'house' : 'outside',
    })
    void fetch(PULSE_INGEST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      keepalive: true,
    }).catch(() => {})
  } catch {}
}

export interface InjectedSolanaProvider {
  isBackpack?: boolean
  isBraveWallet?: boolean
  isCoinbaseWallet?: boolean
  isGlow?: boolean
  isOkxWallet?: boolean
  isPhantom?: boolean
  isSolflare?: boolean
  publicKey?: { toBase58(): string } | string | null
  connect: (opts?: Record<string, unknown>) => Promise<{ publicKey?: { toBase58(): string } | string } | void>
  disconnect?: () => Promise<void>
  signAndSendTransaction?: (
    tx: VersionedTransaction,
    opts?: Record<string, unknown>,
  ) => Promise<{ signature: string } | string>
  signTransaction?: (tx: VersionedTransaction) => Promise<VersionedTransaction>
}

export interface DiscoveredSolanaWallet {
  id: string
  name: string
  icon?: string
  source: 'standard' | 'injected'
  connect: () => Promise<string>
  disconnect: () => Promise<void>
  signAndSendV0: (txBase64: string, lastValidBlockHeight?: number) => Promise<string>
}

export interface NeutralWalletInstallOption {
  id: string
  name: string
  tag: string
  href: string
}

export function getNeutralInstallOptions(blinkActionUrl = 'https://holosol.xyz/api/actions/lping-zap'): NeutralWalletInstallOption[] {
  return [
    {
      id: 'dial-blink',
      name: 'dial.to Blink',
      tag: 'No extension needed',
      href: `https://dial.to/?action=${encodeURIComponent(`solana-action:${blinkActionUrl}`)}`,
    },
    { id: 'backpack', name: 'Backpack', tag: 'Wallet Standard', href: 'https://backpack.app/' },
    { id: 'solflare', name: 'Solflare', tag: 'Wallet Standard', href: 'https://solflare.com/' },
    { id: 'phantom', name: 'Phantom', tag: 'Wallet Standard', href: 'https://phantom.app/' },
    { id: 'jupiter', name: 'Jupiter Wallet', tag: 'Wallet Standard', href: 'https://jup.ag/wallet' },
  ]
}

export function getRememberedSolanaWallet(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(HOLOSOL_SOL_WALLET_KEY)
  } catch {
    return null
  }
}

export function setRememberedSolanaWallet(name: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(HOLOSOL_SOL_WALLET_KEY, name)
  } catch {}
}

export function clearRememberedSolanaWallet(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(HOLOSOL_SOL_WALLET_KEY)
  } catch {}
}

export function decodeBase64Bytes(txBase64: string): Uint8Array {
  const bin = atob(txBase64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

export function decodeBase64V0(txBase64: string): VersionedTransaction {
  return VersionedTransaction.deserialize(decodeBase64Bytes(txBase64))
}

export function providerPubkey(provider: InjectedSolanaProvider, res?: unknown): string | null {
  const fromRes = (res as { publicKey?: { toBase58?: () => string } | string } | null | undefined)?.publicKey
  const pk = fromRes ?? provider.publicKey
  if (!pk) return null
  if (typeof pk === 'string') return pk
  if (typeof pk.toBase58 === 'function') return pk.toBase58()
  return null
}

function normalizeWalletName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+wallet$/i, '')
}

function pickStandardAccount(accounts: readonly WalletAccount[]): WalletAccount | null {
  return (
    accounts.find(a => a.chains.includes('solana:mainnet')) ??
    accounts.find(a => a.chains.some(c => c.startsWith('solana:'))) ??
    accounts[0] ??
    null
  )
}

function wrapStandardWallet(wallet: Wallet): DiscoveredSolanaWallet | null {
  const features = wallet.features as Record<string, any>
  const hasSolanaChain = wallet.chains.some(c => c === 'solana:mainnet' || c.startsWith('solana:'))
  const connectFeat = features[StandardConnect]
  const signAndSendFeat = features[SolanaSignAndSendTransaction]
  const signFeat = features[SolanaSignTransaction]
  if (!hasSolanaChain || !connectFeat || (!signAndSendFeat && !signFeat)) return null

  let currentAccount: WalletAccount | null = pickStandardAccount(wallet.accounts)
  return {
    id: `standard:${normalizeWalletName(wallet.name)}`,
    name: wallet.name,
    icon: typeof wallet.icon === 'string' ? wallet.icon : undefined,
    source: 'standard',
    connect: async () => {
      const res = await connectFeat.connect()
      const acct = pickStandardAccount(res?.accounts ?? wallet.accounts)
      if (!acct?.address) throw new Error(`${wallet.name} did not return a Solana account.`)
      currentAccount = acct
      return acct.address
    },
    disconnect: async () => {
      currentAccount = null
      const disc = features[StandardDisconnect]
      if (disc && typeof disc.disconnect === 'function') await disc.disconnect()
    },
    signAndSendV0: async (txBase64: string, lastValidBlockHeight = 0) => {
      const acct = currentAccount ?? pickStandardAccount(wallet.accounts)
      if (!acct) throw new Error(`Connect ${wallet.name} before signing.`)
      const bytes = decodeBase64Bytes(txBase64)
      if (signAndSendFeat && typeof signAndSendFeat.signAndSendTransaction === 'function') {
        const out = await signAndSendFeat.signAndSendTransaction({
          account: acct,
          transaction: bytes,
          chain: 'solana:mainnet',
          options: { preflightCommitment: 'confirmed' },
        })
        const first = Array.isArray(out) ? out[0] : out
        const sigRaw = first?.signature
        if (typeof sigRaw === 'string') return sigRaw
        if (sigRaw instanceof Uint8Array) return bs58.encode(sigRaw)
        throw new Error(`${wallet.name} did not return a transaction signature.`)
      }
      if (signFeat && typeof signFeat.signTransaction === 'function') {
        const out = await signFeat.signTransaction({
          account: acct,
          transaction: bytes,
          chain: 'solana:mainnet',
          options: { preflightCommitment: 'confirmed' },
        })
        const first = Array.isArray(out) ? out[0] : out
        if (!first?.signedTransaction) throw new Error(`${wallet.name} did not return a signed transaction.`)
        return await sendSignedSwap(first.signedTransaction, lastValidBlockHeight)
      }
      throw new Error(`${wallet.name} does not support Solana signing.`)
    },
  }
}

function wrapInjectedWallet(name: string, provider: InjectedSolanaProvider): DiscoveredSolanaWallet {
  return {
    id: `injected:${normalizeWalletName(name)}`,
    name,
    source: 'injected',
    connect: async () => {
      const res = await provider.connect()
      const pk = providerPubkey(provider, res)
      if (!pk) throw new Error(`${name} did not return a public key.`)
      return pk
    },
    disconnect: async () => {
      if (typeof provider.disconnect === 'function') await provider.disconnect()
    },
    signAndSendV0: async (txBase64: string, lastValidBlockHeight = 0) => {
      const v0 = decodeBase64V0(txBase64)
      if (typeof provider.signAndSendTransaction === 'function') {
        const sent = await provider.signAndSendTransaction(v0, { preflightCommitment: 'confirmed' })
        const sig = typeof sent === 'string' ? sent : sent?.signature
        if (!sig) throw new Error(`${name} did not return a transaction signature.`)
        return sig
      }
      if (typeof provider.signTransaction === 'function') {
        const signed = await provider.signTransaction(v0)
        return await sendSignedSwap(signed.serialize(), lastValidBlockHeight)
      }
      throw new Error(`${name} does not support Solana signing.`)
    },
  }
}

/**
 * Discovers ALL installed Solana wallets via Wallet Standard FIRST, plus
 * deduplicated legacy providers in neutral alphabetical order (never
 * hardcoding Phantom as default winner over other installed wallets).
 */
export function discoverSolanaWallets(): DiscoveredSolanaWallet[] {
  if (typeof window === 'undefined') return []
  const out: DiscoveredSolanaWallet[] = []
  const seenNames = new Set<string>()
  const seenProviders = new Set<unknown>()

  // 1. Wallet Standard registry (@wallet-standard/app + navigator.wallets)
  try {
    const registry = getWallets()
    const stdList = [...registry.get()]
    const navWallets = (navigator as unknown as { wallets?: Wallet[] })?.wallets
    if (Array.isArray(navWallets)) {
      for (const nw of navWallets) {
        if (nw && typeof nw === 'object' && typeof nw.name === 'string' && !stdList.includes(nw)) {
          stdList.push(nw)
        }
      }
    }
    stdList.sort((a, b) => a.name.localeCompare(b.name))
    for (const w of stdList) {
      const wrapped = wrapStandardWallet(w)
      if (!wrapped) continue
      const norm = normalizeWalletName(wrapped.name)
      if (seenNames.has(norm)) continue
      seenNames.add(norm)
      out.push(wrapped)
    }
  } catch {}

  // 2. Deduplicated legacy browser providers in neutral alphabetical order
  const w = window as unknown as Record<string, any>
  const legacyCandidates: Array<{ name: string; provider: InjectedSolanaProvider | undefined }> = [
    { name: 'Backpack', provider: w.backpack?.solana ?? w.xnft?.solana },
    { name: 'Brave Wallet', provider: w.braveSolana },
    { name: 'Coinbase Wallet', provider: w.coinbaseSolana },
    { name: 'Glow', provider: w.glowSolana },
    { name: 'OKX Wallet', provider: w.okxwallet?.solana },
    { name: 'Phantom', provider: w.phantom?.solana },
    { name: 'Solflare', provider: w.solflare },
    { name: 'Browser Wallet', provider: w.solana },
  ]
  for (const entry of legacyCandidates) {
    const p = entry.provider
    if (!p || typeof p.connect !== 'function') continue
    if (typeof p.signAndSendTransaction !== 'function' && typeof p.signTransaction !== 'function') continue
    if (seenProviders.has(p)) continue
    let name = entry.name
    if (name === 'Browser Wallet') {
      if (p.isBackpack) name = 'Backpack'
      else if (p.isBraveWallet) name = 'Brave Wallet'
      else if (p.isCoinbaseWallet) name = 'Coinbase Wallet'
      else if (p.isGlow) name = 'Glow'
      else if (p.isOkxWallet) name = 'OKX Wallet'
      else if (p.isSolflare) name = 'Solflare'
      else if (p.isPhantom) name = 'Phantom'
    }
    const norm = normalizeWalletName(name)
    if (seenNames.has(norm)) {
      seenProviders.add(p)
      continue
    }
    seenNames.add(norm)
    seenProviders.add(p)
    out.push(wrapInjectedWallet(name, p))
  }

  return out
}

// Neutral legacy helper retained for peer modules: honors remembered wallet
// first and otherwise checks providers in neutral order (never Phantom-biased).
export function getInjectedSolanaProvider(): InjectedSolanaProvider | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as Record<string, any>
  const map: Array<{ name: string; provider: InjectedSolanaProvider | undefined }> = [
    { name: 'Backpack', provider: w.backpack?.solana ?? w.xnft?.solana },
    { name: 'Brave Wallet', provider: w.braveSolana },
    { name: 'Coinbase Wallet', provider: w.coinbaseSolana },
    { name: 'Glow', provider: w.glowSolana },
    { name: 'OKX Wallet', provider: w.okxwallet?.solana },
    { name: 'Solflare', provider: w.solflare },
    { name: 'Phantom', provider: w.phantom?.solana },
    { name: 'Browser Wallet', provider: w.solana },
  ]
  const remembered = getRememberedSolanaWallet()
  if (remembered) {
    const normRem = normalizeWalletName(remembered)
    const match = map.find(e => normalizeWalletName(e.name) === normRem && e.provider && typeof e.provider.connect === 'function')
    if (match?.provider) return match.provider
  }
  for (const e of map) {
    if (e.provider && typeof e.provider.connect === 'function') return e.provider
  }
  return null
}

export function buildFlexText(opts: {
  symbol?: string
  amountSol?: string
  slot?: number | null
  txSig?: string | null
  url?: string
}): string {
  const target = opts.symbol ? `${opts.symbol} LP` : 'Solana LP'
  const amt = opts.amountSol ? `${opts.amountSol} SOL -> ` : ''
  const slotPart = opts.slot ? ` | Slot #${opts.slot.toLocaleString()}` : ''
  const txPart = opts.txSig ? ` | https://solscan.io/tx/${opts.txSig}` : ''
  const link = opts.url || (typeof window !== 'undefined' ? window.location.href : 'https://ftl.holosol.xyz/zap')
  return `Zapped ${amt}${target} in 1 tx on FTL (1 bp lp-zap v4${slotPart})${txPart} ${link}`
}
