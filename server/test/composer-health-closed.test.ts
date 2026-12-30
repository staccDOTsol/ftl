import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { createComposerServiceHandler } from '../src/solana/composer-service.ts'

const PROGRAM = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'

async function healthWith(answer: 'closed' | 'live' | 'error') {
  const fakeRpc = (async (_i: any, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body ?? '{}'))
    if (req.method === 'getAccountInfo') {
      if (answer === 'error') return Response.json({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'boom' } })
      return Response.json({ jsonrpc: '2.0', id: req.id, result: { value: answer === 'live' ? { lamports: 1, data: ['', 'base64'] } : null } })
    }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: null })
  }) as typeof fetch
  const handler = createComposerServiceHandler({ rpcUrl: 'https://rpc.example/', fetch: fakeRpc, composerProgramId: PROGRAM })
  const server = http.createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), '')) res.writeHead(404).end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/composer/health`)
    return (await r.json()) as { ok: boolean; programLive: boolean | null }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(r => server.close(() => r()))
  }
}

test('composer health is not ok when the lp-zap ProgramData account is gone', async () => {
  const closed = await healthWith('closed')
  assert.equal(closed.programLive, false)
  assert.equal(closed.ok, false)
  const live = await healthWith('live')
  assert.equal(live.programLive, true)
  assert.equal(live.ok, true)
  const err = await healthWith('error')
  assert.equal(err.programLive, null)
  assert.equal(err.ok, true)
})
