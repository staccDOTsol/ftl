import { useMemo, useState } from 'react'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { useSocial } from '@/lib/social'
import { useNow } from '@/lib/useNow'
import { short } from '@/lib/format'
import { recentEvents } from '@/lib/market-model'
import type { FlowEvent, Post } from '@/lib/types'
import { ActivityFeed } from './ActivityFeed.web'
import { LeadersPreview } from './Discover.web'
import { PostItem } from './Posts'
import { AppLink, Avatar, Choice, FollowButton, Icon, LiveBadge, Notice, Placeholder } from './MarketUI.web'

export default function Following() {
  const social = useSocial()
  return <div className="lq-page"><div className="lq-page-inner">
    <header className="lq-page-heading">
      <div><div className="lq-eyebrow">FTL · WATCHLIST</div><h1>Following.</h1></div>
      <AppLink href="/leaders" className="lq-button lq-button-primary"><Icon name="plus" size={14} />Top LPs</AppLink>
    </header>
    <div className="lq-market-layout">
      <div>{social.pubkey ? <PersonalFeed pubkey={social.pubkey} /> : <Placeholder title="Syncing feed…" busy />}</div>
      <aside className="lq-market-rail"><LeadersPreview /></aside>
    </div>
  </div></div>
}

function PersonalFeed({ pubkey }: { pubkey: string }) {
  const social = useSocial()
  const live = useLive()
  const now = useNow(3000)
  const [tab, setTab] = useState<'moves' | 'calls' | 'list'>('moves')
  const follows = social.follows
  const events = useLiveResource<FlowEvent[]>(`/api/feed?as=${pubkey}&limit=150&v=${follows.length}`, 30_000)
  const posts = useLiveResource<Post[]>(`/api/posts?viewer=${pubkey}&following=${pubkey}&kind=call&v=${follows.length}`, 30_000)
  const shownEvents = useMemo(() => {
    const targets = new Set(follows.filter(follow => follow.kind !== 'user').map(follow => `${follow.kind}:${follow.chain}:${follow.address}`))
    return recentEvents([...(events.data ?? []), ...live.events]).filter(event => targets.has(`wallet:${event.chain}:${event.wallet}`) || targets.has(`token:${event.chain}:${event.token}`))
  }, [events.data, live.events, follows])
  const shownPosts = useMemo(() => {
    const people = new Set(follows.filter(follow => follow.kind === 'user').map(follow => follow.address))
    const byId = new Map((posts.data ?? []).map(post => [post.id, post]))
    for (const post of live.posts) if (post.kind === 'call' && (people.has(post.author.pubkey) || post.author.pubkey === pubkey)) byId.set(post.id, post)
    return [...byId.values()].filter(post => people.has(post.author.pubkey) || post.author.pubkey === pubkey).sort((a, b) => b.ts - a.ts)
  }, [posts.data, live.posts, follows, pubkey])
  return <section className="lq-panel lq-personal-feed">
    <div className="lq-personal-toolbar"><Choice label="Feed" value={tab} onChange={setTab} options={[{ value: 'moves', label: 'Tape', icon: 'activity' }, { value: 'calls', label: 'Calls', icon: 'users' }, { value: 'list', label: `List ${follows.length}` }]} /><LiveBadge /></div>
    {!follows.length ? <Placeholder title="0 followed wallets" action={<AppLink href="/leaders" className="lq-button lq-button-primary">Follow Top LPs <Icon name="arrow" size={14} /></AppLink>} />
      : tab === 'moves' ? <>{events.error ? <Notice onRetry={() => void events.refresh()}>Retry</Notice> : null}<ActivityFeed events={shownEvents} limit={100} title="Watchlist tape" /></>
        : tab === 'calls' ? <>{posts.error ? <Notice onRetry={() => void posts.refresh()}>Retry</Notice> : null}{shownPosts.map(post => <PostItem key={post.id} p={post} now={now} showToken />)}{!shownPosts.length ? <Placeholder title="0 calls" /> : null}</>
          : <div className="lq-follow-list">{follows.map(follow => <div key={`${follow.kind}:${follow.chain}:${follow.address}`}><Avatar label={follow.address.slice(-2)} chain={follow.kind !== 'user' ? follow.chain : undefined} size={34} /><AppLink href={follow.kind === 'user' ? `/profile/${follow.address}` : `/${follow.kind}/${follow.chain}/${follow.address}`}><strong>{short(follow.address, 6)}</strong><small>{follow.kind}</small></AppLink><FollowButton kind={follow.kind} chain={follow.chain} address={follow.address} /></div>)}</div>}
  </section>
}
