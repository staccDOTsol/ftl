import { useMemo } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { parseSwapLink } from '@/lib/swap-link'
import { useLiveResource } from '@/lib/use-live-resource'
import { useLive } from '@/lib/live'
import { useTokenMeta } from '@/lib/token-meta'
import { short } from '@/lib/format'
import type { TokenSummary } from '@/lib/types'
import SwapTerminal from './SwapTerminal.web'
import { ActivityFeed } from './ActivityFeed.web'
import { AppLink, Avatar, Icon, LiveBadge, Notice } from './MarketUI.web'

export default function TradeWorkspace() {
  const params = useLocalSearchParams<{ in?: string; out?: string; amount?: string; mode?: string; pool?: string; action?: string; advanced?: string }>()
  const parsed = useMemo(() => parseSwapLink(params), [params])
  const defaultMode = params.mode ? parsed.mode : 'liquidity'
  const earn = defaultMode === 'liquidity'
  const live = useLive()
  const tokens = useLiveResource<TokenSummary[]>('/api/tokens/hot?chain=solana&hours=12&limit=12', 30_000)

  const hottest = useMemo(() => {
    const list = tokens.data?.length
      ? tokens.data
      : [...live.tokens.values()].filter(t => t.chain === 'solana').sort((a, b) => b.score - a.score)
    return list.find(t => t.fundedPools > 0 && !t.flags.includes('honeypot_fee')) ?? list[0] ?? null
  }, [tokens.data, live.tokens])

  const effectiveOut = parsed.outputMint ?? hottest?.address ?? null
  const initial = useMemo(() => ({
    ...parsed,
    mode: defaultMode,
    outputMint: effectiveOut,
    amount: parsed.amount || (effectiveOut ? '0.1' : ''),
  }), [parsed, defaultMode, effectiveOut])
  const key = JSON.stringify({ ...initial, auto: !parsed.outputMint && !!effectiveOut })

  const meta = useTokenMeta([effectiveOut])
  const selected = effectiveOut ? live.tokens.get(`solana:${effectiveOut}`) ?? tokens.data?.find(token => token.address === effectiveOut) : null
  const name = selected?.symbol || (effectiveOut ? meta[effectiveOut]?.symbol : null)

  return <div className="lq-page lq-trade-page"><div className="lq-page-inner">
    <header className="lq-page-heading">
      <div>
        <div className="lq-eyebrow"><Icon name={earn ? 'earn' : 'swap'} size={13} />FTL · HOLOSOL · 1 BP LP-ZAP</div>
        <h1>{earn ? 'Zap LP.' : 'Swap.'}</h1>
      </div>
      <AppLink href="/holdings" className="lq-button"><Icon name="wallet" size={14} />Holdings</AppLink>
    </header>
    <div className="lq-trade-layout">
      <aside className="lq-trade-radar">
        <div className="lq-radar-heading"><h2>Hot Solana</h2><LiveBadge /></div>
        {tokens.error ? <Notice onRetry={() => void tokens.refresh()}>Retry</Notice> : null}
        {(tokens.data ?? []).slice(0, 8).map((token, index) => <AppLink key={token.address} href={earn ? `/zap?mode=liquidity&out=${token.address}&amount=0.1` : `/zap?out=${token.address}&amount=0.1`} className={`lq-radar-token ${token.address === effectiveOut ? 'is-selected' : ''}`}>
          <span>{String(index + 1).padStart(2, '0')}</span>
          <Avatar image={token.image} label={token.symbol || short(token.address)} size={30} />
          <span><strong>{token.symbol || short(token.address)}</strong><small>{token.fundedPools} pools · {token.lpWallets} LPs</small></span>
          <b className="lq-positive" style={{ font: '10px var(--lq-mono)' }}>{Math.round(token.score)}</b>
        </AppLink>)}
      </aside>
      <section className="lq-terminal-column" aria-label={earn ? 'Zap liquidity' : 'Swap tokens'}>
        <div className="lq-terminal-topline"><span><i className="lq-chain-dot solana" />Solana</span><span>lp-zap v4 (ETZVHjJs) · 1 bp · 0 custody · fresh blockhash</span></div>
        <div className="lq-terminal-surface"><SwapTerminal key={key} initial={initial} onModeChange={next => router.setParams({ in: next.inputMint, out: next.outputMint ?? '', amount: next.amount, mode: next.mode, pool: next.pool ?? '', action: next.action ?? '', advanced: next.advanced ? '1' : '' })} /></div>
        {selected ? <div className="lq-selected-context"><AppLink href={`/token/solana/${selected.address}`}><Avatar image={selected.image} label={selected.symbol || short(selected.address)} size={32} /><span><strong>{name || short(selected.address)}</strong><small>{selected.fundedPools} pools · {selected.lpWallets} LPs · score {Math.round(selected.score)}</small></span><Icon name="arrow" size={15} /></AppLink></div> : null}
      </section>
      <aside className="lq-trade-live">
        <ActivityFeed chain="solana" token={effectiveOut ?? undefined} compact limit={9} title={name ? `${name} tape` : 'Solana tape'} />
      </aside>
    </div>
  </div></div>
}
