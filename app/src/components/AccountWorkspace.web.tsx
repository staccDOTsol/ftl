import { useMemo, useState } from 'react'
import { useLocalSearchParams } from 'expo-router'
import { useLive } from '@/lib/live'
import { useLiveResource } from '@/lib/use-live-resource'
import { useNow } from '@/lib/useNow'
import { useSocial } from '@/lib/social'
import { ago, pct, short } from '@/lib/format'
import { recentEvents } from '@/lib/market-model'
import type { Chain, FlowEvent, Post, Profile, TokenSummary, WalletSummary } from '@/lib/types'
import { ActivityFeed } from './ActivityFeed.web'
import { PostItem } from './Posts'
import { AppLink, Avatar, Choice, FollowButton, Icon, LiveBadge, Notice, Placeholder, useToast } from './MarketUI.web'

type WalletPage = { wallet: WalletSummary; events: FlowEvent[]; tokens: (TokenSummary & { touchedTs: number; hit: boolean })[] }

export function WalletWorkspace() {
  const { chain, address } = useLocalSearchParams<{ chain: Chain; address: string }>()
  const resource = useLiveResource<WalletPage>(`/api/wallet/${chain}/${address}`, 30_000, true)
  const live = useLive()
  const now = useNow(5000)
  const toast = useToast()
  const [tab, setTab] = useState<'tokens' | 'moves'>('tokens')
  const events = useMemo(() => recentEvents([...(resource.data?.events ?? []), ...live.events]).filter(event => event.chain === chain && event.wallet === address), [resource.data?.events, live.events, chain, address])
  const wallet = resource.data?.wallet
  return <div className="lq-page lq-account-page"><div className="lq-page-inner"><div className="lq-token-breadcrumb"><AppLink href="/leaders" className="lq-back-link">Leaders</AppLink><Icon name="chevron" size={11} /><span>Wallet</span><LiveBadge /></div>
    {!wallet ? resource.error ? <Placeholder title="Wallet unavailable" body={resource.error} action={<button type="button" className="lq-button" onClick={() => void resource.refresh()}>Retry</button>} /> : <Placeholder title="Loading wallet…" busy /> : <>
      <header className="lq-account-header">
        <Avatar label={wallet.address.slice(-2)} chain={chain} size={58} />
        <div>
          <div className="lq-eyebrow">{chain === 'solana' ? 'SOLANA' : 'RH'} · LP WALLET</div>
          <h1>{wallet.label || short(address, 6)}</h1>
          <button type="button" className="lq-copy-address" onClick={async () => { try { await navigator.clipboard.writeText(address); toast('Copied') } catch { toast('Copy failed', true) } }}>{short(address, 8)}<Icon name="copy" size={12} /></button>
        </div>
        <div className="lq-account-header-actions">
          <FollowButton kind="wallet" chain={chain} address={address} />
          {chain === 'solana' ? <AppLink href={`/holdings?owner=${address}`} className="lq-button lq-button-primary"><Icon name="wallet" size={14} />Holdings</AppLink> : null}
        </div>
      </header>
      <section className="lq-token-stats">
        <div><span>Hits</span><strong className="lq-positive">{wallet.hits}</strong></div>
        <div><span>Hit Rate</span><strong className="lq-positive">{wallet.tokens ? pct(wallet.hitRate) : '—'}</strong></div>
        <div><span>Adds / Pulls</span><strong>{wallet.adds}<small> / {wallet.removes}</small></strong></div>
        <div><span>Last Move</span><strong>{ago(wallet.lastTs, now)}</strong></div>
      </section>
      {resource.error ? <Notice onRetry={() => void resource.refresh()}>Live stream active</Notice> : null}
      <div className="lq-market-layout">
        <section className="lq-panel lq-wallet-record">
          <div className="lq-personal-toolbar"><Choice label="Wallet record" value={tab} onChange={setTab} options={[{ value: 'tokens', label: `Early ${resource.data!.tokens.length}` }, { value: 'moves', label: `Tape ${events.length}` }]} /></div>
          {tab === 'moves' ? <ActivityFeed events={events} limit={100} title="Wallet tape" /> : <>
            {resource.data!.tokens.map(token => <div className="lq-wallet-token" key={token.address}>
              <AppLink href={`/token/${chain}/${token.address}`}><Avatar image={token.image} label={token.symbol || short(token.address)} size={34} chain={chain} /><span><strong>{token.symbol || short(token.address)}</strong><small>{ago(token.touchedTs, now)} ago</small></span></AppLink>
              <span className={token.hit ? 'lq-positive' : 'lq-muted'}>{token.hit ? 'GRAD ↗' : 'LIVE'}</span>
              {chain === 'solana' ? <AppLink href={`/swap?mode=liquidity&out=${token.address}&amount=0.25`} className="lq-zap-cta">ZAP <Icon name="arrow" size={11} /></AppLink> : null}
            </div>)}
            {!resource.data!.tokens.length ? <Placeholder title="0 early entries" /> : null}
          </>}
        </section>
        <aside className="lq-market-rail"><ActivityFeed compact events={events} limit={8} title="Latest moves" /></aside>
      </div>
    </>}
  </div></div>
}

type ProfilePage = { profile: Profile; follows: unknown[]; posts: Post[] }
export function ProfileWorkspace() {
  const { pubkey } = useLocalSearchParams<{ pubkey: string }>()
  const resource = useLiveResource<ProfilePage>(`/api/profile/${pubkey}`, 30_000)
  const live = useLive()
  const social = useSocial()
  const now = useNow(5000)
  const posts = useMemo(() => {
    const byId = new Map((resource.data?.posts ?? []).map(post => [post.id, post]))
    for (const post of live.posts) if (post.author.pubkey === pubkey) byId.set(post.id, post)
    return [...byId.values()].sort((a, b) => b.ts - a.ts)
  }, [resource.data?.posts, live.posts, pubkey])
  const profile = resource.data?.profile
  const calls = posts.filter(post => post.kind === 'call')
  const hits = calls.filter(post => post.hit === true).length
  const name = profile?.handle ? `@${profile.handle}` : short(pubkey, 6)
  return <div className="lq-page lq-account-page"><div className="lq-page-inner"><div className="lq-token-breadcrumb"><AppLink href="/leaders" className="lq-back-link">Leaders</AppLink><Icon name="chevron" size={11} /><span>Caller</span><LiveBadge /></div>
    {!profile ? resource.error ? <Placeholder title="Profile unavailable" body={resource.error} action={<button type="button" className="lq-button" onClick={() => void resource.refresh()}>Retry</button>} /> : <Placeholder title="Loading profile…" busy /> : <>
      <header className="lq-account-header"><Avatar label={profile.handle || pubkey} size={58} /><div><div className="lq-eyebrow">FTL · CALLER</div><h1>{name}</h1></div>{pubkey !== social.pubkey ? <FollowButton kind="user" chain="solana" address={pubkey} /> : <AppLink href="/me" className="lq-button">Settings</AppLink>}</header>
      <section className="lq-token-stats"><div><span>Hits</span><strong className="lq-positive">{hits}</strong></div><div><span>Calls</span><strong>{calls.length}</strong></div><div><span>Following</span><strong>{resource.data!.follows.length}</strong></div><div><span>Posts</span><strong>{posts.length}</strong></div></section>
      {resource.error ? <Notice onRetry={() => void resource.refresh()}>Retry</Notice> : null}
      <section className="lq-panel"><header className="lq-panel-header"><h2>Calls</h2><LiveBadge /></header>{posts.map(post => <PostItem key={post.id} p={post} now={now} showToken />)}{!posts.length ? <Placeholder title="0 calls" /> : null}</section>
    </>}
  </div></div>
}
