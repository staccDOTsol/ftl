import { useMemo, useState } from 'react'
import { useLive } from '@/lib/live'
import { ago, short, usd, usdOf } from '@/lib/format'
import { eventLink } from '@/lib/event-context'
import { recentEvents, type MarketChain } from '@/lib/market-model'
import { useNow } from '@/lib/useNow'
import type { FlowEvent, Kind } from '@/lib/types'
import { KIND } from '@/theme'
import { AppLink, Avatar, Choice, Icon, LiveBadge, Placeholder, VenueBadge } from './MarketUI.web'

type Filter = 'all' | 'in' | 'out' | 'new'
const matches = (kind: Kind, filter: Filter) => filter === 'all' || (filter === 'in' ? kind === 'liq_add' : filter === 'out' ? kind === 'liq_remove' : kind === 'pool_init' || kind === 'launch' || kind === 'graduate')

export function ActivityFeed({ chain = 'all', token, venueFilter, events, compact = false, limit = 12, title = 'Live tape', onExpand }: { chain?: MarketChain; token?: string; venueFilter?: string; events?: FlowEvent[]; compact?: boolean; limit?: number; title?: string; onExpand?: () => void }) {
  const live = useLive()
  const now = useNow(1000)
  const [filter, setFilter] = useState<Filter>('all')
  const [paused, setPaused] = useState(false)
  const [hovering, setHovering] = useState(false)
  const [focused, setFocused] = useState(false)
  const [snapshot, setSnapshot] = useState<FlowEvent[]>([])
  const rows = useMemo(() => recentEvents(events ?? live.events, chain).filter(event => (!token || event.token === token) && (!venueFilter || event.venue === venueFilter) && matches(event.kind, filter)), [events, live.events, chain, token, venueFilter, filter])
  const frozen = paused || hovering || focused
  const visible = (frozen ? snapshot : rows).slice(0, limit)
  const newCount = frozen ? rows.filter(event => !snapshot.some(previous => previous.id === event.id)).length : 0
  function hold(kind: 'hover' | 'focus' | 'pause', value: boolean) {
    if (value && !frozen) setSnapshot(rows)
    if (kind === 'hover') setHovering(value)
    else if (kind === 'focus') setFocused(value)
    else setPaused(value)
  }
  return <section className={`lq-panel lq-activity ${compact ? 'is-compact' : ''}`} aria-label={title}>
    <header className="lq-panel-header"><h2><Icon name="activity" size={16} />{title}</h2><div className="lq-panel-header-actions"><LiveBadge compact /><button type="button" className="lq-icon-button" aria-label={paused ? 'Resume' : 'Pause'} aria-pressed={paused} onClick={() => hold('pause', !paused)}><Icon name={paused ? 'play' : 'pause'} size={13} /></button></div></header>
    <div className="lq-activity-controls"><Choice label="Activity type" value={filter} onChange={value => { setFilter(value); setPaused(false); setHovering(false); setFocused(false) }} options={[{ value: 'all', label: 'All' }, { value: 'in', label: 'Add' }, { value: 'out', label: 'Pull' }, { value: 'new', label: 'New' }]} />{!compact && frozen && newCount ? <span className="lq-activity-hint">+{newCount}</span> : null}</div>
    <div className="lq-activity-list" onMouseEnter={() => hold('hover', true)} onMouseLeave={() => hold('hover', false)} onFocus={() => hold('focus', true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) hold('focus', false) }}>
      {visible.map(event => <ActivityItem key={event.id} event={event} now={now} compact={compact} prices={live.status?.prices} />)}
      {!visible.length ? <Placeholder title={!live.healthy && !events ? 'Syncing stream…' : 'Listening…'} busy={!events} /> : null}
    </div>
    {onExpand ? <footer className="lq-panel-footer"><span>{frozen && newCount ? `+${newCount} queued` : 'Live'}</span><button type="button" className="lq-text-button" onClick={onExpand}>Full tape <Icon name="arrow" size={13} /></button></footer> : null}
  </section>
}

export function ActivityItem({ event, now, compact = false, prices }: { event: FlowEvent; now: number; compact?: boolean; prices?: Record<string, number> }) {
  const label = event.tokenMeta?.symbol || short(event.token)
  const amount = usdOf(event, prices)
  const incoming = event.kind !== 'liq_remove'
  const kind = event.kind === 'liq_add' ? 'ADD' : event.kind === 'liq_remove' ? 'PULL' : event.kind === 'pool_init' ? 'POOL' : KIND[event.kind].label.toUpperCase()
  return <div className={`lq-activity-item ${!compact ? 'is-detailed' : ''} ${event.ts > now - 1800 ? 'is-fresh' : ''}`}>
    <Avatar image={event.tokenMeta?.image} label={label} size={compact ? 28 : 34} chain={event.chain} />
    <div className="lq-activity-main">
      <AppLink href={eventLink(event)} className="lq-activity-token" title={event.token ?? event.pool ?? event.wallet}>{label}<span className={`lq-kind-dot ${incoming ? 'is-in' : 'is-out'}`} /></AppLink>
      <span className="lq-activity-sub" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}><span>{kind}</span><VenueBadge slug={event.venue} /></span>
    </div>
    {!compact ? <AppLink href={`/wallet/${event.chain}/${event.wallet}`} className="lq-activity-wallet">{short(event.wallet)}</AppLink> : null}
    <div className="lq-activity-value"><strong className={incoming ? 'lq-positive' : 'lq-negative'}>{amount !== null && amount >= 0.01 ? `${incoming ? '+' : '−'}${usd(amount)}` : kind}</strong><span>{event.stage === 'pending' ? 'pend' : event.stage === 'failed' ? 'fail' : ago(event.confirmedTs ?? event.ts, now)}</span></div>
    {!compact ? <AppLink href={eventLink(event)} className="lq-row-open" label={`Open ${label}`}><Icon name="arrow" size={14} /></AppLink> : null}
  </div>
}
