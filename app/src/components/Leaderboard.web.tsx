import { useMemo, useState } from 'react'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { pct, short } from '@/lib/format'
import type { CallerSummary, WalletSummary } from '@/lib/types'
import { liveWalletLeaders, type MarketChain } from '@/lib/market-model'
import { ActivityFeed } from './ActivityFeed.web'
import { AppLink, Avatar, Choice, FollowButton, Icon, LiveBadge, Notice, Placeholder } from './MarketUI.web'

type Order = 'hits' | 'rate' | 'entries'
export default function Leaderboard() {
  const [kind, setKind] = useState<'wallets' | 'callers'>('wallets')
  const [chain, setChain] = useState<MarketChain>('solana')
  const [order, setOrder] = useState<Order>('hits')
  const [query, setQuery] = useState('')
  const live = useLive()
  const wallets = useLiveResource<WalletSummary[]>('/api/leaderboard/wallets?min=2', 30_000, true)
  const callers = useLiveResource<CallerSummary[]>('/api/leaderboard/callers', 30_000, true)
  const [heldWallets, setHeldWallets] = useState<WalletSummary[] | null>(null)
  const walletSource = useMemo(() => (wallets.data && wallets.data.length > 0 ? wallets.data : liveWalletLeaders(live.events, chain, 40)), [wallets.data, live.events, chain])
  const ranked = useMemo(() => walletSource.filter(wallet => (chain === 'all' || wallet.chain === chain) && `${wallet.label ?? ''} ${wallet.address}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => (order === 'rate' ? b.hitRate - a.hitRate : order === 'entries' ? b.tokens - a.tokens : b.hits - a.hits) || b.hits - a.hits || b.tokens - a.tokens), [walletSource, chain, order, query])
  const people = useMemo(() => [...(callers.data ?? [])].filter(caller => `${caller.profile.handle ?? ''} ${caller.profile.pubkey}`.toLowerCase().includes(query.toLowerCase())).sort((a, b) => (order === 'rate' ? b.hitRate - a.hitRate : order === 'entries' ? b.calls - a.calls : b.hits - a.hits) || b.hits - a.hits), [callers.data, order, query])
  const leader = ranked[0]
  const source = kind === 'wallets' ? wallets : callers

  return <div className="lq-page lq-leaderboard"><div className="lq-page-inner">
    <header className="lq-page-heading">
      <div><div className="lq-eyebrow"><Icon name="trophy" size={13} />FTL · TOP LPs</div><h1>Leaders.</h1></div>
      <LiveBadge />
    </header>
    {kind === 'wallets' && leader ? <section className="lq-leader-spotlight">
      <div className="lq-leader-insignia" aria-hidden="true"><Icon name="trophy" size={26} /><span>01</span></div>
      <div className="lq-leader-spotlight-name">
        <div className="lq-eyebrow">#1 {order === 'hits' ? 'HITS' : order === 'rate' ? 'HIT RATE' : 'EARLY'}</div>
        <AppLink href={`/wallet/${leader.chain}/${leader.address}`}><h2>{leader.label || short(leader.address, 6)}<Icon name="external" size={15} /></h2></AppLink>
      </div>
      <div className="lq-spotlight-stat"><strong>{leader.hits}</strong><small>hits</small></div>
      <div className="lq-spotlight-stat"><strong>{pct(leader.hitRate)}</strong><small>{leader.tokens} early</small></div>
      <FollowButton kind="wallet" chain={leader.chain} address={leader.address} />
    </section> : null}
    <div className="lq-market-layout"><section className="lq-panel lq-leaderboard-panel">
      <div className="lq-leader-toolbar"><Choice label="Leaderboard type" value={kind} onChange={value => { setKind(value); setHeldWallets(null) }} options={[{ value: 'wallets', label: 'LP Wallets', icon: 'wallet' }, { value: 'callers', label: 'Callers', icon: 'users' }]} /><button type="button" className="lq-icon-button" aria-label="Refresh" disabled={source.loading} onClick={() => void source.refresh()}><Icon name="refresh" size={14} className={source.loading ? 'lq-is-spinning' : ''} /></button></div>
      <div className="lq-leader-subtoolbar">{kind === 'wallets' ? <Choice label="Chain" value={chain} onChange={value => { setChain(value); setHeldWallets(null) }} options={[{ value: 'all', label: 'All' }, { value: 'solana', label: 'Solana' }, { value: 'robinhood', label: 'RH' }]} /> : <span className="lq-eyebrow">GRADUATION SCORED</span>}<label className="lq-inline-search"><Icon name="search" size={14} /><input value={query} onChange={event => { setQuery(event.target.value); setHeldWallets(null) }} placeholder="Filter" aria-label="Filter leaderboard" /></label></div>
      {source.error ? <Notice onRetry={() => void source.refresh()}>Retry</Notice> : null}
      <div className="lq-leader-table-scroll"><table className="lq-leader-table"><thead><tr><th scope="col">#</th><th scope="col">{kind === 'wallets' ? 'Wallet' : 'Caller'}</th>{([{ order: 'hits', label: 'Hits' }, { order: 'entries', label: kind === 'wallets' ? 'Early' : 'Calls' }, { order: 'rate', label: 'Rate' }] as const).map(column => <th key={column.order} scope="col" aria-sort={order === column.order ? 'descending' : 'none'} className={column.order === 'entries' ? 'lq-entries-column' : ''}><button type="button" onClick={() => { setOrder(column.order); setHeldWallets(null) }}>{column.label}{order === column.order ? ' ↓' : ''}</button></th>)}<th scope="col"><span className="lq-sr-only">Follow</span></th></tr></thead>
        <tbody onMouseEnter={() => setHeldWallets(ranked)} onMouseLeave={() => setHeldWallets(null)} onFocus={() => setHeldWallets(ranked)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setHeldWallets(null) }}>
          {kind === 'wallets' ? (heldWallets ?? ranked).map((wallet, index) => <tr key={`${wallet.chain}:${wallet.address}`}><td><span className={`lq-table-rank lq-medal-${index}`}>{index < 3 ? <Icon name="trophy" size={14} /> : null}{String(index + 1).padStart(2, '0')}</span></td><td><AppLink href={`/wallet/${wallet.chain}/${wallet.address}`} className="lq-leader-identity"><Avatar label={wallet.address.slice(-2)} size={30} chain={wallet.chain} /><span><strong>{wallet.label || short(wallet.address, 5)}</strong><small>{wallet.adds} adds</small></span></AppLink></td><td className="lq-positive">{wallet.hits}</td><td className="lq-entries-column">{wallet.tokens}</td><td><span className="lq-hit-rate">{pct(wallet.hitRate)}<i><b style={{ width: `${Math.min(100, Math.max(0, wallet.hitRate * 100))}%` }} /></i></span></td><td><FollowButton kind="wallet" chain={wallet.chain} address={wallet.address} compact /></td></tr>)
            : people.map((caller, index) => <tr key={caller.profile.pubkey}><td><span className={`lq-table-rank lq-medal-${index}`}>{String(index + 1).padStart(2, '0')}</span></td><td><AppLink href={`/profile/${caller.profile.pubkey}`} className="lq-leader-identity"><Avatar label={caller.profile.handle || caller.profile.pubkey} size={30} /><span><strong>{caller.profile.handle ? `@${caller.profile.handle}` : short(caller.profile.pubkey)}</strong></span></AppLink></td><td className="lq-positive">{caller.hits}</td><td className="lq-entries-column">{caller.calls}</td><td>{pct(caller.hitRate)}</td><td><FollowButton kind="user" chain="solana" address={caller.profile.pubkey} compact /></td></tr>)}
        </tbody></table></div>
      {(kind === 'wallets' ? ranked.length === 0 : people.length === 0) ? <Placeholder title={source.loading ? 'Loading leaders…' : 'No matches'} busy={source.loading} /> : null}
    </section><aside className="lq-market-rail"><ActivityFeed compact limit={8} /></aside></div>
  </div></div>
}
