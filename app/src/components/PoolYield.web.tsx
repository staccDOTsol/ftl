// Compact yield row for one liquidity pool, read from the venue's own pool-stats
// API through /api/pool-stats/solana. Fetches on mount, refreshes every 60s.
import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { C } from '@/theme'
import { usd, venue as venueLabel } from '@/lib/format'
import { aprLabel, estimateShare, poolStats, type PoolStats } from '@/lib/solana-liquidity'
import { Chip, Txt } from './ui'

export { aprLabel, estimateShare }
const REFRESH_MS = 60_000
const money = (x: number | null) => (x === null ? '—' : usd(x).replace('K', 'k'))

export function PoolYield({ venue, pool, depositUsd }: { venue: string; pool: string; depositUsd?: number }) {
  const [stats, setStats] = useState<PoolStats | null | undefined>(undefined)
  useEffect(() => {
    let alive = true
    const load = () => poolStats([{ venue, pool }])
      .then(r => { if (alive) setStats(r.results[0]?.stats ?? null) })
      .catch(() => { if (alive) setStats(s => s ?? null) })
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => { alive = false; clearInterval(timer) }
  }, [venue, pool])

  if (stats === undefined) return <Txt v="monoSmall">…</Txt>
  const label = aprLabel(stats)
  if (!stats || !label) return null
  const apr = stats.totalApr ?? stats.feeApr ?? 0
  const yearly = depositUsd !== undefined ? estimateShare(stats, depositUsd) : null
  const feesPerHr = stats.fees24hUsd !== null ? stats.fees24hUsd / 24 : null
  return (
    <View style={s.wrap}>
      <View style={s.row}>
        <Txt v="num" color={apr > 0 ? C.accent : C.muted}>{label}</Txt>
        <Txt v="monoSmall">{feesPerHr !== null ? `${money(feesPerHr)}/hr · ` : ''}TVL {money(stats.tvlUsd)} · 24h {money(stats.volume24hUsd)}</Txt>
        <Chip label={venueLabel(stats.venue)} color={C.faint} />
      </View>
      {yearly !== null ? <Txt v="monoSmall" color={C.accent}>≈ {money(yearly)}/yr</Txt> : null}
    </View>
  )
}

const s = StyleSheet.create({
  wrap: { gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
})
