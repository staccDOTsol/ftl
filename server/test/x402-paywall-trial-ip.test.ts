import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createX402Paywall } from '/home/claude/ftl/server/src/x402/paywall.ts'
test('trial limit cannot be bypassed by rotating spoofable IP headers', async () => {
  const pw = createX402Paywall({ trialLimitPerIp: 3, trialEligiblePaths: ['/api/x402/t'] })
  const spec: any = { id: 'tt', path: '/api/x402/t', method: 'POST', priceUsdcMicro: 100, summary: 'Return a test value for paywall', description: 'test endpoint', tags: ['t'], inputExample: {}, outputExample: {}, inputSchema: {}, outputSchema: {}, handler: async () => ({ status: 200, body: { ok: true } }) }
  const statuses: number[] = []
  for (let i = 0; i < 6; i++) {
    const r = await pw.handleRequest(spec, { method: 'POST', url: '/api/x402/t', headers: { 'x-forwarded-for': `10.0.0.${i}`, 'cf-connecting-ip': `10.1.0.${i}`, 'x-real-ip': `10.2.0.${i}` }, rawBody: '{"a":1}', remoteAddress: '203.0.113.5' })
    statuses.push(r.status)
  }
  assert.deepEqual(statuses, [200, 200, 200, 402, 402, 402])
})
