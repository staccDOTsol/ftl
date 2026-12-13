import test from 'node:test'
import assert from 'node:assert/strict'
import { activityBuckets, liveWalletLeaders, rankTokens, rankTokensWithVenues, recentEvents, tokenKey } from '../src/lib/market-model.ts'
import { composerFeeLabel } from '../src/lib/solana-trade.ts'

const token = (address, properties = {}) => ({ chain: 'solana', address, pools: 1, fundedPools: 1, lpWallets: 2, events: 1, lastTs: 1000, score: 10, flags: [], firstPoolTs: 900, launchedTs: null, launchVenue: null, graduatedTs: null, ...properties })
const event = (id, properties = {}) => ({ id, chain: 'solana', token: 'mint', kind: 'liq_add', stage: 'confirmed', ts: 500, ...properties })

test('a token appearing on the stream joins the board before the next snapshot', () => {
  const snapshot = [token('old')]
  const updates = [token('new', { score: 25, lastTs: 1200 })]
  assert.deepEqual(rankTokens(snapshot, updates, 'all', 'hot', 0).map(t => t.address), ['new', 'old'])
  assert.deepEqual(snapshot.map(t => t.address), ['old'])
})

test('a late HTTP snapshot cannot erase newer liquidity counts, and old tokens leave the window', () => {
  const rows = rankTokens([token('a', { lastTs: 900, lpWallets: 1 }), token('expired', { lastTs: 10 })], [token('a', { lastTs: 1000, lpWallets: 7 }), token('rh', { chain: 'robinhood' }), token('launch-only', { pools: 0 })], 'solana', 'wallets', 500)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].lpWallets, 7)
})

test('HTTP/WS overlap, confirmation upgrades and metadata do not duplicate an activity row', () => {
  const rows = recentEvents([
    event('same', { stage: 'pending', tokenMeta: { symbol: 'FLOW' } }),
    event('same', { stage: 'confirmed', confirmedTs: 700 }),
    event('same', { stage: 'pending' }),
    event('same', { stage: 'confirmed', tokenMeta: { image: 'https://example.com/icon.png' } }),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].stage, 'confirmed')
  assert.equal(rows[0].confirmedTs, 700)
  assert.equal(rows[0].tokenMeta.symbol, 'FLOW')
  assert.equal(rows[0].tokenMeta.image, 'https://example.com/icon.png')
})

test('the pulse charts only confirmed observed moves, including exact time-window edges', () => {
  const events = [event('before', { ts: 99 }), event('in', { ts: 100 }), event('in', { ts: 100 }), event('out', { ts: 200, kind: 'liq_remove' }), event('pending', { stage: 'pending', ts: 120 }), event('failed', { stage: 'failed', ts: 150 }), event('launch', { ts: 151, kind: 'launch' }), event('later', { ts: 201 })]
  const buckets = activityBuckets(events, 100, 200, 2)
  assert.deepEqual(buckets.map(({ incoming, outgoing, launches }) => [incoming, outgoing, launches]), [[1, 0, 0], [0, 1, 1]])
  assert.equal(activityBuckets(events, 200, 100, 0).length, 1)
})

test('per-hop fees and atomic execution are claimed only for a composed quote', () => {
  assert.equal(composerFeeLabel({}), null)
  assert.equal(composerFeeLabel({ hops: 2, composerFeeBps: 10 }), null)
  assert.equal(composerFeeLabel({ composed: true, hops: 2, composerFeeBps: 10 }), '0.1% per hop · 2 hops · in kind')
  assert.equal(composerFeeLabel({ composed: true, hops: 3, composerFeeBps: 0 }), '0% per hop · 3 hops · in kind')
  assert.equal(composerFeeLabel({ composed: true, hops: 2 }), 'Fee not reported')
  assert.equal(composerFeeLabel({ composed: true, hops: 2, composerFeeBps: -10 }), 'Fee not reported')
  assert.equal(composerFeeLabel({ composed: true, hops: 9, composerFeeBps: 10 }), null)
})

test('venue pill counts always equal the exact filtered rows even for feed-only tokens', () => {
  const snapshot = [token('mintA', { symbol: 'ALPHA', score: 50, lastTs: 1000 })]
  const events = [
    event('e1', { token: 'mintA', venue: 'meteora-damm-v2', pool: 'poolA', wallet: 'wallet1', flags: [], ts: 1000 }),
    event('e2', { token: 'mintDual', venue: 'raydium-launchlab', kind: 'launch', pool: 'poolDual', wallet: 'wallet2', tokenMeta: { symbol: 'DUAL' }, flags: [], ts: 1100 }),
  ]
  const board = rankTokensWithVenues(snapshot, [], events, 'solana', 'hot', 0)
  const launchlabPill = board.venueCounts.find(([v]) => v === 'raydium-launchlab')
  assert.deepEqual(launchlabPill, ['raydium-launchlab', 1])
  const filtered = board.tokens.filter(t => board.venueTokens.get('raydium-launchlab')?.has(tokenKey(t)))
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].address, 'mintDual')
  assert.equal(filtered[0].symbol, 'DUAL')
})

test('liveWalletLeaders aggregates active LP wallets from feed events when leaderboard is empty', () => {
  const events = [
    event('w1', { token: 'mintA', wallet: 'lp1', kind: 'liq_add', ts: 1000 }),
    event('w2', { token: 'mintB', wallet: 'lp1', kind: 'pool_init', ts: 1100 }),
    event('w3', { token: 'mintA', wallet: 'lp2', kind: 'liq_add', ts: 1200 }),
    event('w4', { token: 'mintC', wallet: 'lp2', kind: 'liq_remove', ts: 1300 }),
  ]
  const leaders = liveWalletLeaders(events, 'solana')
  assert.equal(leaders.length, 2)
  assert.equal(leaders[0].address, 'lp1')
  assert.equal(leaders[0].adds + leaders[0].inits, 2)
  assert.equal(leaders[0].tokens, 2)
  assert.equal(leaders[1].address, 'lp2')
  assert.equal(leaders[1].removes, 1)
})
