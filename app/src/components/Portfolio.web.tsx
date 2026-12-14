import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { live, useLive } from '@/lib/live'
import { useNow } from '@/lib/useNow'
import { useWalletSession } from '@/lib/wallet-session'
import { ago, short, usd, venue } from '@/lib/format'
import { fromAtomic } from '@/lib/solana-trade'
import { ACTION_LABEL, actionMint, getHoldings, isActionHref, isSolanaAddress, liquidityActionHref, SOL_MINT, type Holdings, type HoldingAction } from '@/lib/solana-holdings'
import { liquidityLink, swapLink } from '@/lib/swap-link'
import { retitle, useTokenMeta, type TokenMetaMap } from '@/lib/token-meta'
import HoldingsWallet from './HoldingsWallet.web'
import { ActivityFeed } from './ActivityFeed.web'
import { AppLink, Avatar, Choice, Icon, Notice, Placeholder, VenueBadge, useToast } from './MarketUI.web'

type PortfolioSnapshot = { owner: string; data: Holdings; at: number }
const portfolioCache = new Map<string, PortfolioSnapshot>()

export default function Portfolio() {
  const { owner: ownerParam } = useLocalSearchParams<{ owner?: string }>()
  const session = useWalletSession()
  const owner = ownerParam && isSolanaAddress(ownerParam) ? ownerParam.trim() : session.address
  const [input, setInput] = useState(owner ?? '')
  const [result, setResult] = useState<PortfolioSnapshot | null>(() => owner ? portfolioCache.get(owner) ?? null : null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState<'actions' | 'positions' | 'tokens'>('actions')
  const [changeWallet, setChangeWallet] = useState(false)
  const generation = useRef(0)
  const lastRead = useRef(0)
  const invalidateRead = useCallback(() => { generation.current++ }, [])
  const toast = useToast()
  const stream = useLive()
  const now = useNow(5000)

  const load = useCallback(async (address: string) => {
    const request = ++generation.current
    lastRead.current = Date.now()
    setLoading(true); setError(null)
    try {
      const data = await getHoldings(address)
      const snapshot = { owner: address, data, at: Date.now() }
      portfolioCache.set(address, snapshot)
      if (portfolioCache.size > 6) portfolioCache.delete(portfolioCache.keys().next().value!)
      if (generation.current === request) setResult(snapshot)
    } catch (error) { if (generation.current === request) setError(error instanceof Error ? error.message : 'Holdings unavailable.') }
    finally { if (generation.current === request) setLoading(false) }
  }, [])

  useEffect(() => {
    const first = setTimeout(() => {
      if (owner) {
        const saved = portfolioCache.get(owner)
        if (saved) { lastRead.current = saved.at; setResult(saved); setError(null); setLoading(false) }
        if (!saved || Date.now() - saved.at > 15_000) void load(owner)
      }
      else { setResult(null); setError(null); setLoading(false) }
    }, 0)
    return () => { clearTimeout(first); invalidateRead() }
  }, [owner, load, invalidateRead])

  useEffect(() => {
    if (!owner) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = live.onEvent(event => {
      if (event.chain === 'solana' && event.wallet === owner && !timer && Date.now() - lastRead.current >= 15_000) timer = setTimeout(() => { timer = undefined; void load(owner) }, 2500)
    })
    const foreground = () => { if (document.visibilityState === 'visible' && Date.now() - lastRead.current > 30_000) void load(owner) }
    document.addEventListener('visibilitychange', foreground)
    return () => { off(); if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', foreground) }
  }, [owner, load])

  const choose = useCallback((address: string) => {
    if (!isSolanaAddress(address.trim())) { setError('Invalid Solana address.'); return }
    setInput(address.trim()); setChangeWallet(false)
    if (owner === address.trim()) void load(address.trim())
    else router.setParams({ owner: address.trim() })
  }, [load, owner])

  const data = result?.owner === owner ? result.data : null
  const mints = useMemo(() => data ? [...data.tokens.map(token => token.mint), ...data.positions.positions.flatMap(position => [position.mintA, position.mintB]), ...data.actions.map(action => actionMint(action.href))] : [], [data])
  const meta = useTokenMeta(mints)
  const seen = (mint: string) => mint === SOL_MINT || !!data?.tokens.find(token => token.mint === mint)?.token || meta[mint]?.source === 'ftl'
  const sol = data ? Number(fromAtomic(data.sol.lamports, 9)) : null
  const events = useMemo(() => stream.events.filter(event => event.chain === 'solana' && event.wallet === owner), [stream.events, owner])

  return <div className="lq-page lq-portfolio-page"><div className="lq-page-inner">
    <header className="lq-page-heading">
      <div>
        <div className="lq-eyebrow"><Icon name="wallet" size={13} />FTL · HOLOSOL HOLDINGS</div>
        <h1>Holdings.</h1>
      </div>
      {owner ? <div className="lq-page-heading-actions">
        <button type="button" className="lq-button" onClick={() => setChangeWallet(value => !value)}><Icon name="wallet" size={14} />Switch</button>
        <button type="button" className="lq-icon-button" aria-label="Refresh holdings" disabled={loading} onClick={() => void load(owner)}><Icon name="refresh" size={15} className={loading ? 'lq-is-spinning' : ''} /></button>
      </div> : null}
    </header>
    {!owner || changeWallet ? <section className="lq-panel" style={{ maxWidth: 560, padding: 24 }}>
      <div className="lq-eyebrow" style={{ marginBottom: 10 }}>SOLANA WALLET</div>
      <HoldingsWallet onAddress={choose} />
      <div className="lq-connect-divider"><span />or paste address<span /></div>
      <form onSubmit={event => { event.preventDefault(); choose(input) }} style={{ display: 'flex', gap: 8 }}>
        <input id="portfolio-owner" value={input} onChange={event => { setInput(event.target.value); setError(null) }} placeholder="Public Solana address" autoComplete="off" spellCheck={false} aria-invalid={!!error && !isSolanaAddress(input)} style={{ flex: 1, minWidth: 0, border: '1px solid var(--lq-line-strong)', borderRadius: 7, background: 'var(--lq-bg)', padding: '10px 12px', font: '11px var(--lq-mono)' }} />
        <button type="submit" className="lq-button lq-button-primary" disabled={!input.trim() || loading}>GO <Icon name="arrow" size={15} /></button>
      </form>
      {error ? <Notice>{error}</Notice> : null}
      {changeWallet ? <button type="button" className="lq-text-button" style={{ marginTop: 12 }} onClick={() => setChangeWallet(false)}>Cancel</button> : null}
    </section> : null}
    {owner && !changeWallet ? <>
      <div className="lq-portfolio-address"><Avatar label={owner.slice(-2)} size={24} /><span>{short(owner, 6)}</span><button type="button" className="lq-icon-button" aria-label="Copy address" onClick={async () => { try { await navigator.clipboard.writeText(owner); toast('Address copied') } catch { toast('Copy failed', true) } }}><Icon name="copy" size={12} /></button><span className="lq-portfolio-read-time">{loading ? 'Syncing…' : result?.owner === owner ? `${ago(result.at, now)} ago` : 'Reading…'}</span></div>
      {error ? <Notice onRetry={() => void load(owner)}>{error}</Notice> : null}
      {loading && !data ? <Placeholder title="Reading balances…" busy /> : null}
      {data ? <>
        <section className="lq-portfolio-summary">
          <div className="lq-sol-balance">
            <span className="lq-eyebrow">AVAILABLE SOL</span>
            <strong>{sol?.toLocaleString(undefined, { maximumFractionDigits: 4 })}<span>SOL</span></strong>
            <small>{sol !== null && stream.status?.prices?.SOL ? `${usd(sol * stream.status.prices.SOL)} · ` : ''}1 bp lp-zap · Holosol RPC</small>
          </div>
          <div className="lq-portfolio-counts">
            <div><strong className="lq-positive">{data.positions.positions.length}</strong><span>LP Positions</span></div>
            <div><strong>{data.tokens.length}</strong><span>Tokens</span></div>
            <div><strong>{data.actions.length}</strong><span>Moves</span></div>
          </div>
          <div className="lq-portfolio-ctas">
            <AppLink href="/swap?mode=liquidity&amount=0.25" className="lq-button lq-button-primary"><Icon name="earn" size={15} />ZAP 0.25 SOL</AppLink>
          </div>
        </section>
        {data.positions.error || data.positions.errors.length ? <Notice>{data.positions.error || `Partial venues: ${data.positions.errors.map(error => venue(error.venue)).join(', ')}`}</Notice> : null}
        <div className="lq-market-layout">
          <section className="lq-panel lq-portfolio-assets">
            <div className="lq-portfolio-tabs"><Choice label="Holdings view" value={tab} onChange={setTab} options={[{ value: 'actions', label: `Moves ${data.actions.length}` }, { value: 'positions', label: `LP ${data.positions.positions.length}` }, { value: 'tokens', label: `Tokens ${data.tokens.length}` }]} /></div>
            {tab === 'actions' ? <>
              {data.actions.map((action, index) => <PortfolioAction key={`${action.href}:${index}`} action={action} meta={meta} href={liquidityActionHref(action, seen, data.positions.positions)} />)}
              {!data.actions.length ? <Placeholder title="No moves queued" action={<AppLink href="/swap?mode=liquidity&amount=0.25" className="lq-button lq-button-primary">ZAP 0.25 SOL <Icon name="arrow" size={14} /></AppLink>} /> : null}
            </> : tab === 'positions' ? <div className="lq-position-list">{data.positions.positions.map(position => {
              const mint = position.mintA !== SOL_MINT ? position.mintA : position.mintB
              const symbol = (address: string) => address === SOL_MINT ? 'SOL' : meta[address]?.symbol || short(address)
              return <div className="lq-position-row" key={`${position.venue}:${position.position}`}>
                <div>
                  <Avatar image={meta[mint]?.image} label={symbol(mint)} size={34} />
                  <span><strong>{symbol(position.mintA)} / {symbol(position.mintB)}</strong><small style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}><VenueBadge slug={position.venue} /><span>{short(position.pool)}</span></small></span>
                </div>
                <div className="lq-position-actions">
                  <AppLink href={liquidityLink(mint, position.pool, 'exit')} className="lq-button lq-button-primary lq-button-sm">EXIT <Icon name="arrow" size={12} /></AppLink>
                </div>
              </div>
            })}{!data.positions.positions.length ? <Placeholder title="0 active LP positions" action={<AppLink href="/swap?mode=liquidity&amount=0.25" className="lq-button lq-button-primary">ZAP 0.25 SOL <Icon name="arrow" size={14} /></AppLink>} /> : null}</div>
              : <div className="lq-asset-list">{data.tokens.map(token => {
                const record = meta[token.mint]
                const label = token.wrappedSol ? 'wSOL' : token.token?.symbol || record?.symbol || short(token.mint)
                const href = token.token ? `/token/solana/${token.mint}` : swapLink(SOL_MINT, token.mint)
                return <div className="lq-asset-row" key={token.account}>
                  <AppLink href={href}><Avatar image={token.token?.image || record?.image} label={label} size={34} /><span><strong>{label}</strong><small>{short(token.mint)}</small></span></AppLink>
                  <strong className="lq-asset-amount">{fromAtomic(token.amount, token.decimals)}</strong>
                  <AppLink href={token.wrappedSol ? swapLink(token.mint, SOL_MINT) : `/swap?mode=liquidity&out=${token.mint}&amount=0.25`} className="lq-zap-cta">{token.wrappedSol ? 'UNWRAP' : 'ZAP'} <Icon name="arrow" size={12} /></AppLink>
                </div>
              })}{!data.tokens.length ? <Placeholder title="0 token accounts" /> : null}</div>}
          </section>
          <aside className="lq-market-rail">
            <ActivityFeed events={events} compact limit={8} title="Wallet tape" />
          </aside>
        </div>
      </> : null}
    </> : null}
  </div></div>
}

function PortfolioAction({ action, meta, href }: { action: HoldingAction; meta: TokenMetaMap; href: string }) {
  const mint = actionMint(action.href)
  const title = mint ? retitle(action.title, mint, meta) : action.title
  const icon = action.kind === 'add' ? 'earn' : action.kind === 'exit' ? 'wallet' : 'swap'
  return <div className="lq-portfolio-action"><span className={`lq-action-icon ${action.kind === 'exit' || action.kind === 'sell' ? 'is-exit' : ''}`}><Icon name={icon} size={18} /></span><div><strong>{title}</strong><p>{action.detail}</p></div>{isActionHref(href) ? <AppLink href={href} className="lq-zap-cta" label={title}>{ACTION_LABEL[action.kind].toUpperCase()} <Icon name="arrow" size={12} /></AppLink> : <span className="lq-muted">—</span>}</div>
}
