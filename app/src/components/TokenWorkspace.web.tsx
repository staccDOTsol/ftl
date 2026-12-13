import { useMemo, useState } from 'react'
import { useLocalSearchParams } from 'expo-router'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { useSocial } from '@/lib/social'
import { useNow } from '@/lib/useNow'
import { activityBuckets, recentEvents } from '@/lib/market-model'
import { eventContext } from '@/lib/event-context'
import { short, usd, usdOf } from '@/lib/format'
import { parseSwapLink } from '@/lib/swap-link'
import { composerTokenIntentHref } from '@/lib/composer'
import type { Chain, FlowEvent, PoolSummary, Post, ResearchCoinDetail, TokenSummary, WalletSummary } from '@/lib/types'
import { FLAG } from '@/theme'
import { Trade } from './Trade'
import SwapTerminal from './SwapTerminal.web'
import { Composer, PostItem } from './Posts'
import { ResearchReport } from './Research'
import { PoolYield } from './PoolYield.web'
import { ActivityFeed } from './ActivityFeed.web'
import { AppLink, Avatar, Choice, FollowButton, Icon, LiveBadge, Notice, Placeholder, VenueBadge, useToast } from './MarketUI.web'

type Page = { token: TokenSummary; pools: PoolSummary[]; events: FlowEvent[]; wallets: WalletSummary[]; posts: Post[] }

export default function TokenWorkspace() {
  const { chain, address, event: eventId, action } = useLocalSearchParams<{ chain: Chain; address: string; event?: string; action?: string }>()
  const social = useSocial()
  const live = useLive()
  const now = useNow(2000)
  const toast = useToast()
  const [tab, setTab] = useState<'pools' | 'activity' | 'room' | 'research'>('pools')
  const [posted, setPosted] = useState<Post[]>([])
  const page = useLiveResource<Page>(`/api/token/${chain}/${address}${social.pubkey ? `?viewer=${social.pubkey}` : ''}`, 20_000, true)
  const origin = useLiveResource<FlowEvent>(eventId ? `/api/event/${encodeURIComponent(eventId)}` : null, 120_000)
  const events = useMemo(() => recentEvents([...(page.data?.events ?? []), ...live.events]).filter(event => event.chain === chain && event.token === address), [page.data?.events, live.events, chain, address])
  const posts = useMemo(() => {
    const byId = new Map([...(page.data?.posts ?? []), ...live.posts, ...posted].filter(post => post.chain === chain && post.token === address).map(post => [post.id, post]))
    return [...byId.values()].sort((a, b) => b.ts - a.ts)
  }, [page.data?.posts, live.posts, posted, chain, address])
  const inflowUsd = useMemo(() => {
    const vals = events.filter(e => e.kind === 'liq_add' || e.kind === 'pool_init').map(e => usdOf(e, live.status?.prices)).filter((v): v is number => v !== null && Number.isFinite(v))
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null
  }, [events, live.status?.prices])
  const tokenUpdate = live.tokens.get(`${chain}:${address}`)
  const token = page.data?.token ? { ...page.data.token, ...(tokenUpdate && tokenUpdate.lastTs >= page.data.token.lastTs ? tokenUpdate : {}) } : null
  if (!token || !page.data) return <div className="lq-page"><div className="lq-page-inner"><AppLink href="/" className="lq-back-link">← Live</AppLink>{page.error ? <Placeholder title="Token unavailable" body={page.error} action={<><button type="button" className="lq-button" onClick={() => void page.refresh()}>Retry</button>{chain === 'solana' ? <AppLink href={`/swap?mode=liquidity&out=${address}&amount=0.25`} className="lq-button lq-button-primary">ZAP 0.25 SOL <Icon name="arrow" size={14} /></AppLink> : null}</>} /> : <Placeholder title="Loading token…" busy />}</div></div>

  const label = token.symbol || short(token.address)
  const context = events.find(event => event.id === eventId) ?? eventContext(eventId, chain, address) ?? (origin.data?.id === eventId && origin.data?.chain === chain && origin.data?.token === address ? origin.data : null)
  const tradeAction = action === 'exit' ? 'exit' : action === 'sell' ? 'sell' : action === 'liquidity' || eventId ? 'liquidity' : 'liquidity'
  const initial = parseSwapLink({
    in: tradeAction === 'sell' ? address : 'SOL',
    out: tradeAction === 'sell' ? 'SOL' : address,
    amount: tradeAction === 'sell' ? '' : '0.25',
    mode: tradeAction === 'sell' ? 'swap' : 'liquidity',
    action: tradeAction === 'exit' ? 'exit' : undefined,
    pool: context?.pool ?? undefined,
  })
  const copy = async () => { try { await navigator.clipboard.writeText(address); toast('Mint copied') } catch { toast('Copy failed', true) } }

  return <div className="lq-page lq-token-page"><div className="lq-page-inner">
    <div className="lq-token-breadcrumb"><AppLink href="/" className="lq-back-link">Live</AppLink><Icon name="chevron" size={11} /><span>{label}</span><LiveBadge /></div>
    <header className="lq-token-header">
      <Avatar image={token.image || (address.toLowerCase() === '0xb051d6c1feb3e43b67a0a2b2aa7e0caa536614c4' ? '/ftl-token.png' : undefined)} label={label} size={58} chain={chain} />
      <div>
        <div className="lq-token-title"><h1>{label}</h1>{token.graduatedTs ? <span className="lq-graduated-badge">Graduated <Icon name="check" size={12} /></span> : token.launchedTs ? <span className="lq-curve-badge">Curve</span> : null}</div>
        <button type="button" className="lq-copy-address" onClick={() => void copy()} aria-label="Copy token address">{chain === 'solana' ? 'SOL' : 'RH'}<i />{short(address, 6)}<Icon name="copy" size={12} /></button>
      </div>
      <div className="lq-token-header-actions">
        <FollowButton kind="token" chain={chain} address={address} />
        {chain === 'solana' ? <AppLink href={composerTokenIntentHref(address)} className="lq-button lq-ask-composer" label="Compose">Compose <Icon name="compose" size={14} /></AppLink> : null}
        <button type="button" className="lq-button lq-button-primary lq-mobile-trade-jump" onClick={() => document.getElementById('token-trade')?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' })}>ZAP <Icon name="arrow" size={14} /></button>
      </div>
    </header>
    <section className="lq-token-stats" aria-label="Token metrics">
      <div><span>Score</span><strong key={Math.round(token.score)} className="lq-positive lq-pulse-tick">{Math.round(token.score).toLocaleString()}</strong></div>
      <div><span>LP Inflow</span><strong className="lq-positive">{usd(inflowUsd)}</strong></div>
      <div><span>Funded Pools</span><strong>{token.fundedPools}<small> / {token.pools}</small></strong></div>
      <div><span>LPs</span><strong>{token.lpWallets.toLocaleString()}</strong></div>
    </section>
    {page.error ? <Notice onRetry={() => void page.refresh()}>Snapshot retry · live stream active</Notice> : null}
    <div className="lq-token-layout"><div className="lq-token-main">
      <LiquidityChart events={events} />
      {token.flags.filter(flag => flag !== 'first_pool').length ? <div className="lq-token-signals" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {token.flags.filter(flag => flag !== 'first_pool').map(flag => <span key={flag} title={FLAG[flag].about} style={{ padding: '4px 8px', borderRadius: 5, font: '9px var(--lq-mono)', border: `1px solid ${FLAG[flag].color}44`, color: FLAG[flag].color }}>{FLAG[flag].label}</span>)}
      </div> : null}
      <section className="lq-panel lq-token-details"><div className="lq-discovery-tabs">{([{ value: 'pools', label: `Pools ${page.data.pools.length}` }, { value: 'activity', label: `Tape ${events.length || ''}` }, { value: 'room', label: `Calls ${posts.length || ''}` }, { value: 'research', label: 'Research' }] as const).map(item => <button type="button" key={item.value} aria-pressed={tab === item.value} className={tab === item.value ? 'is-active' : ''} onClick={() => setTab(item.value)}>{item.label}</button>)}</div>
        {tab === 'pools' ? <div className="lq-token-pools">{page.data.pools.map(pool => <PoolRow key={pool.address} pool={pool} token={token} />)}{!page.data.pools.length ? <Placeholder title="No pools yet" /> : null}</div>
          : tab === 'activity' ? <ActivityFeed events={events} chain={chain} token={address} title="Live tape" limit={45} />
          : tab === 'room' ? <div className="lq-token-room"><Composer chain={chain} token={address} graduated={!!token.graduatedTs} onPosted={post => { setPosted(previous => [post, ...previous]); toast('Posted') }} />{posts.map(post => <PostItem key={post.id} p={post} now={now} />)}{!posts.length ? <Placeholder title="No calls yet" /> : null}</div>
            : <TokenResearch chain={chain} address={address} />}
      </section>
      {page.data.wallets.length ? <section className="lq-panel"><header className="lq-panel-header"><h2>Top LP wallets</h2><span className="lq-eyebrow">{page.data.wallets.length}</span></header><div className="lq-token-wallets">{page.data.wallets.slice(0, 6).map(wallet => <div key={wallet.address}><AppLink href={`/wallet/${chain}/${wallet.address}`}><Avatar label={wallet.address.slice(-2)} size={28} /><span>{wallet.label || short(wallet.address)}</span></AppLink><FollowButton kind="wallet" chain={chain} address={wallet.address} compact /></div>)}</div></section> : null}
    </div><aside className="lq-token-trade" id="token-trade">
      <div className="lq-trade-heading"><span className="lq-eyebrow">1-TX ATOMIC LP-ZAP</span><LiveBadge /></div>
      {context ? <OriginMove event={context} /> : null}
      {chain === 'solana' ? <div className="lq-terminal-surface"><SwapTerminal key={`${JSON.stringify(initial)}:${eventId ?? ''}`} initial={initial} /></div> : <Trade key={`${chain}:${address}:${eventId ?? ''}:${tradeAction ?? ''}`} t={token} pools={page.data.pools} origin={context} initialAction={tradeAction} />}
      <div className="lq-disclosure-line" style={{ marginTop: 10 }}><b>1 bp lp-zap</b> · 0.5% slip · Holosol RPC</div>
    </aside></div>
  </div></div>
}

function OriginMove({ event }: { event: FlowEvent }) {
  const toast = useToast()
  return <div className="lq-origin-move"><Icon name="activity" size={14} /><span>{event.kind === 'liq_remove' ? 'LP Pull' : event.kind === 'liq_add' ? 'LP Add' : 'Pool'} · {event.stage}</span>{event.chain === 'solana'
    ? <a href={`https://solscan.io/tx/${event.tx}`} target="_blank" rel="noreferrer" aria-label="View transaction"><Icon name="external" size={13} /></a>
    : <button type="button" className="lq-icon-button" aria-label="Copy hash" onClick={async () => { try { await navigator.clipboard.writeText(event.tx); toast('Hash copied') } catch { toast('Copy failed', true) } }}><Icon name="copy" size={13} /></button>}</div>
}

export function LiquidityChart({ events }: { events: FlowEvent[] }) {
  const now = useNow(3000)
  const [window, setWindow] = useState<'5m' | '1h'>('5m')
  const to = Math.ceil(now / 10_000) * 10_000
  const from = to - (window === '5m' ? 300_000 : 3600_000)
  const buckets = activityBuckets(events, from, to, 40)
  const incoming = buckets.reduce((total, bucket) => total + bucket.incoming, 0)
  const outgoing = buckets.reduce((total, bucket) => total + bucket.outgoing, 0)
  const max = Math.max(1, ...buckets.map(bucket => Math.max(bucket.incoming, bucket.outgoing)))
  return <section className="lq-panel lq-liquidity-chart"><header><div><h2>Flow pulse</h2></div><Choice value={window} onChange={setWindow} options={[{ value: '5m', label: '5m' }, { value: '1h', label: '1h' }]} label="Chart timeframe" /></header><div className="lq-chart-legend"><span><i />+{incoming} in</span><span><i />−{outgoing} out</span><LiveBadge /></div><div className="lq-chart-canvas" role="img" aria-label={`${incoming} adds and ${outgoing} pulls over ${window}`}><div className="lq-chart-guide"><span>{max}</span><span>0</span><span>{max}</span></div><div className="lq-chart-bars">{buckets.map((bucket, index) => <div key={index} title={`${new Date(bucket.ts).toLocaleTimeString()} · +${bucket.incoming} / -${bucket.outgoing}`}><span><i style={{ height: `${bucket.incoming / max * 100}%` }} /></span><span><i style={{ height: `${bucket.outgoing / max * 100}%` }} /></span></div>)}</div></div><div className="lq-chart-axis"><span>{new Date(from).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><span>LP events</span><span>Now</span></div></section>
}

function PoolRow({ pool, token }: { pool: PoolSummary; token: TokenSummary }) {
  return <div className="lq-pool-row">
    <div>
      <span className={`lq-pool-status ${pool.funded ? 'is-funded' : ''}`} />
      <VenueBadge slug={pool.venue} />
      <small>{pool.feeBps !== null ? `${(pool.feeBps / 100).toFixed(2)}% fee` : '—'}</small>
      <small>{short(pool.address, 4)}</small>
    </div>
    <div className="lq-pool-actions">
      {token.chain === 'solana' ? <AppLink href={`/swap?mode=liquidity&out=${token.address}&pool=${pool.address}&amount=0.25`} className="lq-zap-cta">ZAP <Icon name="arrow" size={12} /></AppLink> : null}
    </div>
    {pool.chain === 'solana' ? <div style={{ width: '100%' }}><PoolYield venue={pool.venue} pool={pool.address} /></div> : null}
  </div>
}

function TokenResearch({ chain, address }: { chain: Chain; address: string }) {
  const resource = useLiveResource<ResearchCoinDetail>(`/api/research/${chain}/${address}`, 30_000)
  return resource.data ? <div className="lq-token-research"><ResearchReport coin={resource.data} /><AppLink href={`/research/${chain}/${address}`} className="lq-text-link">Full report <Icon name="arrow" size={14} /></AppLink></div> : resource.loading ? <Placeholder title="Loading research…" busy /> : <Placeholder title="Indexing…" action={<button type="button" className="lq-button" onClick={() => void resource.refresh()}>Retry</button>} />
}
