import type { Chain, Flag, FlowEvent, TokenSummary, WalletSummary } from './types'

export type MarketChain = 'all' | Chain
export type MarketSort = 'hot' | 'new' | 'wallets'

export const tokenKey = (token: Pick<TokenSummary, 'chain' | 'address'>) => `${token.chain}:${token.address}`

// The HTTP snapshot supplies history; the stream can update it AND introduce
// newly discovered tokens. A late snapshot must not overwrite a newer event.
export function rankTokens(snapshot: TokenSummary[], updates: Iterable<TokenSummary>, chain: MarketChain, sort: MarketSort, since: number) {
  const byKey = new Map(snapshot.map(token => [tokenKey(token), token]))
  for (const token of updates) {
    const previous = byKey.get(tokenKey(token))
    if (!previous || token.lastTs >= previous.lastTs) byKey.set(tokenKey(token), { ...previous, ...token })
  }
  return [...byKey.values()]
    .filter(token => (chain === 'all' || token.chain === chain) && token.lastTs >= since && token.pools > 0)
    .sort((a, b) => {
      const order = sort === 'new' ? (b.firstPoolTs ?? 0) - (a.firstPoolTs ?? 0)
        : sort === 'wallets' ? b.lpWallets - a.lpWallets : b.score - a.score
      return order || b.lastTs - a.lastTs || tokenKey(a).localeCompare(tokenKey(b))
    })
}

// Merge live feed events into the ranked token board so every venue pill count
// matches the exact deduplicated rows rendered when that venue pill is clicked.
export function rankTokensWithVenues(
  snapshot: TokenSummary[],
  updates: Iterable<TokenSummary>,
  events: FlowEvent[],
  chain: MarketChain,
  sort: MarketSort,
  since: number,
): { tokens: TokenSummary[]; venueCounts: [string, number][]; venueTokens: Map<string, Set<string>> } {
  const base = rankTokens(snapshot, updates, chain, sort, since)
  const byKey = new Map(base.map(token => [tokenKey(token), token]))
  const tokenVenues = new Map<string, Set<string>>()
  const synth = new Map<string, {
    chain: Chain; address: string; symbol?: string; name?: string; image?: string; decimals?: number
    pools: Set<string>; funded: Set<string>; wallets: Set<string>; flags: Set<Flag>
    events: number; firstTs: number; lastTs: number; launchVenue: string | null; launchedTs: number | null; graduatedTs: number | null
  }>()

  for (const event of recentEvents(events, chain)) {
    if (!event.token || !event.venue) continue
    const key = `${event.chain}:${event.token}`
    let venues = tokenVenues.get(key)
    if (!venues) { venues = new Set(); tokenVenues.set(key, venues) }
    venues.add(event.venue)

    if (!byKey.has(key)) {
      let entry = synth.get(key)
      if (!entry) {
        entry = {
          chain: event.chain, address: event.token,
          symbol: event.tokenMeta?.symbol, name: event.tokenMeta?.name, image: event.tokenMeta?.image, decimals: event.tokenMeta?.decimals,
          pools: new Set(), funded: new Set(), wallets: new Set(), flags: new Set(),
          events: 0, firstTs: event.ts, lastTs: event.ts,
          launchVenue: event.kind === 'launch' ? event.venue : null,
          launchedTs: event.kind === 'launch' ? event.ts : null,
          graduatedTs: event.kind === 'graduate' ? event.ts : null,
        }
        synth.set(key, entry)
      }
      if (!entry.symbol && event.tokenMeta?.symbol) entry.symbol = event.tokenMeta.symbol
      if (!entry.name && event.tokenMeta?.name) entry.name = event.tokenMeta.name
      if (!entry.image && event.tokenMeta?.image) entry.image = event.tokenMeta.image
      if (event.pool) {
        entry.pools.add(event.pool)
        if (event.kind === 'liq_add' || (event.kind === 'pool_init' && !event.flags.includes('ladder'))) entry.funded.add(event.pool)
      }
      if (event.wallet) entry.wallets.add(event.wallet)
      for (const f of event.flags) entry.flags.add(f)
      entry.events++
      if (event.ts < entry.firstTs) entry.firstTs = event.ts
      if (event.ts > entry.lastTs) entry.lastTs = event.ts
      if (event.kind === 'graduate') entry.graduatedTs = event.ts
    }
  }

  for (const [key, entry] of synth) {
    byKey.set(key, {
      chain: entry.chain,
      address: entry.address,
      symbol: entry.symbol,
      name: entry.name,
      image: entry.image,
      decimals: entry.decimals,
      launchedTs: entry.launchedTs,
      launchVenue: entry.launchVenue,
      graduatedTs: entry.graduatedTs,
      firstPoolTs: entry.pools.size ? entry.firstTs : null,
      pools: Math.max(1, entry.pools.size),
      fundedPools: entry.funded.size,
      lpWallets: Math.max(1, entry.wallets.size),
      events: entry.events,
      lastTs: entry.lastTs,
      score: entry.events * 10 + entry.funded.size * 15,
      flags: [...entry.flags],
    })
  }

  const tokens = [...byKey.values()].sort((a, b) => {
    const order = sort === 'new' ? (b.firstPoolTs ?? b.lastTs) - (a.firstPoolTs ?? a.lastTs)
      : sort === 'wallets' ? b.lpWallets - a.lpWallets : b.score - a.score
    return order || b.lastTs - a.lastTs || tokenKey(a).localeCompare(tokenKey(b))
  })

  const venueTokens = new Map<string, Set<string>>()
  for (const token of tokens) {
    const key = tokenKey(token)
    const venues = tokenVenues.get(key)
    if (!venues) continue
    for (const v of venues) {
      let set = venueTokens.get(v)
      if (!set) { set = new Set(); venueTokens.set(v, set) }
      set.add(key)
    }
  }

  const venueCounts = [...venueTokens.entries()]
    .map(([v, set]) => [v, set.size] as [string, number])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

  return { tokens, venueCounts, venueTokens }
}

// Aggregate live LP wallet activity from feed events when historical scored
// leaderboard data is empty on fresh boot.
export function liveWalletLeaders(events: FlowEvent[], chain: MarketChain = 'all', limit = 20): WalletSummary[] {
  const byWallet = new Map<string, {
    chain: Chain; address: string; inits: number; adds: number; removes: number
    tokens: Set<string>; fundedMoves: number; firstTs: number; lastTs: number
  }>()
  for (const event of recentEvents(events, chain)) {
    if (!event.wallet) continue
    if (event.kind !== 'pool_init' && event.kind !== 'liq_add' && event.kind !== 'liq_remove') continue
    const key = `${event.chain}:${event.wallet}`
    let row = byWallet.get(key)
    if (!row) {
      row = { chain: event.chain, address: event.wallet, inits: 0, adds: 0, removes: 0, tokens: new Set(), fundedMoves: 0, firstTs: event.ts, lastTs: event.ts }
      byWallet.set(key, row)
    }
    if (event.kind === 'pool_init') row.inits++
    else if (event.kind === 'liq_add') row.adds++
    else if (event.kind === 'liq_remove') row.removes++
    if (event.token) row.tokens.add(event.token)
    if (event.kind === 'liq_add' || event.kind === 'pool_init') row.fundedMoves++
    if (event.ts < row.firstTs) row.firstTs = event.ts
    if (event.ts > row.lastTs) row.lastTs = event.ts
  }
  return [...byWallet.values()]
    .map(row => {
      const total = row.inits + row.adds + row.removes
      return {
        chain: row.chain,
        address: row.address,
        label: null,
        inits: row.inits,
        adds: row.adds,
        removes: row.removes,
        tokens: Math.max(1, row.tokens.size),
        hits: row.fundedMoves,
        hitRate: total ? row.fundedMoves / total : 0,
        firstTs: row.firstTs,
        lastTs: row.lastTs,
      }
    })
    .sort((a, b) => (b.adds + b.inits) - (a.adds + a.inits) || b.tokens - a.tokens || b.lastTs - a.lastTs)
    .slice(0, limit)
}

export function recentEvents(events: FlowEvent[], chain: MarketChain = 'all', since = 0) {
  const unique = new Map<string, FlowEvent>()
  for (const event of events) {
    if ((chain !== 'all' && event.chain !== chain) || event.ts < since) continue
    const previous = unique.get(event.id)
    if (previous && previous.stage !== 'pending' && event.stage === 'pending') continue
    unique.set(event.id, previous ? { ...previous, ...event, tokenMeta: { ...previous.tokenMeta, ...event.tokenMeta } } : event)
  }
  return [...unique.values()].sort((a, b) => b.ts - a.ts)
}

// A chart of observed on-chain activity, never an invented price chart. Counts
// only confirmed moves and names the bounded sample in the UI.
export function activityBuckets(events: FlowEvent[], from: number, to: number, count = 24) {
  const size = Math.max(1, Math.floor(count))
  const buckets = Array.from({ length: size }, (_, i) => ({
    ts: from + (to - from) * i / size, incoming: 0, outgoing: 0, launches: 0,
  }))
  if (to <= from) return buckets
  for (const event of recentEvents(events)) {
    if (event.stage !== 'confirmed' || event.ts < from || event.ts > to) continue
    const index = Math.min(size - 1, Math.floor((event.ts - from) / (to - from) * size))
    if (event.kind === 'liq_remove') buckets[index].outgoing++
    else if (event.kind === 'liq_add' || event.kind === 'pool_init') buckets[index].incoming++
    else buckets[index].launches++
  }
  return buckets
}
