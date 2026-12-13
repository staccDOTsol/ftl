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

  const rootMd = await fetch(`${base}/`, { headers: { Accept: 'text/markdown' } })
  assert.equal(rootMd.status, 200)
  assert.match(rootMd.headers.get('content-type') ?? '', /text\/markdown/)
  assert.match(rootMd.headers.get('vary') ?? '', /Accept/i)
  assert.match(await rootMd.text(), /# FTL/)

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
