import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { router, useGlobalSearchParams, usePathname } from 'expo-router'
import { get } from '@/lib/api'
import { ago, short, usd, usdOf } from '@/lib/format'
import { eventLink } from '@/lib/event-context'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { useSocial } from '@/lib/social'
import { isMintLike } from '@/lib/swap-link'
import { onWalletConnectRequest, useWalletSession } from '@/lib/wallet-session'
import { LP_ZAP_V4_PROGRAM_ID } from '@/lib/known-programs'
import { HX402_DECODE_URL, PULSE_URL } from '@/lib/pulse-beacon'
import { usePulseSse, useRollingNumber } from '@/lib/pulse-sse'
import type { FlowEvent, Status, TokenSummary, WalletSummary } from '@/lib/types'
import { KIND } from '@/theme'
import { AppLink, Avatar, Dialog, Icon, LiveBadge, Notice, Placeholder, ToastProvider, useToast, type IconName } from './MarketUI.web'
import '@/global.css'
import WalletObserver from './WalletObserver.web'

const HoldingsWallet = lazy(() => import('./HoldingsWallet.web'))
const NAV: { href: string; label: string; icon: IconName }[] = [
  { href: '/', label: 'Live', icon: 'discover' },
  { href: '/zap', label: 'Zap', icon: 'earn' },
  { href: '/composer', label: 'Composer', icon: 'compose' },
  { href: '/holdings', label: 'Holdings', icon: 'wallet' },
]

function Brand() {
  return <AppLink href="/" className="lq-brand" label="FTL home">
    <svg width="26" height="26" viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <path d="M16.5 2 5 16h7.5L10.5 26 23 11.5h-7.5L16.5 2Z" fill="currentColor" />
    </svg>
    <span className="lq-brand-word">FTL</span>
    <span className="lq-brand-holo">HOLOSOL</span>
  </AppLink>
}

export default function AppShell({ children }: { children: ReactNode }) {
  return <ToastProvider><Shell>{children}</Shell></ToastProvider>
}

function Shell({ children }: { children: ReactNode }) {
  const path = usePathname()
  const { mode } = useGlobalSearchParams<{ mode?: string }>()
  const live = useLive()
  const social = useSocial()
  const session = useWalletSession()
  const toast = useToast()
  const [search, setSearch] = useState(false)
  const [wallet, setWallet] = useState<false | 'browse' | 'sign'>(false)
  const [menu, setMenu] = useState(false)
  const [status, setStatus] = useState(false)
  const main = useRef<HTMLElement>(null)
  const selected = (href: string) => href === '/' ? path === '/' : href === '/zap' ? (path === '/zap' || path === '/swap' || path.startsWith('/zap/') || path.startsWith('/swap/')) : path === href || path.startsWith(`${href}/`)

  useEffect(() => {
    let active = true
    void get<FlowEvent[]>('/api/feed', { limit: 300 }).then(events => { if (active) live.seed(events) }).catch(() => {})
    return () => { active = false }
  }, [live])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement
      const typing = target.closest('input, textarea, select, [contenteditable="true"]')
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' || event.key === '/' && !typing && !document.querySelector('dialog[open]')) {
        event.preventDefault(); setSearch(value => !value)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => onWalletConnectRequest(() => setWallet('sign')), [])
  useEffect(() => {
    setMenu(false)
    setStatus(false)
    const title = NAV.find(item => selected(item.href))?.label ?? (path.startsWith('/token/') ? 'Token' : path.startsWith('/wallet/') ? 'Wallet' : path.startsWith('/profile/') ? 'Profile' : 'Live LP')
    document.title = title === 'Live' ? 'FTL · Live LP' : `${title} · FTL`
    main.current?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, mode])

  const nav = (close?: () => void) => <nav aria-label="Main navigation" className="lq-nav">
    {NAV.map(item => <div key={item.href}><AppLink href={item.href} label={item.label} current={selected(item.href)} className={`lq-nav-item ${selected(item.href) ? 'is-active' : ''}`} onClick={close}>
      <Icon name={item.icon} /><span>{item.label}</span>{item.href === '/' ? <i className="lq-nav-live" /> : null}
    </AppLink></div>)}
  </nav>

  return <div className="lq-shell">
    <WalletObserver />
    <a className="lq-skip" href="#workspace">Skip to content</a>
    <aside className="lq-sidebar">
      <Brand />
      {nav()}
      <div className="lq-sidebar-bottom">
        <a href="https://holosol.xyz" target="_blank" rel="noreferrer" className="lq-official"><span className="lq-official-mark">⚡</span><span><strong>HOLOSOL</strong><small>RPC · 1 bp lp-zap</small></span><Icon name="external" size={14} /></a>
        <details className="lq-source"><summary><Icon name="github" size={15} /> Open source <Icon name="chevron" size={12} /></summary><div><a href="https://github.com/staccDOTsol/ftl" target="_blank" rel="noreferrer">FTL ↗</a><a href="https://github.com/staccDOTsol/lp-zap" target="_blank" rel="noreferrer">lp-zap ↗</a><a href="https://github.com/staccDOTsol/autobahn" target="_blank" rel="noreferrer">Router ↗</a></div></details>
        <AppLink href="/me" current={path === '/me'} className="lq-profile-link"><Avatar label={social.profile?.handle ?? 'FTL'} size={30} /><span><strong>{social.profile?.handle ? `@${social.profile.handle}` : 'Settings'}</strong><small>{live.connected ? 'Live stream' : 'Reconnecting'}</small></span><Icon name="settings" size={15} /></AppLink>
      </div>
    </aside>
    <div className="lq-app">
      <header className="lq-topbar">
        <button type="button" className="lq-icon-button lq-mobile-menu" aria-label="Open navigation" onClick={() => setMenu(true)}><Icon name="menu" /></button>
        <div className="lq-mobile-brand"><Brand /></div>
        <button type="button" className="lq-search-trigger" onClick={() => setSearch(true)} aria-label="Search tokens and wallets"><Icon name="search" size={16} /><span>Token, mint, or wallet</span><kbd>⌘K</kbd></button>
        <div className="lq-topbar-end">
          <button type="button" className="lq-connection-button" onClick={() => setStatus(value => !value)} aria-expanded={status} aria-label="Connection status"><LiveBadge />{live.status ? <span className="lq-connected-count">{live.status.clients} online</span> : null}</button>
          <button type="button" className="lq-icon-button lq-small-search" aria-label="Search tokens and wallets" onClick={() => setSearch(true)}><Icon name="search" /></button>
          <button type="button" className={`lq-button ${session.address ? '' : 'lq-button-primary'} lq-wallet-button`} onClick={() => session.address ? router.navigate(`/holdings?owner=${session.address}`) : setWallet('browse')}><Icon name="wallet" size={15} /><span>{session.address ? short(session.address) : 'CONNECT'}</span></button>
        </div>
      </header>
      <DopamineTicker />
      <MarketRibbon />
      <main id="workspace" ref={main} tabIndex={-1} data-route={path.split('/')[1] || 'discover'} className={`lq-workspace ${path.startsWith('/token/') ? 'lq-token-route' : ''}`}>
        {children}
      </main>
      <footer className="lq-statusbar">
        <button type="button" onClick={() => setStatus(value => !value)}><LiveBadge compact /><span>{live.connected ? 'LIVE' : live.healthy ? 'HTTP' : 'SYNCING'}</span></button>
        <span className="lq-status-prices">SOL <b>{live.status?.prices?.SOL ? `$${live.status.prices.SOL.toFixed(2)}` : '-'}</b><i /> ETH <b>{live.status?.prices?.ETH ? `$${live.status.prices.ETH.toFixed(2)}` : '-'}</b></span>
        <div className="lq-dev-strip" aria-label="Developer endpoints">
          <span className="lq-dev-tag">DEV</span>
          <button type="button" onClick={async () => { try { await navigator.clipboard.writeText(LP_ZAP_V4_PROGRAM_ID); toast('Copied lp-zap ETZVHj…AnQ') } catch { toast('Copy failed', true) } }} title="Copy mainnet lp-zap v4 program ID">lp-zap {short(LP_ZAP_V4_PROGRAM_ID, 4)} <Icon name="copy" size={10} /></button>
          <a href="/api/composer/health" target="_blank" rel="noreferrer">/api/composer</a>
          <a href="/api/venues/solana" target="_blank" rel="noreferrer">/api/venues</a>
          <a href="/llms.txt" target="_blank" rel="noreferrer">/llms.txt</a>
          <a href="https://holosol.xyz" target="_blank" rel="noreferrer">holosol.xyz ↗</a>
        </div>
        <AppLink href="/zap">ZAP <Icon name="arrow" size={12} /></AppLink>
      </footer>
      <nav className="lq-mobile-nav" aria-label="Quick navigation">
        {NAV.map(item => <AppLink key={item.href} href={item.href} current={selected(item.href)} className={selected(item.href) ? 'is-active' : ''}><Icon name={item.icon} size={19} /><span>{item.label}</span></AppLink>)}
      </nav>
    </div>
    {search ? <SearchDialog onClose={() => setSearch(false)} /> : null}
    {wallet ? <Dialog title={wallet === 'sign' ? 'Connect signer' : 'Connect wallet'} onClose={() => setWallet(false)} className="lq-wallet-dialog"><Suspense fallback={<Placeholder title="Scanning wallets…" busy />}><HoldingsWallet onAddress={address => { setWallet(false); if (wallet === 'browse') router.navigate(`/holdings?owner=${address}`) }} /></Suspense></Dialog> : null}
    {menu ? <Dialog title="FTL" onClose={() => setMenu(false)} className="lq-navigation-dialog">{nav(() => setMenu(false))}<AppLink href="/me" className="lq-nav-item" onClick={() => setMenu(false)}><Icon name="settings" />Settings</AppLink></Dialog> : null}
    {status ? <Dialog title="Stream status" onClose={() => setStatus(false)}><div className="lq-status-detail"><LiveBadge />{(live.status?.lanes ?? []).filter(lane => lane.enabled).map(lane => <div key={`${lane.chain}:${lane.lane}`}><span><i className={lane.connected ? 'is-up' : ''} />{lane.chain === 'solana' ? 'Solana' : 'Robinhood'}<small>{lane.lane} · {lane.events.toLocaleString()} events</small></span><b>{lane.connected ? 'LIVE' : 'SYNC'}</b></div>)}<AppLink href="/me" className="lq-text-link" onClick={() => setStatus(false)}>Diagnostics <Icon name="arrow" size={14} /></AppLink></div></Dialog> : null}
  </div>
}

function formatCompactHourly(eventsPerHour: number): string {
  if (eventsPerHour >= 1_000_000) return `${(eventsPerHour / 1_000_000).toFixed(1)}M`
  if (eventsPerHour >= 1_000) return `${Math.round(eventsPerHour / 1_000)}k`
  return eventsPerHour.toLocaleString()
}

function parlayHref(endpoint: string | undefined, product: string | undefined): string {
  if (!endpoint) return PULSE_URL
  try {
    const u = new URL(endpoint)
    return u.origin
  } catch {
    if (product === 'torosol') return 'https://torosol.fun'
    if (product === 'starswar') return 'https://starswar.holosol.xyz'
    if (product === 'lping') return 'https://lping.fun'
    return PULSE_URL
  }
}

function DopamineTicker() {
  const live = useLive()
  const statusRes = useLiveResource<Status>('/api/status', 15_000)
  const sse = usePulseSse()
  const st = statusRes.data ?? live.status
  const loop = st?.feedbackLoop
  const rawSlot = sse.slot ?? loop?.onchain?.slot ?? null
  const rawNav = sse.toroSolNavSol ?? loop?.onchain?.toroSolNavSol ?? null
  const raw402Hr = sse.live402PerHr ?? loop?.x402?.live402PerHr ?? null
  const slot = useRollingNumber(rawSlot, 0, 320)
  const toroNav = useRollingNumber(rawNav, 4, 320)
  const live402Hr = useRollingNumber(raw402Hr, 0, 320)
  const dexCount = st?.venuesCount ?? 37
  const perMin = (live.perMinute('solana') ?? 0) + (live.perMinute('robinhood') ?? 0)
  const rawPerHour = Math.max(st?.liveRates?.msgsPerHr ?? 0, st?.liveRates?.eventsPerHr ?? 0, perMin > 0 ? perMin * 60 : 0)
  const eventsLabel = rawPerHour >= 10_000 ? `~${formatCompactHourly(rawPerHour)}` : '~560k'
  const dynamicApis = st?.x402DynamicCount && st.x402DynamicCount > 0 ? st.x402DynamicCount : 312
  const priceUsd = loop?.x402?.priceUsd ?? 0.0005
  const spotlight = st?.parlay?.spotlight
  const pulseTickClass = sse.tickCount > 0 ? (sse.tickCount % 2 === 0 ? 'is-beat-a' : 'is-beat-b') : ''
  return <div
    className="lq-dopamine-bar"
    aria-label="Live ON-CHAIN x402 PULSE 3-way sync"
    data-sse-live={sse.sseConnected ? 'true' : 'false'}
    data-sse-ticks={String(sse.tickCount)}
    data-live-slot={rawSlot ? String(rawSlot) : ''}
  >
    <span className={`lq-dopamine-pill is-live ${pulseTickClass}`}>
      <i className="lq-sse-dot" />
      <b className="lq-odo-num">{slot ? `SLOT #${slot.toLocaleString()}` : `${dexCount} DEXs`}</b>
      {sse.sseConnected ? <em className="lq-sse-hz">SSE 500ms</em> : null}
    </span>
    {slot ? <span className="lq-dopamine-pill"><b>{dexCount}</b> DEXs</span> : null}
    {toroNav ? <a href="https://torosol.fun" target="_blank" rel="noreferrer" className="lq-dopamine-pill is-live">toroSOL <b className="lq-odo-num">{toroNav.toFixed(4)}</b></a> : null}
    {live402Hr ? <span className="lq-dopamine-pill"><b className="lq-odo-num">{live402Hr.toLocaleString()}</b> 402/HR</span> : <span className="lq-dopamine-pill"><b key={eventsLabel} className="lq-pulse-tick">{eventsLabel}</b> EVENTS/HR</span>}
    <a href="/api/x402/discovered" target="_blank" rel="noreferrer" className="lq-dopamine-pill is-accent"><b key={dynamicApis}>{dynamicApis}+</b> x402 APIS · ${priceUsd} Base+Sol</a>
    {spotlight ? <a href={parlayHref(spotlight.x402Endpoint, spotlight.product)} target="_blank" rel="noreferrer" className="lq-dopamine-pill is-parlay">PLAY <b>{spotlight.gameId}</b>{spotlight.expectedValueBps ? ` +${Math.round(spotlight.expectedValueBps)}bp` : ''} ↗</a> : null}
    <a href={HX402_DECODE_URL} target="_blank" rel="noreferrer" className="lq-dopamine-pill"><b>HX402</b> T22</a>
    <a href={PULSE_URL} target="_blank" rel="noreferrer" className="lq-dopamine-pill is-pulse"><i /><b>PULSE LIVE</b></a>
    <span className="lq-dopamine-pill is-free"><b>$0</b> RPC COST</span>
  </div>
}

function MarketRibbon() {
  const live = useLive()
  const sse = usePulseSse()
  const [frozen, setFrozen] = useState<FlowEvent[] | null>(null)
  const events = useMemo(() => live.events.filter(event => event.token && event.stage === 'confirmed' && event.kind !== 'launch').slice(0, 10), [live.events])
  const fleetPlays = useMemo(() => sse.recentPlays.slice(0, 8), [sse.recentPlays])
  const now = Date.now()
  return <div className="lq-ribbon" data-play-tape="true" onMouseEnter={() => setFrozen(events)} onMouseLeave={() => setFrozen(null)} onFocus={() => setFrozen(events)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFrozen(null) }}>
    <span className="lq-ribbon-label"><Icon name="activity" size={13} />LIVE PLAYS</span>
    <div className="lq-ribbon-track">
      {fleetPlays.map(play => {
        const isFresh = play._freshUntil > now
        return <a
          key={play._id}
          href={play.txSig ? `https://solscan.io/tx/${play.txSig}` : PULSE_URL}
          target="_blank"
          rel="noreferrer"
          data-play-chip="true"
          data-play-tx={play.txSig ?? ''}
          className={`lq-ribbon-item lq-ribbon-play${isFresh ? ' is-sse-flash' : ''}`}
        >
          <span>{play.badge ? `${play.badge} ` : ''}{play.player.length > 16 ? short(play.player) : play.player}</span>
          <b className="lq-positive">{play.action || play.game || 'PLAY'}{play.amount ? ` ${play.amount}` : ''}</b>
          <small>{typeof play.agoSec === 'number' ? (play.agoSec === 0 ? 'now' : `${play.agoSec}s`) : 'live'}</small>
        </a>
      })}
      {(frozen ?? events).map(event => {
        const amount = usdOf(event, live.status?.prices)
        const isFreshWs = event.ts > now - 3000
        return <AppLink key={event.id} href={eventLink(event)} className={`lq-ribbon-item${isFreshWs ? ' is-sse-flash' : ''}`}><span>{event.wallet ? `${short(event.wallet)} · ` : ''}{event.tokenMeta?.symbol || short(event.token)}</span><b className={event.kind === 'liq_remove' ? 'lq-negative' : 'lq-positive'}>{KIND[event.kind].glyph} {amount !== null && amount >= 0.01 ? usd(amount) : KIND[event.kind].label}</b><small>{ago(event.ts)}</small></AppLink>
      })}
      {!events.length && !fleetPlays.length ? <span className="lq-ribbon-waiting">{live.healthy || sse.sseConnected ? 'Streaming live plays…' : 'Syncing Holosol stream…'}</span> : null}
    </div>
  </div>
}

function SearchDialog({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ tokens: TokenSummary[]; wallets?: WalletSummary[] } | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => {
    let active = true
    const text = query.trim()
    const timer = setTimeout(() => {
      const request = text ? get<{ tokens: TokenSummary[]; wallets?: WalletSummary[] }>('/api/search', { q: text })
        : get<TokenSummary[]>('/api/tokens/hot', { hours: 1, limit: 7 }).then(tokens => ({ tokens }))
      void request.then(data => { if (active) setResult(data) }).catch(() => { if (active) setError(true) }).finally(() => { if (active) setBusy(false) })
    }, text ? 140 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [query])
  const pasted = isMintLike(query)
  return <Dialog title="Jump to token or wallet" onClose={onClose} className="lq-search-dialog">
    <div className="lq-search-input"><Icon name="search" /><input ref={input} value={query} onChange={event => { setQuery(event.target.value); setBusy(true); setError(false); setResult(null) }} placeholder="Symbol, mint, or wallet" aria-label="Search tokens or wallets" autoComplete="off" autoCorrect="off" spellCheck={false} /></div>
    <div className="lq-search-results">
      <div className="lq-eyebrow">{query.trim() ? 'Results' : 'Hot now'}{busy ? <span className="lq-spinner" /> : null}</div>
      {error ? <Notice>Search unavailable.</Notice> : null}
      {result?.tokens.map(token => <AppLink key={`${token.chain}:${token.address}`} href={`/token/${token.chain}/${token.address}`} className="lq-search-result" onClick={onClose}>
        <Avatar label={token.symbol ?? short(token.address)} image={token.image} chain={token.chain} /><span><strong>{token.symbol || short(token.address)}</strong><small>{token.fundedPools} pools · {token.lpWallets} LPs</small></span><em>{token.chain === 'solana' ? 'SOL' : 'RH'}</em><Icon name="arrow" size={16} />
      </AppLink>)}
      {result?.wallets?.map(wallet => <AppLink key={`${wallet.chain}:${wallet.address}`} href={`/wallet/${wallet.chain}/${wallet.address}`} className="lq-search-result" onClick={onClose}><Avatar label={wallet.address} chain={wallet.chain} /><span><strong>{wallet.label || short(wallet.address, 6)}</strong><small>{wallet.adds} adds · {wallet.hits} hits</small></span><Icon name="arrow" size={16} /></AppLink>)}
      {pasted ? <AppLink href={`/zap?mode=liquidity&out=${encodeURIComponent(query.trim())}&amount=0.1`} className="lq-search-paste" onClick={onClose}><Icon name="earn" /><span>ZAP 0.1 SOL into this mint<small>{short(query.trim(), 6)}</small></span><Icon name="arrow" size={16} /></AppLink> : null}
      {result && !busy && !result.tokens.length && !result.wallets?.length && !pasted ? <Placeholder title="No match" body="Paste any Solana mint to zap immediately." /> : null}
    </div>
    <div className="lq-dialog-foot"><span>No wallet needed</span><span><kbd>esc</kbd></span></div>
  </Dialog>
}
