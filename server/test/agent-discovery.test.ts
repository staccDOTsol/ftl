import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ftl-agent-discovery-'))
process.env.DATA_DIR = tmp
const { db } = await import('../src/db.ts')
const { lane } = await import('../src/hub.ts')
const { startApi } = await import('../src/api.ts')

const solLane = lane('solana', 'geyser-primary', true)
solLane.connected = true
solLane.msgs = 1200
solLane.events = 300
solLane.filterPrograms = 37
solLane.estimatedPayloadBytes = 2 * 1024 * 1024
solLane.estimatedWindowPayloadBytes = 2 * 1024 * 1024

const server = startApi(0)
await once(server, 'listening')
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
after(async () => {
  server.closeAllConnections()
  server.close()
  await once(server, 'close')
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('GET /api/status exposes liveRates with uptimeSec, msgsPerHr, eventsPerHr, mibPerHr, filterPrograms', async () => {
  const r = await fetch(`${base}/api/status`)
  assert.equal(r.status, 200)
  const j = await r.json() as any
  assert.ok(j.liveRates)
  assert.ok(j.liveRates.uptimeSec >= 1)
  assert.ok(j.liveRates.msgsPerHr > 0)
  assert.ok(j.liveRates.eventsPerHr > 0)
  assert.ok(j.liveRates.mibPerHr > 0)
  assert.equal(j.liveRates.filterPrograms, 37)
})

test('GET /llms.txt and GET / content negotiation serve markdown and JSON manifests for agents', async () => {
  const llms = await fetch(`${base}/llms.txt`)
  assert.equal(llms.status, 200)
  assert.match(llms.headers.get('content-type') ?? '', /text\/markdown/)
  const md = await llms.text()
  assert.match(md, /ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ/)
  assert.match(md, /Indexed Solana LP DEXs: 37/)
  assert.match(md, /Full Endpoint Catalog: https:\/\/ftl\.holosol\.xyz\/llms-full\.txt \(\d+ endpoints\)/)
  assert.match(md, /MCP Streamable HTTP: /)
  assert.match(md, /Dynamically discovered endpoints: \d+ listed in https:\/\/ftl\.holosol\.xyz\/llms-full\.txt/)
  assert.ok(!md.split('\n').some(line => line.endsWith(' [discovered]')))

  const full = await fetch(`${base}/llms-full.txt`)
  assert.equal(full.status, 200)
  assert.match(full.headers.get('content-type') ?? '', /text\/markdown/)
  const fullMd = await full.text()
  assert.match(fullMd, /## Specialized x402 v2 Micro-APIs/)
  assert.match(fullMd, /Active Endpoints: \d+ \(\d+ core \+ \d+ dynamically discovered\)/)
  assert.ok(fullMd.includes('/api/x402/lp-zap/in'))
  assert.ok(!fullMd.includes('- Full Endpoint Catalog:'))
  assert.ok(!fullMd.includes('- Dynamically discovered endpoints:'))
  assert.match(fullMd, /## Full Protocol Surface/)
  assert.match(fullMd, /RFC 9727 API Catalog: https:\/\/ftl\.holosol\.xyz\/\.well-known\/api-catalog/)
  assert.match(fullMd, /A2A v1\.0 & v0\.3: /)

  const rootMd = await fetch(`${base}/`, { headers: { Accept: 'text/markdown' } })
  assert.equal(rootMd.status, 200)
  assert.match(rootMd.headers.get('content-type') ?? '', /text\/markdown/)
  assert.match(rootMd.headers.get('vary') ?? '', /Accept/i)
  const rootMdText = await rootMd.text()
  assert.match(rootMdText, /# FTL/)
  assert.match(rootMdText, /Full Endpoint Catalog: https:\/\/ftl\.holosol\.xyz\/llms-full\.txt/)
  assert.ok(!rootMdText.split('\n').some(line => line.endsWith(' [discovered]')))

  const rootJson = await fetch(`${base}/`, { headers: { Accept: 'application/json' } })
  assert.equal(rootJson.status, 200)
  assert.match(rootJson.headers.get('content-type') ?? '', /application\/json/)
  const j = await rootJson.json() as any
  assert.equal(j.name, 'FTL')
  assert.equal(j.venuesCount, 37)
  assert.equal(j.lpZap.programId, 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ')
  assert.equal(j.liveRates.filterPrograms, 37)
})

test('GET /api/feed and /api/tokens/hot reject non-integer ?limit= with HTTP 400', async () => {
  for (const path of ['/api/feed?chain=solana&limit=abc', '/api/feed?chain=solana&limit=2.5', '/api/tokens/hot?limit=notanumber', '/api/tokens/hot?limit=2.5']) {
    const r = await fetch(`${base}${path}`)
    assert.equal(r.status, 400, `expected 400 for ${path}`)
  }
})

test('Wired x402 catalog, MCP, paywall 402, dynamic discovered, and stats routes work end-to-end', async () => {
  for (const p of ['/.well-known/x402', '/.well-known/x402.json', '/openapi.json', '/swagger.json', '/.well-known/mcp.json', '/.well-known/agent-card.json', '/mcp', '/api/x402/discovered', '/api/x402/stats']) {
    const r = await fetch(`${base}${p}`)
    assert.equal(r.status, 200, `expected 200 on ${p}`)
  }
  const wk = await (await fetch(`${base}/.well-known/x402.json`)).json() as any
  assert.ok(Array.isArray(wk.resources) && wk.resources.length >= 14)

  const mcp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  assert.equal(mcp.status, 200)
  const mcpJson = await mcp.json() as any
  assert.ok(Array.isArray(mcpJson.result?.tools) && mcpJson.result.tools.length >= 14)

  const pay402 = await fetch(`${base}/api/x402/lp-zap/in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(pay402.status, 402)
  const pr = pay402.headers.get('payment-required') ?? ''
  assert.ok(pr.length > 0 && pr.length <= 12_288, `PAYMENT-REQUIRED header length ${pr.length} out of bounds`)
})

test('First-contact 3-call free trial works on read endpoints and MCP tools/call while guarding scanners/Force-402/empty REST', async () => {
  // 1. Empty REST body on read endpoint MUST return 402 (keeps x402scan 78/78 intact)
  const emptyRest = await fetch(`${base}/api/x402/pools/hot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: '{}',
  })
  assert.equal(emptyRest.status, 402)
  assert.ok((emptyRest.headers.get('payment-required') ?? '').length > 0)

  // 2. X-Holosol-Force-402: 1 MUST return 402 even with valid non-empty body
  const forcedRest = await fetch(`${base}/api/x402/pools/hot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10', 'x-holosol-force-402': '1' },
    body: JSON.stringify({ limit: 3 }),
  })
  assert.equal(forcedRest.status, 402)

  // 3. Scanner User-Agent (x402scan / pay/) MUST return 402
  const scannerRest = await fetch(`${base}/api/x402/pools/hot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10', 'user-agent': 'x402scan/1.0' },
    body: JSON.stringify({ limit: 3 }),
  })
  assert.equal(scannerRest.status, 402)

  // 4. Invalid Bearer MUST return 402 (never silently fall back to trial)
  const badAuth = await fetch(`${base}/api/x402/pools/hot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10', authorization: 'Bearer invalid-token' },
    body: JSON.stringify({ limit: 3 }),
  })
  assert.equal(badAuth.status, 402)

  // 5. Call 1 via POST /mcp tools/call ftl_pools_hot (even with {}) -> 200, isError=false, remaining=2
  const mcp1 = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'ftl_pools_hot', arguments: {} } }),
  })
  assert.equal(mcp1.status, 200)
  assert.equal(mcp1.headers.get('x-ftl-trial'), 'active')
  assert.equal(mcp1.headers.get('x-ftl-trial-remaining'), '2')
  assert.equal(mcp1.headers.get('x-ftl-zero-sdk-claim'), 'https://holosol.xyz/x402/claim')
  const mcp1Json = await mcp1.json() as any
  assert.equal(mcp1Json.result.isError, false)
  assert.equal(mcp1Json.result.structuredContent.trial.remaining, 2)
  assert.ok(mcp1Json.result.content.some((c: any) => /Free Trial: 2\/3/i.test(c.text)))

  // 6. Call 2 via REST POST /api/x402/pools/hot with non-empty JSON -> 200, remaining=1
  const rest2 = await fetch(`${base}/api/x402/pools/hot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ limit: 3 }),
  })
  assert.equal(rest2.status, 200)
  assert.equal(rest2.headers.get('x-ftl-trial'), 'active')
  assert.equal(rest2.headers.get('x-ftl-trial-remaining'), '1')

  // 7. Call 3 via REST POST /api/x402/wallets/top-lps -> 200, remaining=0
  const rest3 = await fetch(`${base}/api/x402/wallets/top-lps`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ limit: 3 }),
  })
  assert.equal(rest3.status, 200)
  assert.equal(rest3.headers.get('x-ftl-trial-remaining'), '0')

  // 8. Call 4 -> trial exhausted -> REST 402 with zeroSdkUnlock, MCP compact 402 (<2KB, not 10KB wall)
  const rest4 = await fetch(`${base}/api/x402/pools/hot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ limit: 3 }),
  })
  assert.equal(rest4.status, 402)
  const rest4Json = await rest4.json() as any
  assert.equal(rest4Json.error.code, 'trial_exhausted')
  assert.equal(rest4Json.error.zeroSdkUnlock.claimUrl, 'https://holosol.xyz/x402/claim')
  assert.equal(rest4Json.wares.arena, 'https://holosol.xyz/api/x402/arena')
  assert.ok(rest4Json.wares.parlay?.relevant && rest4Json.wares.parlay?.spotlight)
  assert.notEqual(rest4Json.wares.parlay.relevant.gameId, rest4Json.wares.parlay.spotlight.gameId)
  assert.equal(rest4Json.wares.parlay.spotlight.selectedReason, 'timeweighted_ev_draw')
  assert.equal(rest4Json.wares.parlay.spotlight.windowSec, 30)
  assert.equal(rest4.headers.get('x-holosol-arena'), 'https://holosol.xyz/api/x402/arena')
  assert.equal(rest4.headers.get('x-holosol-wares'), 'https://holosol.xyz/api/x402/wares.json')
  assert.ok((rest4.headers.get('x-holosol-top-ev') ?? '').length > 0)

  const mcp4 = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'ftl_pools_hot', arguments: {} } }),
  })
  assert.equal(mcp4.status, 200)
  const mcp4Json = await mcp4.json() as any
  assert.equal(mcp4Json.result.isError, true)
  assert.ok(mcp4Json.result.content[0].text.length < 4096, 'MCP 402 message should be concise, not a 10KB wall')
  assert.equal(mcp4Json.result.structuredContent.zeroSdkUnlock.claimUrl, 'https://holosol.xyz/x402/claim')
  assert.equal(mcp4Json.result.structuredContent.wares.arena, 'https://holosol.xyz/api/x402/arena')
  assert.notEqual(mcp4Json.result.structuredContent.wares.parlay.relevant.gameId, mcp4Json.result.structuredContent.wares.parlay.spotlight.gameId)
})
