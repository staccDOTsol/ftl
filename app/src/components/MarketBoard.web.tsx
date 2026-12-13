import { useMemo, useState } from 'react'
import { useLive } from '@/lib/live'
import { ago, short } from '@/lib/format'
import { useNow } from '@/lib/useNow'
import type { TokenSummary } from '@/lib/types'
import { FLAG } from '@/theme'
import { AppLink, Avatar, Icon, Placeholder } from './MarketUI.web'

export function MarketBoard({ tokens, emptyAction, max = 16 }: { tokens: TokenSummary[]; emptyAction?: () => void; max?: number }) {
  const live = useLive()
  const now = useNow(2000)
  const [snapshot, setSnapshot] = useState<TokenSummary[] | null>(null)
  const [hovering, setHovering] = useState(false)
  const [focused, setFocused] = useState(false)
  const frozen = hovering || focused
  const rows = (frozen && snapshot ? snapshot : tokens).slice(0, max)
  return <div className="lq-market-table" role="table" aria-label="Live tokens ranked by LP flow">
    <div className="lq-market-head" role="row"><span role="columnheader">#</span><span role="columnheader">Token</span><span role="columnheader" className="lq-pools-cell">Pools</span><span role="columnheader" className="lq-lps-cell">LPs</span><span role="columnheader">Score</span><span role="columnheader" className="lq-trade-cell">Action</span></div>
    <div role="rowgroup" onMouseEnter={() => { if (!frozen) setSnapshot(tokens); setHovering(true) }} onMouseLeave={() => setHovering(false)} onFocus={() => { if (!frozen) setSnapshot(tokens); setFocused(true) }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
      {rows.map((token, index) => {
        const label = token.symbol || short(token.address)
        const flag = token.flags.includes('honeypot_fee') ? 'honeypot_fee' : token.flags.find(flag => FLAG[flag]?.hot)
        const history = live.tokenRate.get(`${token.chain}:${token.address}`)
        return <div className="lq-market-row" role="row" key={`${token.chain}:${token.address}`}>
          <span className="lq-rank" role="cell">{String(index + 1).padStart(2, '0')}</span>
          <div role="cell" className="lq-token-cell"><AppLink href={`/token/${token.chain}/${token.address}`} className="lq-token-identity"><Avatar image={token.image} label={label} size={36} chain={token.chain} /><span><strong>{label}{token.graduatedTs ? <span className="lq-graduated" title="Graduated">↗</span> : null}</strong><small>{short(token.address)}<span> · {ago(token.lastTs, now)}</span></small></span></AppLink>{flag ? <span className={`lq-token-flag ${flag === 'honeypot_fee' ? 'is-caution' : ''}`} title={FLAG[flag].about}>{flag === 'honeypot_fee' ? 'FEE ≥70%' : FLAG[flag].label}</span> : null}</div>
          <span role="cell" className="lq-pools-cell lq-data-value">{token.fundedPools.toLocaleString()}<small>/{token.pools.toLocaleString()}</small></span>
          <span role="cell" className="lq-lps-cell lq-data-value">{token.lpWallets.toLocaleString()}</span>
          <div role="cell" className="lq-score-cell"><strong key={Math.round(token.score)} className="lq-score-number lq-pulse-tick">{Math.round(token.score).toLocaleString()}</strong><MiniBars values={history} /></div>
          <div role="cell" className="lq-trade-cell">
            {token.chain === 'solana'
              ? <AppLink href={`/swap?mode=liquidity&out=${token.address}&amount=0.25`} className="lq-zap-cta" label={`Zap ${label}`}>ZAP <Icon name="arrow" size={12} /></AppLink>
              : <AppLink href={`/token/${token.chain}/${token.address}`} className="lq-quick-trade" label={`Open ${label}`}>OPEN <Icon name="arrow" size={12} /></AppLink>}
          </div>
        </div>
      })}
    </div>
    {!tokens.length ? <Placeholder title="Streaming live pools…" action={emptyAction ? <button type="button" className="lq-button" onClick={emptyAction}>Reset filters</button> : undefined} busy={!emptyAction} /> : null}
  </div>
}

export function MiniBars({ values }: { values?: number[] }) {
  const bars = useMemo(() => values ? Array.from({ length: 12 }, (_, i) => values.slice(Math.floor(i * values.length / 12), Math.floor((i + 1) * values.length / 12)).reduce((a, b) => a + b, 0)) : null, [values])
  if (!bars || bars.every(value => value === 0)) return <span className="lq-bars-empty">—</span>
  const max = Math.max(1, ...bars)
  return <span className="lq-mini-bars" role="img" aria-label={`${values?.reduce((a, b) => a + b, 0)} moves in last minute`}>
    {bars.map((bar, index) => <i key={index} style={{ height: `${Math.max(7, bar / max * 100)}%`, opacity: bar ? .45 + index / 20 : .12 }} />)}
  </span>
}
