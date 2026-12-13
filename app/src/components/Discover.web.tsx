import { useMemo, useState } from 'react'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { useNow } from '@/lib/useNow'
import { activityBuckets, rankTokens, recentEvents, type MarketChain, type MarketSort } from '@/lib/market-model'
import { ago, pct, short, usd, usdOf } from '@/lib/format'
import type { Flag, Post, TokenSummary, WalletSummary } from '@/lib/types'
import { FLAG } from '@/theme'
import { PostItem } from './Posts'
import { ActivityFeed } from './ActivityFeed.web'
import { MarketBoard } from './MarketBoard.web'
import { AppLink, Avatar, Choice, FollowButton, Icon, LiveBadge, Notice, Placeholder, VenueBadge } from './MarketUI.web'

const chains: { value: MarketChain; label: string }[] = [{ value: 'all', label: 'All' }, { value: 'solana', label: 'Solana' }, { value: 'robinhood', label: 'RH' }]
const sortOptions: { value: MarketSort; label: string }[] = [{ value: 'hot', label: 'Hot' }, { value: 'new', label: 'New' }, { value: 'wallets', label: 'LPs' }]

export default function Discover({ signals = false }: { signals?: boolean }) {
  const live = useLive()
  const now = useNow(2000)
  const [chain, setChain] = useState<MarketChain>('solana')
  const [sort, setSort] = useState<MarketSort>('hot')
  const [view, setView] = useState<'tokens' | 'activity' | 'calls'>('tokens')
  const [venueFilter, setVenueFilter] = useState<string>('all')
  const [flag, setFlag] = useState<Flag | 'all'>('all')
  const [limit, setLimit] = useState(16)
  const [query, setQuery] = useState('')
  const hours = signals ? 12 : 1
  const resource = useLiveResource<TokenSummary[]>(`/api/tokens/hot?hours=${hours}&limit=100`, 30_000)
  const venueCatalog = useLiveResource<{ count: number; venues: { venue: string }[] }>('/api/venues/solana', 300_000)

  const liveVenues = useMemo(() => {
    const counts = new Map<string, number>()
    for (const event of live.events) {
      if (chain !== 'all' && event.chain !== chain) continue
      if (!event.venue) continue
      counts.set(event.venue, (counts.get(event.venue) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14)
  }, [live.events, chain])

  const totalDexCount = venueCatalog.data?.count ?? liveVenues.length

  const venueTokens = useMemo(() => {
    if (venueFilter === 'all') return null
    const set = new Set<string>()
    for (const event of live.events) {
      if (event.venue === venueFilter && event.token) set.add(`${event.chain}:${event.token}`)
    }
    return set
  }, [live.events, venueFilter])

  const ranked = useMemo(() => rankTokens(resource.data ?? [], live.tokens.values(), chain, sort, now - hours * 3600_000)
    .filter(token => (flag === 'all' || token.flags.includes(flag))
      && (!venueTokens || venueTokens.has(`${token.chain}:${token.address}`))
      && (!query.trim() || `${token.symbol ?? ''} ${token.name ?? ''} ${token.address}`.toLowerCase().includes(query.trim().toLowerCase()))),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [resource.data, live.tokens, live.tokenTick, chain, sort, now, hours, flag, query, venueTokens])

  const spotlight = ranked.find(token => token.chain === 'solana' && token.fundedPools > 0 && !token.flags.includes('honeypot_fee'))
    ?? ranked.find(token => token.chain === 'solana')

  return <div className="lq-page lq-discover"><div className="lq-page-inner">
    <header className="lq-page-heading">
      <div>
        <div className="lq-eyebrow"><span className="lq-tiny-dot" />FTL · HOLOSOL{totalDexCount ? ` · ${totalDexCount} SOLANA DEXS` : ''}</div>
        <h1>{signals ? 'Signals.' : 'Live LP.'}</h1>
      </div>
      <div className="lq-page-heading-actions">
        <AppLink href={spotlight ? `/swap?mode=liquidity&out=${spotlight.address}&amount=0.25` : '/swap?mode=liquidity&amount=0.25'} className="lq-button lq-button-primary">
          <Icon name="earn" size={15} />ZAP 0.25 SOL
        </AppLink>
      </div>
    </header>
    <MarketPulse venues={totalDexCount} />
    <div className="lq-market-layout">
      <div className="lq-market-main">
        {!signals && spotlight ? <TokenSpotlight token={spotlight} /> : null}
        <section className="lq-panel lq-discovery-panel">
          <div className="lq-discovery-tabs" role="group" aria-label="Discovery view">
            {([{ value: 'tokens', label: signals ? 'Signals' : 'Hot', icon: 'signal' }, { value: 'activity', label: 'Tape', icon: 'activity' }, { value: 'calls', label: 'Calls', icon: 'users' }] as const).map(tab => <button type="button" key={tab.value} className={view === tab.value ? 'is-active' : ''} aria-pressed={view === tab.value} onClick={() => setView(tab.value)}><Icon name={tab.icon} size={15} />{tab.label}{tab.value === 'activity' ? <i /> : null}</button>)}
            <span className="lq-discovery-period">{hours}H · {ranked.length} LIVE</span>
          </div>
          {view !== 'calls' && liveVenues.length > 0 ? <div className="lq-venue-strip" role="group" aria-label="Filter by DEX venue">
            <button type="button" className={`lq-venue-badge is-interactive ${venueFilter === 'all' ? 'is-active' : ''}`} onClick={() => setVenueFilter('all')} aria-pressed={venueFilter === 'all'}>
              <i /><span>All DEXs</span><b>{liveVenues.length}</b>
            </button>
            {liveVenues.map(([slug, count]) => <VenueBadge key={slug} slug={slug} count={count} active={venueFilter === slug} onClick={() => setVenueFilter(current => current === slug ? 'all' : slug)} />)}
          </div> : null}
          {view !== 'calls' ? <div className="lq-market-toolbar">
            <Choice value={chain} options={chains} onChange={value => { setChain(value); setVenueFilter('all'); setLimit(16) }} label="Filter by chain" />
            {view === 'tokens' ? <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Choice value={sort} options={sortOptions} onChange={setSort} label="Sort tokens" className="lq-flat-choice" />
              <label className="lq-inline-search"><Icon name="search" size={14} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter" aria-label="Filter trending tokens" /></label>
              <button type="button" className="lq-icon-button" aria-label="Refresh" disabled={resource.loading} onClick={() => void resource.refresh()}><Icon name="refresh" size={14} className={resource.loading ? 'lq-is-spinning' : ''} /></button>
            </div> : <LiveBadge />}
          </div> : null}
          {view === 'tokens' ? <>
            {signals ? <div className="lq-signal-options" style={{ paddingTop: 10 }}><div><button type="button" aria-pressed={flag === 'all'} onClick={() => setFlag('all')}>All</button>{(['pounce', 'burst_5_600', 'multi_venue', 'honeypot_fee', 'ladder', 'jit'] as Flag[]).map(item => <button type="button" key={item} aria-pressed={flag === item} onClick={() => setFlag(item)} title={FLAG[item].about}>{FLAG[item].label}</button>)}</div></div> : null}
            {resource.error ? <Notice onRetry={() => void resource.refresh()}>Snapshot retry · live stream active</Notice> : null}
            <MarketBoard key={`${chain}:${sort}:${flag}:${venueFilter}:${query}`} tokens={ranked} max={limit} emptyAction={query || flag !== 'all' || venueFilter !== 'all' || chain !== 'all' ? () => { setQuery(''); setFlag('all'); setVenueFilter('all'); setChain('all') } : undefined} />
            <footer className="lq-panel-footer">
              <span>{ranked.length ? `${Math.min(limit, ranked.length)} / ${ranked.length}` : 'Streaming…'}</span>
              <span className="lq-disclosure-line"><b>1 bp lp-zap</b> · 0.5% slip · Holosol RPC</span>
              {ranked.length > limit ? <button type="button" className="lq-text-button" onClick={() => setLimit(value => value + 16)}>More <Icon name="plus" size={13} /></button> : <LiveBadge />}
            </footer>
          </> : view === 'activity' ? <ActivityFeed chain={chain} venueFilter={venueFilter === 'all' ? undefined : venueFilter} limit={80} title="Live tape" /> : <CallsRoom />}
        </section>
      </div>
      <aside className="lq-market-rail">
        <ActivityFeed compact chain={chain} venueFilter={venueFilter === 'all' ? undefined : venueFilter} limit={8} onExpand={() => setView('activity')} />
        <LeadersPreview />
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
        <div><strong key={rate} className="lq-pulse-tick">{rate ? rate.toLocaleString() : '—'}</strong><span>events/min<small>{venues || '—'} live DEXs</small></span></div>
        <div className="lq-pulse-bars" role="img" aria-label="Confirmed events in last 60 seconds">{buckets.map((bucket, index) => <i key={index} style={{ height: `${Math.max(4, (bucket.incoming + bucket.outgoing + bucket.launches) / max * 100)}%`, opacity: .25 + index / 36 }} />)}</div>
      </div>
    </div>
    <div className="lq-pulse-metric"><span className="lq-eyebrow"><span className="lq-flow-arrow is-in">↗</span>INFLOW / HR</span><strong key={Math.round(perHour ?? 0)} className="lq-positive lq-pulse-tick">{usd(perHour ?? inflow)}</strong><small>{adds.length} adds · {usd(inflow)} sample</small></div>
    <div className="lq-pulse-metric"><span className="lq-eyebrow"><span className="lq-flow-arrow is-out">↘</span>OUTFLOW</span><strong className="lq-negative">{usd(outflow)}</strong><small>{pulls.length} pulls</small></div>
    <div className="lq-pulse-note"><Icon name="activity" size={14} /><span><b>{events.length || '—'}</b> tx<br />{events.length ? ago(events[events.length - 1].ts, now) : 'live'}</span></div>
  </section>
}

function TokenSpotlight({ token }: { token: TokenSummary }) {
  const label = token.symbol || short(token.address)
  return <section className="lq-token-spotlight">
    <div className="lq-spotlight-label"><span><i />HOTTEST POOL · PRESELECTED</span><span>1 bp lp-zap · 0.5% slip · Holosol RPC</span></div>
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
        <AppLink href={`/swap?mode=liquidity&out=${token.address}&amount=0.25`} className="lq-button lq-button-primary">ZAP 0.25 SOL <Icon name="arrow" size={14} /></AppLink>
      </div>
    </div>
  </section>
}

export function LeadersPreview() {
  const resource = useLiveResource<WalletSummary[]>('/api/leaderboard/wallets?min=2', 30_000, true)
  return <section className="lq-panel lq-leaders-preview">
    <header className="lq-panel-header"><h2><Icon name="trophy" size={15} />Top LPs</h2><AppLink href="/leaders" className="lq-text-link" label="Leaderboard">All <Icon name="arrow" size={14} /></AppLink></header>
    {resource.error && !resource.data ? <Notice onRetry={() => void resource.refresh()}>Reconnecting</Notice> : null}
    {resource.data?.slice(0, 4).map((wallet, index) => <div className="lq-mini-leader" key={`${wallet.chain}:${wallet.address}`}><span className={`lq-medal lq-medal-${index}`}>{index + 1}</span><AppLink href={`/wallet/${wallet.chain}/${wallet.address}`}><strong>{wallet.label || short(wallet.address)}</strong><small>{pct(wallet.hitRate)} · {wallet.tokens} early</small></AppLink><span className="lq-leader-hits">{wallet.hits}<small>hits</small></span><FollowButton kind="wallet" chain={wallet.chain} address={wallet.address} compact /></div>)}
    {resource.data?.length === 0 ? <Placeholder title="Tracking LPs…" /> : null}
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
    {!posts.length && !resource.loading ? <Placeholder title="No calls yet" action={<AppLink href="/signals" className="lq-button">Signals <Icon name="arrow" size={14} /></AppLink>} /> : null}
  </div>
}
