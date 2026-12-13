// 3-way live feedback loop helpers (ON-CHAIN <-> x402 <-> UI/UX) + 1-tap injected
// browser wallet connect/sign/send + social flex sharing. Never stores keys.
import { VersionedTransaction } from '@solana/web3.js'

export const HX402_MINT = 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D'
export const HX402_DECODE_URL = `https://holosol.xyz/api/x402/t22/${HX402_MINT}`
export const PULSE_URL = 'https://holosol.xyz/pulse'
export const PULSE_LOOP_URL = 'https://holosol.xyz/pulse/api/loop'
export const PULSE_INGEST_URL = 'https://holosol.xyz/pulse/api/ingest'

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
    const payload = JSON.stringify({
      origin: window.location.host || 'ftl.holosol.xyz',
      kind: event.kind,
      slot: typeof event.slot === 'number' && event.slot > 0 ? event.slot : null,
      evBps: typeof event.evBps === 'number' ? event.evBps : null,
      txSig: event.txSig ?? null,
      source: 'outside',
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
  isPhantom?: boolean
  isSolflare?: boolean
  isBackpack?: boolean
  publicKey?: { toBase58(): string } | string | null
  connect: (opts?: Record<string, unknown>) => Promise<{ publicKey?: { toBase58(): string } | string } | void>
  signAndSendTransaction?: (
    tx: VersionedTransaction,
    opts?: Record<string, unknown>,
  ) => Promise<{ signature: string } | string>
  signTransaction?: (tx: VersionedTransaction) => Promise<VersionedTransaction>
}

export function getInjectedSolanaProvider(): InjectedSolanaProvider | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as Record<string, any>
  const candidates = [
    w.phantom?.solana,
    w.backpack?.solana,
    w.solflare,
    w.solana,
  ]
  for (const c of candidates) {
    if (c && typeof c.connect === 'function') return c as InjectedSolanaProvider
  }
  return null
}

export function providerPubkey(provider: InjectedSolanaProvider, res?: unknown): string | null {
  const fromRes = (res as any)?.publicKey
  const pk = fromRes ?? provider.publicKey
  if (!pk) return null
  if (typeof pk === 'string') return pk
  if (typeof pk.toBase58 === 'function') return pk.toBase58()
  return null
}

export function decodeBase64V0(txBase64: string): VersionedTransaction {
  const bin = atob(txBase64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return VersionedTransaction.deserialize(bytes)
}

export function phantomBrowseUrl(targetPath = '/zap'): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://ftl.holosol.xyz'
  const full = targetPath.startsWith('http') ? targetPath : `${origin}${targetPath}`
  return `https://phantom.app/ul/browse/${encodeURIComponent(full)}?ref=${encodeURIComponent(origin)}`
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
