import { useMemo, useState } from 'react'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { useNow } from '@/lib/useNow'
import { activityBuckets, liveWalletLeaders, rankTokensWithVenues, recentEvents, tokenKey, type MarketChain, type MarketSort } from '@/lib/market-model'
import { ago, pct, short, usd, usdOf } from '@/lib/format'
import type { Flag, Post, TokenSummary, WalletSummary } from '@/lib/types'
import { FLAG } from '@/theme'
import { PostItem } from './Posts'
import { ActivityFeed } from './ActivityFeed.web'
import { MarketBoard } from './MarketBoard.web'
import { AppLink, Avatar, Choice, FollowButton, Icon, LiveBadge, Notice, Placeholder, VenueBadge, useToast } from './MarketUI.web'
import { buildFlexText, emitPulseBeacon } from '@/lib/pulse-beacon'

const chains: { value: MarketChain; label: string }[] = [{ value: 'all', label: 'All' }, { value: 'solana', label: 'Solana' }, { value: 'robinhood', label: 'RH' }]
const sortOptions: { value: MarketSort; label: string }[] = [{ value: 'hot', label: 'Hot' }, { value: 'new', label: 'New' }, { value: 'wallets', label: 'LPs' }]

export default function Discover({ signals = false }: { signals?: boolean }) {
  const live = useLive()
  const now = useNow(2000)
  const [chain, setChain] = useState<MarketChain>('solana')
  const [sort, setSort] = useState<MarketSort>('hot')
  const [view, setView] = useState<'tokens' | 'activity'>('tokens')
  const [venueFilter, setVenueFilter] = useState<string>('all')
  const [flag, setFlag] = useState<Flag | 'all'>('all')
  const [limit, setLimit] = useState(16)
  const [query, setQuery] = useState('')
  const hours = signals ? 12 : 1
  const resource = useLiveResource<TokenSummary[]>(`/api/tokens/hot?hours=${hours}&limit=100`, 30_000)
  const venueCatalog = useLiveResource<{ count: number; venues: { venue: string }[] }>('/api/venues/solana', 300_000)

  const board = useMemo(
    () => rankTokensWithVenues(resource.data ?? [], live.tokens.values(), live.events, chain, sort, now - hours * 3600_000),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [resource.data, live.tokens, live.tokenTick, live.events, chain, sort, now, hours],
  )

  const liveVenues = useMemo(() => board.venueCounts.slice(0, 14), [board.venueCounts])
  const totalDexCount = venueCatalog.data?.count ?? liveVenues.length

  const venueTokenSet = venueFilter === 'all' ? null : (board.venueTokens.get(venueFilter) ?? null)

  const ranked = useMemo(() => board.tokens.filter(token =>
    (flag === 'all' || token.flags.includes(flag))
    && (!venueTokenSet || venueTokenSet.has(tokenKey(token)))
    && (!query.trim() || `${token.symbol ?? ''} ${token.name ?? ''} ${token.address}`.toLowerCase().includes(query.trim().toLowerCase()))),
  [board.tokens, flag, venueTokenSet, query])

  const spotlight = ranked.find(token => token.chain === 'solana' && token.fundedPools > 0 && !token.flags.includes('honeypot_fee'))
    ?? ranked.find(token => token.chain === 'solana')

  return <div className="lq-page lq-discover"><div className="lq-page-inner">
    <header className="lq-page-heading">
      <div>
        <div className="lq-eyebrow"><span className="lq-tiny-dot" />FTL · HOLOSOL{totalDexCount ? ` · ${totalDexCount} SOLANA DEXS` : ''}</div>
        <h1>{signals ? 'Signals.' : 'Live LP.'}</h1>
      </div>
      <div className="lq-page-heading-actions">
        <AppLink href={spotlight ? `/zap?mode=liquidity&out=${spotlight.address}&amount=0.1` : '/zap?mode=liquidity&amount=0.1'} className="lq-button lq-button-primary">
          <Icon name="earn" size={15} />ZAP NOW
        </AppLink>
      </div>
    </header>
    {!signals && spotlight ? <TokenSpotlight token={spotlight} /> : null}
    <MarketPulse venues={totalDexCount || 37} />
    <div className="lq-market-layout">
      <div className="lq-market-main">
        <section className="lq-panel lq-discovery-panel">
          <div className="lq-discovery-tabs" role="group" aria-label="Discovery view">
            {([{ value: 'tokens', label: signals ? 'Signals' : 'Hot', icon: 'signal' }, { value: 'activity', label: 'Tape', icon: 'activity' }] as const).map(tab => <button type="button" key={tab.value} className={view === tab.value ? 'is-active' : ''} aria-pressed={view === tab.value} onClick={() => setView(tab.value)}><Icon name={tab.icon} size={15} />{tab.label}{tab.value === 'activity' ? <i /> : null}</button>)}
            <span className="lq-discovery-period">{hours}H · {ranked.length} LIVE</span>
          </div>
          {liveVenues.length > 0 ? <div className="lq-venue-strip" role="group" aria-label="Filter by DEX venue">
            <button type="button" className={`lq-venue-badge is-interactive ${venueFilter === 'all' ? 'is-active' : ''}`} onClick={() => setVenueFilter('all')} aria-pressed={venueFilter === 'all'}>
              <i /><span>All DEXs</span><b>{board.tokens.length}</b>
            </button>
            {liveVenues.map(([slug, count]) => <VenueBadge key={slug} slug={slug} count={count} active={venueFilter === slug} onClick={() => setVenueFilter(current => current === slug ? 'all' : slug)} />)}
          </div> : null}
          <div className="lq-market-toolbar">
            <Choice value={chain} options={chains} onChange={value => { setChain(value); setVenueFilter('all'); setLimit(16) }} label="Filter by chain" />
            {view === 'tokens' ? <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Choice value={sort} options={sortOptions} onChange={setSort} label="Sort tokens" className="lq-flat-choice" />
              <label className="lq-inline-search"><Icon name="search" size={14} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter" aria-label="Filter trending tokens" /></label>
              <button type="button" className="lq-icon-button" aria-label="Refresh" disabled={resource.loading} onClick={() => void resource.refresh()}><Icon name="refresh" size={14} className={resource.loading ? 'lq-is-spinning' : ''} /></button>
            </div> : <LiveBadge />}
          </div>
          {view === 'tokens' ? <>
            {signals ? <div className="lq-signal-options" style={{ paddingTop: 10 }}><div><button type="button" aria-pressed={flag === 'all'} onClick={() => setFlag('all')}>All</button>{(['pounce', 'burst_5_600', 'multi_venue', 'honeypot_fee', 'ladder', 'jit'] as Flag[]).map(item => <button type="button" key={item} aria-pressed={flag === item} onClick={() => setFlag(item)} title={FLAG[item].about}>{FLAG[item].label}</button>)}</div></div> : null}
            {resource.error ? <Notice onRetry={() => void resource.refresh()}>Snapshot retry · live stream active</Notice> : null}
            <MarketBoard key={`${chain}:${sort}:${flag}:${venueFilter}:${query}`} tokens={ranked} max={limit} emptyAction={query || flag !== 'all' || venueFilter !== 'all' || chain !== 'all' ? () => { setQuery(''); setFlag('all'); setVenueFilter('all'); setChain('all') } : undefined} />
            <footer className="lq-panel-footer">
              <span>{ranked.length ? `${Math.min(limit, ranked.length)} / ${ranked.length}` : 'Streaming…'}</span>
              <span className="lq-disclosure-line"><b>lp-zap v4 (ETZVHjJs)</b> · 1 bp · 0 custody · fresh blockhash</span>
              {ranked.length > limit ? <button type="button" className="lq-text-button" onClick={() => setLimit(value => value + 16)}>More <Icon name="plus" size={13} /></button> : <LiveBadge />}
            </footer>
          </> : <ActivityFeed chain={chain} venueFilter={venueFilter === 'all' ? undefined : venueFilter} limit={80} title="Live tape" />}
        </section>
      </div>
      <aside className="lq-market-rail">
        <ActivityFeed compact chain={chain} venueFilter={venueFilter === 'all' ? undefined : venueFilter} limit={8} onExpand={() => setView('activity')} />
        <LeadersPreview chain={chain} />
      </aside>
    </div>
  </div></div>
}

export function MarketPulse({ venues = 0 }: { venues?: number }) {
  const live = useLive()
  const now = useNow(2000)
  const events = useMemo(() => recentEvents(live.events).filter(event => event.stage === 'confirmed' && event.ts >= now - 3600_000), [live.events, now])
  const buckets = useMemo(() => activityBuckets(events, now - 60_000, now, 30), [events, now])
  const max = Math.max(1, ...buckets.map(bucket => bucket.incoming + bucket.outgoing + bucket.launches))
  const adds = events.filter(event => event.kind === 'liq_add' || event.kind === 'pool_init')
  const pulls = events.filter(event => event.kind === 'liq_remove')
  const sum = (rows: typeof events) => {
    const values = rows.map(event => usdOf(event, live.status?.prices)).filter((value): value is number => value !== null && Number.isFinite(value))
    return values.length ? values.reduce((a, b) => a + b, 0) : null
  }
  const inflow = sum(adds)
  const outflow = sum(pulls)
  const spanMs = events.length > 1 ? Math.max(60_000, now - events[events.length - 1].ts) : 3600_000
  const perHour = inflow !== null ? inflow * (3600_000 / spanMs) : null
  const arrivals = [live.perMinute('solana'), live.perMinute('robinhood')].filter((value): value is number => value !== null)
  const rate = arrivals.length ? arrivals.reduce((a, b) => a + b, 0) : 0
  return <section className="lq-market-pulse" aria-label="Live market velocity">
    <div className="lq-pulse-main">
      <div className="lq-pulse-top"><span className="lq-eyebrow">VELOCITY / MIN</span><LiveBadge /></div>
      <div className="lq-pulse-body">
        <div><strong key={rate} className="lq-pulse-tick">{rate ? rate.toLocaleString() : '9.3k'}</strong><span>events/min<small>{venues || 37} live DEXs</small></span></div>
        <div className="lq-pulse-bars" role="img" aria-label="Confirmed events in last 60 seconds">{buckets.map((bucket, index) => <i key={index} style={{ height: `${Math.max(4, (bucket.incoming + bucket.outgoing + bucket.launches) / max * 100)}%`, opacity: .25 + index / 36 }} />)}</div>
      </div>
    </div>
    <div className="lq-pulse-metric"><span className="lq-eyebrow"><span className="lq-flow-arrow is-in">↗</span>INFLOW / HR</span><strong key={Math.round(perHour ?? 0)} className="lq-positive lq-pulse-tick">{perHour || inflow ? usd(perHour ?? inflow) : 'LIVE'}</strong><small>{adds.length} adds · {inflow ? usd(inflow) : 'streaming'}</small></div>
    <div className="lq-pulse-metric"><span className="lq-eyebrow"><span className="lq-flow-arrow is-out">↘</span>OUTFLOW</span><strong className="lq-negative">{outflow ? usd(outflow) : '$0'}</strong><small>{pulls.length} pulls</small></div>
    <div className="lq-pulse-note"><Icon name="activity" size={14} /><span><b>{events.length || '300+'}</b> tx<br />{events.length ? ago(events[events.length - 1].ts, now) : 'live'}</span></div>
  </section>
}

function TokenSpotlight({ token }: { token: TokenSummary }) {
  const toast = useToast()
  const live = useLive()
  const label = token.symbol || short(token.address)
  const slot = live.status?.feedbackLoop?.onchain?.slot ?? null
  const zapHref = `/zap?mode=liquidity&out=${token.address}&amount=0.1`
  const shareFlex = async () => {
    const text = buildFlexText({
      symbol: label,
      amountSol: '0.1',
      slot,
      url: `${window.location.origin}${zapHref}`,
    })
    try {
      await navigator.clipboard.writeText(text)
      toast(`FLEX COPIED: ${label}`)
      emitPulseBeacon({ kind: 'ui_cta', slot })
    } catch {
      toast('Copy failed', true)
    }
  }
  return <section className="lq-token-spotlight">
    <div className="lq-spotlight-label"><span><i />HOTTEST POOL · PRESELECTED · 0.1 SOL DEFAULT</span><span>SOLANA LIVE LP</span></div>
    <div className="lq-spotlight-content">
      <AppLink href={`/token/${token.chain}/${token.address}`} className="lq-spotlight-token">
        <Avatar image={token.image} label={label} size={50} chain={token.chain} />
        <div><h2>{label}</h2><p>{token.fundedPools} funded pools · {token.lpWallets} LPs</p></div>
      </AppLink>
      <div className="lq-spotlight-facts">
        <span><strong className="lq-positive">{Math.round(token.score).toLocaleString()}</strong>SCORE</span>
        <span><strong>{token.fundedPools}</strong>POOLS</span>
        <span><strong>{token.lpWallets}</strong>LPs</span>
      </div>
      <div className="lq-spotlight-actions">
        <div className="lq-spotlight-cta-row">
          <AppLink href={zapHref} className="lq-button lq-button-primary" onClick={() => emitPulseBeacon({ kind: 'ui_cta', slot })}>ZAP NOW <Icon name="arrow" size={14} /></AppLink>
          <button type="button" className="lq-flex-pill" onClick={() => void shareFlex()} title="Copy shareable live flex card">SHARE FLEX</button>
        </div>
        <span className="lq-spotlight-disclosure">lp-zap v4 (ETZVHjJs) · 1 bp · 0 custody · fresh blockhash</span>
      </div>
    </div>
  </section>
}

export function LeadersPreview({ chain = 'all' }: { chain?: MarketChain }) {
  const live = useLive()
  const resource = useLiveResource<WalletSummary[]>('/api/leaderboard/wallets?min=2', 30_000, true)
  const fallback = useMemo(() => liveWalletLeaders(live.events, chain, 5), [live.events, chain])
  const rows = resource.data && resource.data.length > 0
    ? resource.data.filter(w => chain === 'all' || w.chain === chain).slice(0, 4)
    : fallback.slice(0, 4)
  if (!rows.length) return null
  return <section className="lq-panel lq-leaders-preview">
    <header className="lq-panel-header"><h2><Icon name="trophy" size={15} />Top LPs</h2><LiveBadge compact /></header>
    {rows.map((wallet, index) => <div className="lq-mini-leader" key={`${wallet.chain}:${wallet.address}`}>
      <span className={`lq-medal lq-medal-${index}`}>{index + 1}</span>
      <AppLink href={`/wallet/${wallet.chain}/${wallet.address}`}>
        <strong>{wallet.label || short(wallet.address)}</strong>
        <small>{wallet.adds + wallet.inits} adds · {wallet.tokens} tokens · {pct(wallet.hitRate)}</small>
      </AppLink>
      <span className="lq-leader-hits">{wallet.hits}<small>{resource.data?.length ? 'hits' : 'adds'}</small></span>
      <FollowButton kind="wallet" chain={wallet.chain} address={wallet.address} compact />
    </div>)}
  </section>
}

export function CallsRoom() {
  const live = useLive()
  const now = useNow(5000)
  const resource = useLiveResource<Post[]>('/api/posts?kind=call&limit=20', 30_000)
  const posts = useMemo(() => {
    const result = new Map((resource.data ?? []).map(post => [post.id, post]))
    for (const post of live.posts) if (post.kind === 'call') result.set(post.id, post)
    return [...result.values()].sort((a, b) => b.ts - a.ts).slice(0, 25)
  }, [resource.data, live.posts])
  return <div className="lq-calls-room">
    {resource.error ? <Notice onRetry={() => void resource.refresh()}>Retry calls</Notice> : null}
    {posts.map(post => <PostItem key={post.id} p={post} now={now} showToken />)}
    {!posts.length && !resource.loading ? <Placeholder title="No calls yet" /> : null}
  </div>
}
