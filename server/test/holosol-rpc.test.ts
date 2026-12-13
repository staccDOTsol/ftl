import assert from 'node:assert/strict'
import { test } from 'node:test'
import bs58 from 'bs58'
import { attachHolosolAuth, createHolosolFailoverFetch, isHolosolUrl } from '../src/solana/holosol-rpc.ts'
import { jsonTxToNTx } from '../src/solana/lanes.ts'

test('isHolosolUrl matches holosol.xyz and subdomains only', () => {
  assert.equal(isHolosolUrl('https://rpc.holosol.xyz/'), true)
  assert.equal(isHolosolUrl('https://lt1.holosol.xyz/'), true)
  assert.equal(isHolosolUrl('https://holosol.xyz/evm/robinhood'), true)
  assert.equal(isHolosolUrl('https://mainnet.helius-rpc.com/?api-key=secret'), false)
  assert.equal(isHolosolUrl('https://evil-holosol.xyz/'), false)
})

test('attachHolosolAuth sets Bearer header only on Holosol URLs', () => {
  const h = attachHolosolAuth('https://rpc.holosol.xyz/', { method: 'POST', headers: { 'content-type': 'application/json' } }, 'fleet_tok_123')
  assert.equal(new Headers(h.headers).get('authorization'), 'Bearer fleet_tok_123')
  const non = attachHolosolAuth('https://mainnet.helius-rpc.com/', { method: 'POST' }, 'fleet_tok_123')
  assert.equal(new Headers(non.headers).get('authorization'), null)
})

test('createHolosolFailoverFetch fails over on 503/402/network error and auto-promotes after cooldown', async () => {
  let clock = 1000
  let holoStatus: number | 'throw' = 503
  const seen: { url: string; auth: string | null }[] = []
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') })
    if (url.includes('holosol.xyz')) {
      if (holoStatus === 'throw') throw new Error('ECONNRESET')
      return new Response(JSON.stringify({ ok: holoStatus === 200 }), { status: holoStatus })
    }
    return new Response(JSON.stringify({ fallback: true }), { status: 200 })
  }) as typeof fetch

  const wrapped = createHolosolFailoverFetch({
    fleetToken: 'fleet_tok_secret',
    fallbackUrl: 'https://fallback.example/rpc',
    baseFetch: fakeFetch,
    cooldownMs: 10_000,
    now: () => clock,
  })

  // 1st call: Holosol 503 -> fails over immediately to fallback without fleet token
  const r1 = await wrapped('https://rpc.holosol.xyz/', { method: 'POST', body: '{}' })
  assert.equal(r1.status, 200)
  assert.deepEqual(seen, [
    { url: 'https://rpc.holosol.xyz/', auth: 'Bearer fleet_tok_secret' },
    { url: 'https://fallback.example/rpc', auth: null },
  ])

  // During cooldown: goes straight to fallback without hammering Holosol
  seen.length = 0
  clock += 5_000
  const r2 = await wrapped('https://rpc.holosol.xyz/', { method: 'POST', body: '{}' })
  assert.equal(r2.status, 200)
  assert.deepEqual(seen, [{ url: 'https://fallback.example/rpc', auth: null }])

  // After cooldown: probes Holosol again and promotes on 200
  seen.length = 0
  clock += 6_000
  holoStatus = 200
  const r3 = await wrapped('https://rpc.holosol.xyz/', { method: 'POST', body: '{}' })
  assert.equal(r3.status, 200)
  assert.deepEqual(seen, [{ url: 'https://rpc.holosol.xyz/', auth: 'Bearer fleet_tok_secret' }])

  // Network throw also fails over cleanly
  seen.length = 0
  holoStatus = 'throw'
  const r4 = await wrapped('https://rpc.holosol.xyz/', { method: 'POST', body: '{}' })
  assert.equal(r4.status, 200)
  assert.equal(seen[1].url, 'https://fallback.example/rpc')
  assert.equal(seen[1].auth, null)
})

test('createHolosolFailoverFetch fails over to chi1.holosol.xyz with Bearer auth on 429 and retries once after backoff', async () => {
  let clock = 5000
  const sleeps: number[] = []
  const seen: { url: string; auth: string | null }[] = []
  let chi1Calls = 0
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') })
    if (url === 'https://rpc.holosol.xyz/') {
      return new Response('rate limited', { status: 429 })
    }
    if (url === 'https://chi1.holosol.xyz/') {
      chi1Calls++
      if (chi1Calls === 1) return new Response(JSON.stringify({ ok: true, node: 'chi1' }), { status: 200 })
      if (chi1Calls === 2) return new Response('rate limited', { status: 429 })
      return new Response(JSON.stringify({ ok: true, retry: true }), { status: 200 })
    }
    return new Response('rate limited', { status: 429 })
  }) as typeof fetch

  const wrapped = createHolosolFailoverFetch({
    fleetToken: 'fleet_tok_secret',
    fallbackUrls: ['https://chi1.holosol.xyz/', 'https://helius.example/rpc'],
    baseFetch: fakeFetch,
    cooldownMs: 10_000,
    retry429Attempts: 1,
    retry429BaseDelayMs: 200,
    now: () => clock,
    sleep: async ms => { sleeps.push(ms); clock += ms },
    random: () => 0.5,
  })

  // 1) Primary 429 -> fails over to chi1.holosol.xyz preserving Bearer token
  const r1 = await wrapped('https://rpc.holosol.xyz/', { method: 'POST', body: '{}' })
  assert.equal(r1.status, 200)
  assert.deepEqual(seen, [
    { url: 'https://rpc.holosol.xyz/', auth: 'Bearer fleet_tok_secret' },
    { url: 'https://chi1.holosol.xyz/', auth: 'Bearer fleet_tok_secret' },
  ])
  assert.deepEqual(sleeps, [])

  // 2) All endpoints 429 on first pass -> sleeps backoff, retries, chi1 succeeds on pass 2 (and Helius received no Bearer token)
  seen.length = 0
  clock += 11_000
  const r2 = await wrapped('https://rpc.holosol.xyz/', { method: 'POST', body: '{}' })
  assert.equal(r2.status, 200)
  assert.equal(sleeps.length, 1)
  assert.equal(sleeps[0], 250)
  const heliusCall = seen.find(s => s.url === 'https://helius.example/rpc')
  assert.ok(heliusCall)
  assert.equal(heliusCall.auth, null)
})

test('jsonTxToNTx converts Holosol WSS transactionNotification payload into NTx', () => {
  const dummyProg = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'
  const dummyUser = '331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth'
  const dummyLoaded = 'So11111111111111111111111111111111111111112'
  const rawBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])
  const ntx = jsonTxToNTx('5ymGMQn6NsXF18RM7CvYVwSeVfvzQEfm86ghhvrczc3bjTUYWEGsaDPU6ScRxNjZy6Qh9LDtFCvRXuj7HHaNijts', 480878956, {
    version: 0,
    transaction: {
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        accountKeys: [dummyUser, dummyProg],
        instructions: [{ programIdIndex: 1, accounts: [0, 2], data: bs58.encode(rawBytes), stackHeight: 1 }],
      },
    },
    meta: {
      err: null,
      fee: 5000,
      preBalances: [1000000, 0, 500000],
      postBalances: [995000, 0, 500000],
      loadedAddresses: { writable: [dummyLoaded], readonly: [] },
      innerInstructions: [],
      preTokenBalances: [{ accountIndex: 2, mint: dummyLoaded, owner: dummyUser, uiTokenAmount: { amount: '1000', decimals: 9 } }],
      postTokenBalances: [{ accountIndex: 2, mint: dummyLoaded, owner: dummyUser, uiTokenAmount: { amount: '2000', decimals: 9 } }],
    },
  }, true)
  assert.ok(ntx)
  assert.equal(ntx.slot, 480878956)
  assert.equal(ntx.version, 0)
  assert.deepEqual(ntx.keys, [dummyUser, dummyProg, dummyLoaded])
  assert.equal(ntx.ixs.length, 1)
  assert.equal(ntx.ixs[0].prog, dummyProg)
  assert.deepEqual(Buffer.from(ntx.ixs[0].data), rawBytes)
  assert.equal(ntx.pre?.[0].amount, 1000n)
  assert.equal(ntx.post?.[0].amount, 2000n)
  assert.equal(ntx.lamports?.fee, 5000n)
})
