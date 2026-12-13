// Standalone 1-Tap Atomic Intercompose Panel for FTL Composer (/composer).
// Fast dopamine UI: smart preselected default recipe, instant live mainnet
// simulateTransaction CU/bytes pill, neutral Wallet Standard + Multi-Wallet Modal
// (Backpack, Solflare, Phantom, Coinbase, Brave, OKX, Glow, Wallet Standard),
// SHARE FLEX, and /pulse/api/ingest beacon. Zero Phantom-first bias, zero custody.

import { useCallback, useEffect, useState } from 'react'
import { VersionedTransaction } from '@solana/web3.js'
import { useComposerWallet } from './ComposerTx.web'
import { Icon, useToast } from './MarketUI.web'
import {
  HX402_DECODE_URL,
  HX402_MINT,
  PULSE_URL,
  buildFlexText,
  decodeBase64V0,
  emitPulseBeacon,
} from '@/lib/pulse-beacon'

const WALLET_PREF_KEY = 'holosol_sol_wallet'

interface DetectedWallet {
  id: string
  name: string
  icon?: string
  connect: () => Promise<string>
  signAndSend: (vtx: VersionedTransaction) => Promise<string>
  disconnect?: () => Promise<void>
}

interface RecipeMeta {
  id: string
  rank: number
  title: string
  shortLabel: string
  ctaLabel: string
  summary: string
  hops: string[]
  programIds: string[]
  feeDisclosure: string
}

interface CatalogPayload {
  counts: {
    totalPrograms: number
    fleetPrograms: number
    defiPrograms: number
    kashGenesisVaults: number
    recipes: number
  }
  recipes: RecipeMeta[]
  programs: Array<{
    programId: string
    slug: string
    name: string
    category: 'fleet' | 'defi'
  }>
}

interface SimBuildResponse {
  ok: boolean
  recipeId: string
  title: string
  shortLabel: string
  ctaLabel: string
  payer: string
  previewPayerUsed?: boolean
  transaction: string
  bytes: number
  maxBytes: number
  fitsSingleTx: boolean
  instructionsSummary: string[]
  programsUsed: Array<{ programId: string; name: string; category: string }>
  simulation: {
    ok: boolean
    err: unknown
    unitsConsumed: number | null
    feeLamports: number
    slot: number | null
  }
  disclosure: {
    feeDisclosure: string
    hx402Mint: string
  }
  error?: string
}

const NEUTRAL_WALLET_INSTALLS = [
  { name: 'Backpack', url: 'https://backpack.app/' },
  { name: 'Solflare', url: 'https://solflare.com/' },
  { name: 'Phantom', url: 'https://phantom.app/' },
  { name: 'Jupiter', url: 'https://jup.ag/wallet' },
  { name: 'dial.to Blink', url: 'https://dial.to/?action=solana-action:https://holosol.xyz/api/actions/lping-zap' },
] as const

const DEFAULT_RECIPES: RecipeMeta[] = [
  {
    id: 'sweep-torosol-starswar',
    rank: 1,
    title: 'Sweep/Unwind Raked LP -> Mint toroSOL (0% Sanctum) -> Stars War Bid',
    shortLabel: 'Sweep -> toroSOL -> Stars War',
    ctaLabel: '1-TAP SWEEP + MINT + BID',
    summary: 'lp-zap v4 (1 bp) + Sanctum 0% toroSOL mint + live Stars War bid in 1 unsigned v0 tx.',
    hops: ['lp-zap v4 (1 bp)', 'Sanctum 0% toroSOL', 'Stars War Bid'],
    programIds: ['ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ', 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY', 'Hbu4EByGc17GxHYyiazxDMvtL6VvKxV4aRsZW95uzfu7'],
    feeDisclosure: '1 bp lp-zap, 0% Sanctum deposit mint, 5% T22 toroSOL secondary transfer fee.',
  },
  {
    id: 'ftl-zap-torosol-clmm',
    rank: 2,
    title: 'FTL Top Pool Zap (1 bp) -> toroSOL/SOL 3m5V1Ufe CLMM LP',
    shortLabel: 'FTL 1 bp Zap -> 3m5V1Ufe CLMM',
    ctaLabel: '1-TAP ZAP + 3m5V1Ufe PREP',
    summary: 'Paired wSOL + 0% toroSOL mint calibrated to live Orca 3m5V1Ufe range + T22 harvest.',
    hops: ['lp-zap v4 wSOL', 'Sanctum 0% toroSOL', 'Orca 3m5V1Ufe + T22'],
    programIds: ['ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ', 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'],
    feeDisclosure: '1 bp lp-zap, 0% Sanctum mint, 30 bp Orca 3m5V1Ufe pool fee tier.',
  },
  {
    id: 'clmm-sol-usdc-kash-hedge',
    rank: 3,
    title: 'Concentrated SOL/USDC LP + Kash/Blender Squared-Curve Tail-Wing Hedge',
    shortLabel: 'SOL/USDC CLMM + Kash Hedge',
    ctaLabel: '1-TAP LP + KASH HEDGE',
    summary: 'lp-zap v4 + Orca SOL/USDC 4 bp swap + live Kash #1153 tail-wing hedge in 1 tx.',
    hops: ['lp-zap + Orca 4 bp', 'Kash #1153 Hedge', 'Blender Parity'],
    programIds: ['ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ', 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', 'Jr8Bd8efPfNYHW65vZrVzeLbYkzy1oo3QB3i8cYdDcy'],
    feeDisclosure: '4 bp Orca swap + 1 bp lp-zap + 100 bp Kash curve fee.',
  },
  {
    id: 'torosol-sanctum-quote-t22-harvest',
    rank: 4,
    title: 'Sanctum toroSOL Mint/Redeem + Jupiter/Orca Quote Check + T22 Harvest Crank',
    shortLabel: 'toroSOL Mint + Quote + T22 Harvest',
    ctaLabel: '1-TAP HARVEST + MINT',
    summary: 'Permissionless T22 HarvestWithheldTokensToMint + 0% Sanctum mint + live spread memo.',
    hops: ['T22 Harvest [26,4]', 'Sanctum 0% Mint', 'Orca vs NAV Memo'],
    programIds: ['TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY'],
    feeDisclosure: '0% Sanctum mint, 0.15% floor redeem, 5% T22 burn disclosed transparently.',
  },
  {
    id: 'hx402-terms-game-entry',
    rank: 5,
    title: 'HX402 On-Chain x402 Terms Check + Game Entry Combo',
    shortLabel: 'HX402 x402 Settle + Stars War',
    ctaLabel: '1-TAP HX402 + GAME ENTRY',
    summary: 'doublemint v2 x402_pay_accept (700 lamports -> X402Receipt PDA) + Stars War bid.',
    hops: ['doublemint disc 23', 'X402Receipt PDA', 'Stars War Bid'],
    programIds: ['HKiSnPXaozmjKS3LavS4ic6w5JghC15gQKX7RYAwC24V', 'Hbu4EByGc17GxHYyiazxDMvtL6VvKxV4aRsZW95uzfu7'],
    feeDisclosure: '700 lamports HX402 accepts[2] + X402Receipt rent + Stars War bid.',
  },
]

function extractPubkey(provider: any, res?: any): string | null {
  const pk = res?.publicKey ?? res?.accounts?.[0]?.address ?? provider?.publicKey
  if (!pk) return null
  if (typeof pk === 'string') return pk
  if (typeof pk.toBase58 === 'function') return pk.toBase58()
  return null
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function wrapLegacyProvider(id: string, name: string, provider: any): DetectedWallet {
  return {
    id,
    name,
    connect: async () => {
      const res = await provider.connect()
      const addr = extractPubkey(provider, res)
      if (!addr) throw new Error(`${name} did not return a public key`)
      return addr
    },
    signAndSend: async (vtx: VersionedTransaction) => {
      if (typeof provider.signAndSendTransaction === 'function') {
        const out = await provider.signAndSendTransaction(vtx, { preflightCommitment: 'confirmed' })
        const sig = typeof out === 'string' ? out : out?.signature
        if (!sig) throw new Error(`${name} did not return a signature`)
        return sig
      }
      if (typeof provider.signTransaction === 'function') {
        const signed = await provider.signTransaction(vtx)
        const raw = signed.serialize()
        const sendRes = await fetch('/api/composer/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ transaction: bytesToBase64(raw) }),
        })
        const sent = (await sendRes.json()) as { signature?: string; error?: string }
        if (!sendRes.ok || !sent?.signature) throw new Error(sent?.error || 'Relay failed')
        return sent.signature
      }
      throw new Error(`${name} does not support transaction signing`)
    },
    disconnect: typeof provider.disconnect === 'function' ? () => provider.disconnect() : undefined,
  }
}

function wrapWalletStandard(stdWallet: any): DetectedWallet | null {
  const features = stdWallet?.features
  if (!features) return null
  const connectFeat = features['standard:connect']
  const signAndSendFeat = features['solana:signAndSendTransaction']
  const signFeat = features['solana:signTransaction']
  if (!connectFeat || (!signAndSendFeat && !signFeat)) return null
  const name = String(stdWallet.name || 'Solana Wallet')
  const id = `std:${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`
  let activeAccount: any = stdWallet.accounts?.[0] ?? null

  return {
    id,
    name,
    icon: typeof stdWallet.icon === 'string' ? stdWallet.icon : undefined,
    connect: async () => {
      const res = await connectFeat.connect()
      activeAccount = res?.accounts?.[0] ?? stdWallet.accounts?.[0] ?? null
      const addr = activeAccount?.address
      if (!addr) throw new Error(`${name} did not expose a Solana account`)
      return String(addr)
    },
    signAndSend: async (vtx: VersionedTransaction) => {
      const acct = activeAccount ?? stdWallet.accounts?.[0]
      if (!acct) throw new Error(`${name} not connected`)
      const txBytes = vtx.serialize()
      if (signAndSendFeat) {
        const [out] = await signAndSendFeat.signAndSendTransaction({
          account: acct,
          transaction: txBytes,
          chain: 'solana:mainnet',
        })
        if (typeof out?.signature === 'string') return out.signature
        if (out?.signature instanceof Uint8Array) {
          // Encode signature bytes via base64 fallback only for display; standard wallets return base58 or 64B
          const { default: bs58 } = await import('bs58')
          return bs58.encode(out.signature)
        }
        throw new Error(`${name} did not return a signature`)
      }
      const [signed] = await signFeat.signTransaction({
        account: acct,
        transaction: txBytes,
        chain: 'solana:mainnet',
      })
      const sendRes = await fetch('/api/composer/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transaction: bytesToBase64(signed.signedTransaction) }),
      })
      const sent = (await sendRes.json()) as { signature?: string; error?: string }
      if (!sendRes.ok || !sent?.signature) throw new Error(sent?.error || 'Relay failed')
      return sent.signature
    },
    disconnect: features['standard:disconnect']
      ? () => features['standard:disconnect'].disconnect()
      : undefined,
  }
}

function discoverSolanaWallets(stdRegistry: any[]): DetectedWallet[] {
  if (typeof window === 'undefined') return []
  const byName = new Map<string, DetectedWallet>()
  const add = (w: DetectedWallet | null) => {
    if (!w) return
    const key = w.name.trim().toLowerCase()
    if (!byName.has(key)) byName.set(key, w)
  }

  // 1. Wallet Standard first (neutral discovery)
  for (const sw of stdRegistry) add(wrapWalletStandard(sw))

  // 2. Deduplicated legacy injected providers in alphabetical neutral order
  const win = window as unknown as Record<string, any>
  const probes: Array<[string, string, any]> = [
    ['backpack', 'Backpack', win.backpack?.solana ?? win.backpack],
    ['brave', 'Brave Wallet', win.braveSolana],
    ['coinbase', 'Coinbase Wallet', win.coinbaseSolana],
    ['glow', 'Glow', win.glowSolana],
    ['okx', 'OKX Wallet', win.okxwallet?.solana],
    ['phantom', 'Phantom', win.phantom?.solana],
    ['solflare', 'Solflare', win.solflare],
  ]
  for (const [id, label, prov] of probes) {
    if (prov && typeof prov.connect === 'function') add(wrapLegacyProvider(id, label, prov))
  }
  if (win.solana && typeof win.solana.connect === 'function') {
    const label = win.solana.isBackpack
      ? 'Backpack'
      : win.solana.isSolflare
        ? 'Solflare'
        : win.solana.isPhantom
          ? 'Phantom'
          : win.solana.isBraveWallet
            ? 'Brave Wallet'
            : 'Solana Wallet'
    add(wrapLegacyProvider(label.toLowerCase(), label, win.solana))
  }

  return [...byName.values()]
}

export default function IntercomposePanel() {
  const shellWallet = useComposerWallet()
  const toast = useToast()
  const [stdWallets, setStdWallets] = useState<any[]>([])
  const [detected, setDetected] = useState<DetectedWallet[]>([])
  const [activeWallet, setActiveWallet] = useState<{ wallet: DetectedWallet; address: string } | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [pendingExecuteAfterPick, setPendingExecuteAfterPick] = useState(false)

  const [catalog, setCatalog] = useState<CatalogPayload | null>(null)
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_RECIPES[0].id)
  const [sim, setSim] = useState<SimBuildResponse | null>(null)
  const [simLoading, setSimLoading] = useState(false)
  const [sending, setSending] = useState(false)
  const [txSig, setTxSig] = useState<string | null>(null)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [flexCopied, setFlexCopied] = useState(false)

  // Wallet Standard discovery + legacy provider scan
  useEffect(() => {
    if (typeof window === 'undefined') return
    const list: any[] = []
    const register = (...wallets: any[]) => {
      let changed = false
      for (const w of wallets) {
        if (w && w.features && !list.includes(w)) {
          list.push(w)
          changed = true
        }
      }
      if (changed) setStdWallets([...list])
      return () => {}
    }
    const navWallets = (navigator as any).wallets
    if (Array.isArray(navWallets)) {
      for (const item of navWallets) {
        if (typeof item === 'function') {
          try { item({ register }) } catch {}
        } else if (item?.features) {
          register(item)
        }
      }
    }
    const onRegister = (event: any) => {
      if (typeof event?.detail === 'function') {
        try { event.detail({ register }) } catch {}
      }
    }
    window.addEventListener('wallet-standard:register-wallet', onRegister as EventListener)
    try {
      window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register } }))
    } catch {}
    setDetected(discoverSolanaWallets(list))
    return () => {
      window.removeEventListener('wallet-standard:register-wallet', onRegister as EventListener)
    }
  }, [])

  useEffect(() => {
    setDetected(discoverSolanaWallets(stdWallets))
  }, [stdWallets])

  const connectedAddress = activeWallet?.address ?? shellWallet.address ?? null
  const connectedLabel = activeWallet?.wallet.name ?? shellWallet.name ?? null

  const recipes = catalog?.recipes?.length ? catalog.recipes : DEFAULT_RECIPES
  const activeRecipe = recipes.find((r) => r.id === selectedId) ?? recipes[0]
  const counts = catalog?.counts ?? {
    totalPrograms: 27,
    fleetPrograms: 19,
    defiPrograms: 8,
    kashGenesisVaults: 9,
    recipes: 5,
  }

  useEffect(() => {
    let alive = true
    void fetch('/api/composer/intercompose', { headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (alive && data?.ok) setCatalog(data as CatalogPayload)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const runPreviewSim = useCallback(async (recipeId: string, payerAddress: string | null) => {
    setSimLoading(true)
    setErrMsg(null)
    try {
      const res = await fetch('/api/composer/intercompose', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          recipeId,
          ...(payerAddress ? { payer: payerAddress } : {}),
          simulate: true,
        }),
      })
      const data = (await res.json()) as SimBuildResponse
      if (!res.ok || !data?.transaction) {
        setErrMsg(data?.error || 'Simulation preview failed')
        setSim(null)
      } else {
        setSim(data)
        emitPulseBeacon({
          kind: 'onchain_sim',
          slot: data.simulation?.slot ?? null,
          txSig: null,
        })
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : 'Simulation preview failed')
    } finally {
      setSimLoading(false)
    }
  }, [])

  useEffect(() => {
    setTxSig(null)
    void runPreviewSim(selectedId, connectedAddress)
  }, [selectedId, connectedAddress, runPreviewSim])

  const executeWithWallet = async (chosen: DetectedWallet) => {
    setSending(true)
    setErrMsg(null)
    try {
      const addr = await chosen.connect()
      setActiveWallet({ wallet: chosen, address: addr })
      try { window.localStorage.setItem(WALLET_PREF_KEY, chosen.name) } catch {}

      const buildRes = await fetch('/api/composer/intercompose', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          recipeId: activeRecipe.id,
          payer: addr,
          simulate: true,
        }),
      })
      const built = (await buildRes.json()) as SimBuildResponse
      if (!buildRes.ok || !built?.transaction) {
        throw new Error(built?.error || 'Could not build atomic combo tx')
      }
      setSim(built)

      const vtx = decodeBase64V0(built.transaction)
      const sig = await chosen.signAndSend(vtx)
      setTxSig(sig)
      toast(`Sent ${activeRecipe.shortLabel} via ${chosen.name}`)
      emitPulseBeacon({
        kind: 'ui_cta',
        slot: built.simulation?.slot ?? null,
        txSig: sig,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Wallet sign cancelled'
      setErrMsg(msg)
      toast(msg, true)
    } finally {
      setSending(false)
    }
  }

  const handlePrimaryCta = async () => {
    if (sending) return
    const latestWallets = discoverSolanaWallets(stdWallets)
    setDetected(latestWallets)

    // 1. Already connected via this panel
    if (activeWallet) {
      await executeWithWallet(activeWallet.wallet)
      return
    }

    // 2. Remembered preference in localStorage
    let savedName = ''
    try { savedName = window.localStorage.getItem(WALLET_PREF_KEY) || '' } catch {}
    if (savedName) {
      const match = latestWallets.find((w) => w.name.toLowerCase() === savedName.toLowerCase())
      if (match) {
        await executeWithWallet(match)
        return
      }
    }

    // 3. Exactly 1 installed wallet -> instant 1-tap connect + sign
    if (latestWallets.length === 1) {
      await executeWithWallet(latestWallets[0])
      return
    }

    // 4. Connected via shell signer fallback
    if (shellWallet.signer && shellWallet.address) {
      const shellWrapped: DetectedWallet = {
        id: 'shell-wallet',
        name: shellWallet.name || 'Connected Wallet',
        connect: async () => shellWallet.address!,
        signAndSend: async (vtx) => {
          const signedBytes = await shellWallet.signer!.sign(vtx.serialize())
          const sendRes = await fetch('/api/composer/send', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ transaction: bytesToBase64(signedBytes) }),
          })
          const sent = (await sendRes.json()) as { signature?: string; error?: string }
          if (!sendRes.ok || !sent?.signature) throw new Error(sent?.error || 'Relay failed')
          return sent.signature
        },
      }
      await executeWithWallet(shellWrapped)
      return
    }

    // 5. 2+ wallets installed OR 0 wallets installed -> open neutral Multi-Wallet Modal
    setPendingExecuteAfterPick(true)
    setModalOpen(true)
  }

  const handlePickWalletInModal = async (chosen: DetectedWallet) => {
    setModalOpen(false)
    const shouldExec = pendingExecuteAfterPick
    setPendingExecuteAfterPick(false)
    if (shouldExec) {
      await executeWithWallet(chosen)
      return
    }
    try {
      const addr = await chosen.connect()
      setActiveWallet({ wallet: chosen, address: addr })
      try { window.localStorage.setItem(WALLET_PREF_KEY, chosen.name) } catch {}
      toast(`Connected ${chosen.name}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Wallet connect failed'
      toast(msg, true)
    }
  }

  const handleDisconnect = async () => {
    try { await activeWallet?.wallet.disconnect?.() } catch {}
    setActiveWallet(null)
    try { window.localStorage.removeItem(WALLET_PREF_KEY) } catch {}
    setModalOpen(false)
  }

  const handleShareFlex = async () => {
    const text = buildFlexText({
      symbol: activeRecipe.shortLabel,
      slot: sim?.simulation?.slot ?? null,
      txSig,
      url: typeof window !== 'undefined' ? window.location.href : 'https://ftl.holosol.xyz/composer',
    })
    try {
      await navigator.clipboard.writeText(text)
      setFlexCopied(true)
      toast('Copied flex receipt')
      setTimeout(() => setFlexCopied(false), 2200)
    } catch {
      toast('Copy failed', true)
    }
  }

  const simCu = sim?.simulation?.unitsConsumed
  const simOk = Boolean(sim?.simulation?.ok)

  return (
    <section
      className="lq-panel"
      aria-label="Atomic Intercompose Recipes"
      style={{ marginBottom: 18, padding: 16, display: 'grid', gap: 12 }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="lq-eyebrow" style={{ margin: 0 }}>ATOMIC INTERCOMPOSE · 5 1-TX RECIPES</span>
          <span className="lq-composer-badge tone-good">
            <i />{counts.totalPrograms} PRE-LEARNED ({counts.fleetPrograms} FLEET + {counts.defiPrograms} DEFI · {counts.kashGenesisVaults} KASH VAULTS)
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {connectedAddress ? (
            <button
              type="button"
              className="lq-composer-chip is-active"
              onClick={() => {
                setPendingExecuteAfterPick(false)
                setModalOpen(true)
              }}
              title="Switch or disconnect wallet"
            >
              {connectedLabel ? `${connectedLabel} · ` : ''}{connectedAddress.slice(0, 4)}..{connectedAddress.slice(-4)}
            </button>
          ) : null}
          <a href={HX402_DECODE_URL} target="_blank" rel="noreferrer" className="lq-composer-badge tone-muted" style={{ textDecoration: 'none' }}>
            HX402 {HX402_MINT.slice(0, 6)}..{HX402_MINT.slice(-4)}
          </a>
          <a href={PULSE_URL} target="_blank" rel="noreferrer" className="lq-composer-badge tone-good" style={{ textDecoration: 'none' }}>
            PULSE LIVE
          </a>
        </div>
      </div>

      <div className="lq-composer-chips" role="group" aria-label="Choose atomic recipe">
        {recipes.map((r) => (
          <button
            key={r.id}
            type="button"
            className={`lq-composer-chip ${r.id === activeRecipe.id ? 'is-active' : ''}`}
            aria-pressed={r.id === activeRecipe.id}
            onClick={() => setSelectedId(r.id)}
          >
            #{r.rank} {r.shortLabel}
          </button>
        ))}
      </div>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '12px 14px',
          borderRadius: 8,
          border: '1px solid var(--lq-line)',
          background: 'var(--lq-bg)',
        }}
      >
        <div style={{ display: 'grid', gap: 6, flex: '1 1 320px', minWidth: 0 }}>
          <strong style={{ fontSize: 13 }}>{activeRecipe.title}</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            {activeRecipe.hops.map((hop, idx) => (
              <span key={idx} className="lq-composer-badge tone-muted">
                {idx + 1}. {hop}
              </span>
            ))}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span className={`lq-composer-badge ${simLoading ? 'tone-warn' : simOk ? 'tone-good' : 'tone-bad'}`}>
              <i />
              {simLoading
                ? 'SIMULATING MAINNET...'
                : simOk
                  ? `SIM OK · ${simCu ? `${simCu.toLocaleString()} CU` : 'VERIFIED'} · ${sim?.bytes ?? 0} B / 1,232 B`
                  : 'SIM CHECK READY'}
            </span>
            {sim?.simulation?.slot ? (
              <span className="lq-composer-badge tone-muted">
                SLOT #{sim.simulation.slot.toLocaleString()}
              </span>
            ) : null}
            <span className="lq-disclosure-line" style={{ fontSize: 10 }}>
              {sim?.disclosure?.feeDisclosure ?? activeRecipe.feeDisclosure}
            </span>
          </div>
          {errMsg ? <span className="lq-composer-warn">{errMsg}</span> : null}
          {txSig ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <span className="lq-composer-badge tone-good">
                <i />SLOT #{sim?.simulation?.slot?.toLocaleString() ?? 'LIVE'} · TX {txSig.slice(0, 6)}..{txSig.slice(-4)} · x402 VERIFIED · HX402
              </span>
              <a
                href={`https://solscan.io/tx/${txSig}`}
                target="_blank"
                rel="noreferrer"
                className="lq-composer-chip is-active"
                style={{ textDecoration: 'none' }}
              >
                SOLSCAN
              </a>
            </div>
          ) : null}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="lq-button lq-button-primary"
            disabled={sending}
            onClick={() => void handlePrimaryCta()}
          >
            <Icon name="wallet" size={15} />
            {sending ? 'SIGNING IN WALLET...' : activeRecipe.ctaLabel}
          </button>
          <button
            type="button"
            className="lq-button lq-button-sm"
            onClick={() => void handleShareFlex()}
          >
            {flexCopied ? 'COPIED FLEX ✓' : 'SHARE FLEX'}
          </button>
        </div>
      </div>

      {modalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Choose Solana Wallet"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            display: 'grid',
            placeItems: 'center',
            background: 'rgba(6, 10, 18, 0.78)',
            padding: 16,
          }}
          onClick={() => setModalOpen(false)}
        >
          <div
            className="lq-panel"
            style={{ width: '100%', maxWidth: 380, padding: 16, display: 'grid', gap: 10 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ fontSize: 13 }}>CHOOSE SOLANA WALLET</strong>
              <button type="button" className="lq-composer-mini" onClick={() => setModalOpen(false)} aria-label="Close wallet modal">
                ✕
              </button>
            </div>
            {detected.length > 0 ? (
              <div style={{ display: 'grid', gap: 8 }}>
                {detected.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className="lq-button"
                    style={{ justifyContent: 'space-between', width: '100%' }}
                    onClick={() => void handlePickWalletInModal(w)}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      {w.icon ? <img src={w.icon} alt="" width={18} height={18} style={{ borderRadius: 4 }} /> : <Icon name="wallet" size={15} />}
                      <strong>{w.name}</strong>
                    </span>
                    <span className="lq-composer-badge tone-good">DETECTED</span>
                  </button>
                ))}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                <span className="lq-disclosure-line">No browser Solana wallet detected. Install or open via Blink:</span>
                {NEUTRAL_WALLET_INSTALLS.map((item) => (
                  <a
                    key={item.name}
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    className="lq-button"
                    style={{ justifyContent: 'space-between', textDecoration: 'none', width: '100%' }}
                  >
                    <strong>{item.name}</strong>
                    <span className="lq-composer-badge tone-muted">OPEN</span>
                  </a>
                ))}
              </div>
            )}
            {activeWallet ? (
              <button type="button" className="lq-button lq-button-sm" onClick={() => void handleDisconnect()}>
                DISCONNECT {activeWallet.wallet.name}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
}
