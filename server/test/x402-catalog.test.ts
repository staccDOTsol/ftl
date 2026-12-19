import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { after, describe, test } from 'node:test'
import type { AddressInfo } from 'node:net'
import {
  DEFAULT_X402_ENDPOINTS,
  FTL_ORIGIN,
  FTL_X402_FACILITATORS,
  LP_ZAP_PROGRAM_ID,
  MCP_PROTOCOL_VERSION,
  SOLANA_CAIP2,
  SOLANA_TREASURY,
  SOLANA_USDC_ATA,
  SOLANA_USDC_MINT,
  buildAgentCard,
  buildLlmsFullProtocolSurface,
  buildLlmsTxtX402Section,
  buildMcpManifest,
  buildOpenApiSpec,
  buildWellKnownX402,
  createX402CatalogHandler,
  isValidPaySummary,
  mcpToolNameForEndpoint,
  normalizePaySummary,
  validateEndpointSpec,
  type DynamicX402Entry,
  type X402CatalogEndpoint,
  type X402CatalogOptions,
} from '../src/x402/catalog.ts'

async function startTestServer(options?: X402CatalogOptions) {
  const handler = createX402CatalogHandler(options)
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const handled = await handler(req, res, url)
    if (!handled) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
    },
  }
}

function collectJsonRefs(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectJsonRefs(item, out)
    return out
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === '$ref' && typeof v === 'string') out.push(v)
    else collectJsonRefs(v, out)
  }
  return out
}

function resolveJsonPointer(doc: unknown, ref: string): unknown {
  assert.ok(ref.startsWith('#/'), `Expected local $ref, got ${ref}`)
  const segments = ref
    .slice(2)
    .split('/')
    .map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur: any = doc
  for (const seg of segments) {
    if (!cur || typeof cur !== 'object' || !(seg in cur)) return undefined
    cur = cur[seg]
  }
  return cur
}

describe('FTL x402 catalog, OpenAPI 3.1 (pay v0.30.0), MCP, and Agent Card', () => {
  test('all default endpoints pass strict schema & pay v0.30.0 summary validation', () => {
    assert.equal(DEFAULT_X402_ENDPOINTS.length, 14)
    const expectedPrices: Record<string, number> = {
      '/api/x402/lp-zap/in': 500,
      '/api/x402/lp-zap/out': 500,
      '/api/x402/lp-zap/rebalance': 800,
      '/api/x402/lp-zap/migrate': 1000,
      '/api/x402/composer/intent': 500,
      '/api/x402/composer/batch': 400,
      '/api/x402/composer/learn': 800,
      '/api/x402/composer/diagnose': 300,
      '/api/x402/swap/atomic': 200,
      '/api/x402/pools/hot': 200,
      '/api/x402/wallets/top-lps': 300,
      '/api/x402/holdings/xray': 300,
      '/api/x402/token/safety': 300,
      '/api/x402/idl/decode': 200,
    }

    const seenPaths = new Set<string>()
    const seenIds = new Set<string>()
    for (const ep of DEFAULT_X402_ENDPOINTS) {
      const issues = validateEndpointSpec(ep)
      assert.deepEqual(issues, [], `Validation issues on ${ep.id}: ${issues.join('; ')}`)
      assert.ok(ep.summary.length >= 24 && ep.summary.length <= 63, `Summary length out of bounds for ${ep.id}`)
      assert.ok(isValidPaySummary(ep.summary), `Summary lacks leading action verb for ${ep.id}`)
      assert.ok(ep.priceUsdcMicro >= 100)
      assert.equal(ep.priceUsdcMicro, expectedPrices[ep.path], `Price mismatch on ${ep.path}`)
      assert.ok(!seenPaths.has(ep.path), `Duplicate path ${ep.path}`)
      assert.ok(!seenIds.has(ep.id), `Duplicate id ${ep.id}`)
      seenPaths.add(ep.path)
      seenIds.add(ep.id)
    }

    // normalizePaySummary enforces 24..63 char leading verb even on malformed inputs
    const normShort = normalizePaySummary('zap', 'lp-zap-in')
    assert.ok(normShort.length >= 24 && normShort.length <= 63)
    assert.ok(isValidPaySummary(normShort))

    const normLong = normalizePaySummary(
      'This is an overly long non-verb summary string that would break biometric prompt truncation on pay CLI v0.30.0',
      'long-test',
    )
    assert.ok(normLong.length >= 24 && normLong.length <= 63)
    assert.ok(isValidPaySummary(normLong))
  })

  test('buildWellKnownX402 emits dual v1+v2 manifest with Bazaar Draft 2020-12 and 0-SOL-gas facilitators only', () => {
    const manifest = buildWellKnownX402()
    assert.equal(manifest.version, 1)
    assert.equal(manifest.x402Version, 2)
    assert.equal(manifest.site, FTL_ORIGIN)
    assert.equal(manifest.lpZap.programId, LP_ZAP_PROGRAM_ID)
    assert.equal(manifest.lpZap.feeBps, 1)
    assert.equal(manifest.lpZap.venuesCount, 37)
    assert.equal(manifest.resources.length, DEFAULT_X402_ENDPOINTS.length)

    for (const url of manifest.resources) {
      assert.ok(url.startsWith('https://ftl.holosol.xyz/api/x402/'), `Expected concrete FTL URL, got ${url}`)
      assert.ok(!/[{}*]/.test(url), `Wildcard URL disallowed: ${url}`)
    }

    // Only healthy v2 facilitators (PayAI, Kobaru, Ultravioleta); never v1-only Mogami
    const facNames = manifest.facilitators.map(f => f.name)
    assert.deepEqual(facNames, ['PayAI', 'Kobaru', 'Ultravioleta'])
    assert.ok(!facNames.some(n => /mogami/i.test(n)))
    for (const fac of manifest.facilitators) {
      assert.equal(fac.x402Version, 2)
      assert.equal(fac.zeroSolGas, true)
      assert.ok(fac.solanaFeePayer.length >= 32)
    }

    // Every endpoint carries Bazaar Draft 2020-12 extension & fits easily in 12 KiB PAYMENT-REQUIRED budget
    for (const ep of manifest.endpoints) {
      assert.equal(ep.accepts.length, FTL_X402_FACILITATORS.length + 1)
      const solAccepts = ep.accepts.filter((a: any) => a.network === SOLANA_CAIP2)
      const baseAccepts = ep.accepts.filter((a: any) => a.network === 'eip155:8453')
      assert.equal(solAccepts.length, FTL_X402_FACILITATORS.length)
      assert.equal(baseAccepts.length, 1)
      for (const acc of solAccepts) {
        assert.equal(acc.scheme, 'exact')
        assert.equal(acc.network, SOLANA_CAIP2)
        assert.equal(acc.asset, SOLANA_USDC_MINT)
        assert.equal(acc.payTo, SOLANA_TREASURY)
        assert.equal(acc.extra.payToAta, SOLANA_USDC_ATA)
        assert.equal(acc.amount, String(ep.priceUsdcMicro))
      }
      assert.equal(baseAccepts[0].scheme, 'exact')
      assert.equal(baseAccepts[0].asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
      assert.equal(baseAccepts[0].payTo, '0x8A193833B5a78dB53E70e3a4a4f9bbb5975F3FC1')
      assert.equal(baseAccepts[0].extra.name, 'USD Coin')
      assert.equal(baseAccepts[0].extra.version, '2')
      assert.equal(baseAccepts[0].amount, String(ep.priceUsdcMicro))
      assert.equal(ep.extensions.bazaar.schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
      assert.equal(ep.extensions.bazaar.info.input.type, 'http')
      assert.equal(ep.extensions.bazaar.info.input.method, 'POST')
      assert.equal(ep.extensions.bazaar.info.input.bodyType, 'json')
      const simulatedHeaderB64 = Buffer.from(
        JSON.stringify({
          x402Version: 2,
          error: 'Payment Required',
          resource: { url: ep.url, description: ep.summary, mimeType: 'application/json' },
          accepts: ep.accepts,
          extensions: ep.extensions,
        }),
      ).toString('base64')
      assert.ok(
        Buffer.byteLength(simulatedHeaderB64) <= 12_288,
        `PAYMENT-REQUIRED header too large for ${ep.id}: ${Buffer.byteLength(simulatedHeaderB64)} B`,
      )
    }
  })

  test('buildOpenApiSpec satisfies pay v0.30.0 rules and has 0 broken $refs', () => {
    const spec = buildOpenApiSpec()
    assert.equal(spec.openapi, '3.1.0')
    assert.equal(spec.servers.length, 1)
    assert.equal(spec.servers[0].url, 'https://ftl.holosol.xyz')
    assert.deepEqual(spec.security, [])
    assert.deepEqual(spec.info['x-x402'].facilitators, ['PayAI', 'Kobaru', 'Ultravioleta'])

    const pathKeys = Object.keys(spec.paths)
    assert.equal(pathKeys.length, DEFAULT_X402_ENDPOINTS.length)

    for (const ep of DEFAULT_X402_ENDPOINTS) {
      const op = (spec.paths[ep.path] as any)?.post
      assert.ok(op, `Missing POST operation for ${ep.path}`)
      assert.ok(op.summary.length >= 24 && op.summary.length <= 63, `Summary out of 24..63 bounds: ${op.summary}`)
      assert.ok(isValidPaySummary(op.summary), `Summary missing leading action verb: ${op.summary}`)
      assert.deepEqual(op['x-payment-info'].protocols, ['x402'])
      assert.equal(op['x-payment-info'].price.mode, 'fixed')
      assert.equal(op['x-payment-info'].price.currency, 'USD')
      assert.ok(Number(op['x-payment-info'].price.amount) > 0)
      assert.ok(op.requestBody?.content?.['application/json']?.example)
      assert.ok(op.responses['402']?.headers?.['PAYMENT-REQUIRED'])
    }

    const refs = collectJsonRefs(spec)
    assert.ok(refs.length > 0)
    for (const ref of refs) {
      assert.notEqual(resolveJsonPointer(spec, ref), undefined, `Broken OpenAPI $ref: ${ref}`)
    }
  })

  test('merges dynamic spawner entries (15+ concrete resources) across x402, OpenAPI, MCP, Agent Card, and llms.txt', async () => {
    const liveDynamic: DynamicX402Entry[] = [
      {
        path: '/api/x402/d/meteora-dlmm/add-liquidity-by-strategy',
        method: 'POST',
        summary: 'Add Meteora DLMM liquidity by strategy atomically',
        description: 'Builds and simulates a Meteora DLMM addLiquidityByStrategy atomic transaction via lp-zap.',
        priceMicroUsdc: 600,
        mcpToolName: 'ftl_d_meteora_dlmm_add_liquidity',
        programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
        confidence: 0.96,
        source: 'hybrid',
        inputSchema: {
          type: 'object',
          required: ['wallet', 'pool', 'amountLamports'],
          properties: {
            wallet: { type: 'string' },
            pool: { type: 'string' },
            amountLamports: { type: 'string' },
          },
        },
        outputSchema: {
          type: 'object',
          required: ['ok', 'simOk', 'txBase64'],
          properties: {
            ok: { type: 'boolean' },
            simOk: { type: 'boolean' },
            txBase64: { type: 'string' },
          },
        },
      },
      // Adversarial dynamic entries that MUST be filtered out:
      {
        path: '/api/x402/d/lp-zap/self-compose',
        summary: 'Attempt disallowed self-compose of lp-zap program',
        description: 'Must be filtered out.',
        priceMicroUsdc: 500,
        programId: LP_ZAP_PROGRAM_ID,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
      },
      {
        path: '/api/x402/lp-zap/in', // collides with static endpoint -> static wins
        summary: 'Duplicate collision entry that must be ignored',
        description: 'Must not overwrite static.',
        priceMicroUsdc: 9999,
        programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
      },
    ]

    const opts: X402CatalogOptions = {
      getDynamicEntries: () => liveDynamic,
    }

    const x402 = buildWellKnownX402(opts)
    assert.equal(x402.resources.length, 15)
    assert.equal(x402.endpointCounts.core, 14)
    assert.equal(x402.endpointCounts.discovered, 1)
    assert.ok(x402.resources.includes('https://ftl.holosol.xyz/api/x402/d/meteora-dlmm/add-liquidity-by-strategy'))
    assert.ok(!x402.resources.some(u => u.includes('self-compose')))
    // Static price preserved on collision
    const staticZapIn = x402.endpoints.find(e => e.path === '/api/x402/lp-zap/in')
    assert.equal(staticZapIn?.priceUsdcMicro, 500)

    const openapi = buildOpenApiSpec(opts)
    assert.equal(Object.keys(openapi.paths).length, 15)
    assert.ok(openapi.paths['/api/x402/d/meteora-dlmm/add-liquidity-by-strategy'])

    const mcp = buildMcpManifest(opts)
    assert.equal(mcp.tools.length, 15)
    assert.ok(mcp.tools.some(t => t.name === 'ftl_d_meteora_dlmm_add_liquidity'))

    const card = buildAgentCard(opts)
    assert.equal(card.skills.length, 15)
    assert.ok(card.skills.some(s => s.mcpTool === 'ftl_d_meteora_dlmm_add_liquidity'))

    const llms = buildLlmsTxtX402Section(opts)
    assert.match(llms, /Active Endpoints: 15 \(14 core \+ 1 dynamically discovered\)/)
    assert.match(llms, /POST \/api\/x402\/d\/meteora-dlmm\/add-liquidity-by-strategy \(\$0\.0006 USDC\)/)

    const llmsIndex = buildLlmsTxtX402Section(opts, 'index')
    assert.match(llmsIndex, /Active Endpoints: 15 \(14 core \+ 1 dynamically discovered\)/)
    assert.match(llmsIndex, /Full Endpoint Catalog: https:\/\/ftl\.holosol\.xyz\/llms-full\.txt \(15 endpoints\)/)
    assert.match(llmsIndex, /MCP Streamable HTTP: /)
    assert.match(llmsIndex, /Dynamically discovered endpoints: 1 listed in https:\/\/ftl\.holosol\.xyz\/llms-full\.txt and https:\/\/ftl\.holosol\.xyz\/\.well-known\/x402\.json/)
    assert.ok(!llmsIndex.includes('/api/x402/d/meteora-dlmm/add-liquidity-by-strategy'))
    assert.ok(llmsIndex.includes('/api/x402/lp-zap/in'))

    const surface = buildLlmsFullProtocolSurface(opts)
    assert.match(surface, /## Full Protocol Surface/)
    assert.match(surface, /RFC 9727 API Catalog: https:\/\/ftl\.holosol\.xyz\/\.well-known\/api-catalog/)

    // Verify dynamic entries pass through uncapped (zero arbitrary 64 ceiling)
    const manyDynamic: DynamicX402Entry[] = Array.from({ length: 80 }, (_, i) => ({
      path: `/api/x402/d/prog-${i}/act-${i}`,
      summary: `Execute discovered Solana program action ${i}`,
      description: `Action ${i}`,
      priceMicroUsdc: 500,
      programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
    }))
    const uncapped = buildWellKnownX402({ dynamicEntries: manyDynamic })
    assert.equal(uncapped.endpointCounts.discovered, 80)
    assert.equal(uncapped.resources.length, 14 + 80)
  })

  test('HTTP routes serve /.well-known/x402(.json), /openapi.json, /.well-known/mcp.json, GET/POST /mcp, and /.well-known/agent-card.json', async () => {
    const custom15th: X402CatalogEndpoint = {
      id: 'composer-yolo',
      path: '/api/x402/composer/yolo',
      method: 'POST',
      priceUsdcMicro: 600,
      summary: 'Execute multi-attempt Solana composer build loop',
      description: 'Multi-attempt build and simulate loop returning an unsigned v0 transaction.',
      tags: ['composer', 'solana'],
      inputExample: { payer: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', intent: 'swap 0.1 SOL to USDC' },
      outputExample: { ok: true, txBase64: 'AQ==' },
      inputSchema: { type: 'object', required: ['payer', 'intent'], properties: { payer: { type: 'string' }, intent: { type: 'string' } } },
      outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
    }

    let executedCalls = 0
    const srv = await startTestServer({
      endpoints: [...DEFAULT_X402_ENDPOINTS, custom15th],
      executeTool: async ({ endpoint, args, req }) => {
        if (req.headers['x-holosol-session'] === 'hs_valid_test_session') {
          executedCalls++
          return { status: 200, body: { ok: true, endpointId: endpoint.id, echoed: args } }
        }
        if (req.headers['x-trigger-secret-error'] === '1') {
          throw new Error('upstream failed Bearer supersecrettoken123 at 100.64.12.9:8080 /Users/stacc/hooked.json\n    at secretStackFrame')
        }
        return null // unpaid -> fall through to x402 payment quote
      },
    })
    after(() => srv.close())

    // 1. /.well-known/x402 and /.well-known/x402.json parity + HEAD + discovery headers
    const rX402 = await fetch(`${srv.base}/.well-known/x402`)
    const rX402Json = await fetch(`${srv.base}/.well-known/x402.json`)
    const rX402Head = await fetch(`${srv.base}/.well-known/x402.json`, { method: 'HEAD' })
    assert.equal(rX402.status, 200)
    assert.equal(rX402Json.status, 200)
    assert.equal(rX402Head.status, 200)
    assert.equal(await rX402Head.text(), '')
    assert.match(rX402Json.headers.get('link') ?? '', /rel="payment"/)
    assert.match(rX402Json.headers.get('link') ?? '', /rel="mcp"/)
    assert.equal(rX402Json.headers.get('x-holosol-discovery'), 'https://ftl.holosol.xyz/.well-known/x402.json')
    assert.equal(rX402Json.headers.get('vary'), 'Accept')

    const jX402 = await rX402.json() as any
    const jX402Json = await rX402Json.json() as any
    assert.deepEqual(jX402, jX402Json)
    assert.equal(jX402.resources.length, 15)

    // 2. /openapi.json and /swagger.json parity
    const rOas = await fetch(`${srv.base}/openapi.json`)
    const rSwagger = await fetch(`${srv.base}/swagger.json`)
    assert.equal(rOas.status, 200)
    assert.equal(rSwagger.status, 200)
    const oas = await rOas.json() as any
    assert.deepEqual(oas, await rSwagger.json())
    assert.equal(Object.keys(oas.paths).length, 15)

    // 3. /.well-known/agent-card.json and /.well-known/agent.json parity
    const rCard = await fetch(`${srv.base}/.well-known/agent-card.json`)
    const rCardAlias = await fetch(`${srv.base}/.well-known/agent.json`)
    assert.equal(rCard.status, 200)
    assert.equal(rCardAlias.status, 200)
    const card = await rCard.json() as any
    assert.deepEqual(card, await rCardAlias.json())
    assert.equal(card.url, 'https://ftl.holosol.xyz/a2a')
    assert.equal(card.skills.length, 15)

    // 4. /.well-known/mcp.json and GET /mcp parity
    const rMcpManifest = await fetch(`${srv.base}/.well-known/mcp.json`)
    const rMcpGet = await fetch(`${srv.base}/mcp`)
    assert.equal(rMcpManifest.status, 200)
    assert.equal(rMcpGet.status, 200)
    const mcpManifest = await rMcpManifest.json() as any
    assert.deepEqual(mcpManifest, await rMcpGet.json())
    assert.equal(mcpManifest.mcpVersion, MCP_PROTOCOL_VERSION)
    assert.equal(mcpManifest.tools.length, 15)

    // 5. POST /mcp JSON-RPC 2.0 initialize, notifications/initialized, ping, tools/list
    const initRes = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION } }),
    })
    assert.equal(initRes.status, 200)
    const initJson = await initRes.json() as any
    assert.equal(initJson.result.protocolVersion, MCP_PROTOCOL_VERSION)
    assert.equal(initJson.result.serverInfo.name, 'ftl-x402')

    const notifRes = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notifRes.status, 202)

    const pingRes = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'ping' }),
    })
    assert.equal(pingRes.status, 200)
    assert.deepEqual((await pingRes.json() as any).result, {})

    const listRes = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    assert.equal(listRes.status, 200)
    const listJson = await listRes.json() as any
    assert.equal(listJson.result.tools.length, 15)
    assert.deepEqual(
      listJson.result.tools.map((t: any) => t.name),
      mcpManifest.tools.map((t: any) => t.name),
    )

    // 6. POST /mcp tools/call unpaid returns x402 v2 payment quote (never bypasses paywall)
    const unpaidCall = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: mcpToolNameForEndpoint(DEFAULT_X402_ENDPOINTS[0]), arguments: { wallet: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' } },
      }),
    })
    assert.equal(unpaidCall.status, 200)
    const unpaidJson = await unpaidCall.json() as any
    assert.equal(unpaidJson.result.isError, true)
    assert.equal(unpaidJson.result.structuredContent.paymentRequired, true)
    assert.equal(unpaidJson.result.structuredContent.priceUsdcMicro, 500)
    assert.equal(unpaidJson.result.structuredContent.endpoint, 'https://ftl.holosol.xyz/api/x402/lp-zap/in')
    assert.equal(executedCalls, 0)

    // 7. POST /mcp tools/call with valid session executes wired handler cleanly
    const paidCall = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-holosol-session': 'hs_valid_test_session' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ftl_lp_zap_in', arguments: { solLamports: '100000000' } },
      }),
    })
    assert.equal(paidCall.status, 200)
    const paidJson = await paidCall.json() as any
    assert.equal(paidJson.result.isError, false)
    assert.equal(paidJson.result.structuredContent.ok, true)
    assert.equal(paidJson.result.structuredContent.endpointId, 'lp-zap-in')
    assert.equal(executedCalls, 1)

    // 8. resources/list & prompts/list return HTTP 200 with JSON-RPC -32601 (never HTTP 404)
    for (const method of ['resources/list', 'prompts/list', 'unknown/method']) {
      const r = await fetch(`${srv.base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method }),
      })
      assert.equal(r.status, 200, `${method} must return HTTP 200`)
      const j = await r.json() as any
      assert.equal(j.error?.code, -32601)
    }

    // 9. Error sanitization never leaks secrets, raw IPs, local paths, or stack traces
    const errCall = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trigger-secret-error': '1' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'ftl_lp_zap_in', arguments: {} },
      }),
    })
    assert.equal(errCall.status, 200)
    const errText = await errCall.text()
    assert.ok(!errText.includes('supersecrettoken123'))
    assert.ok(!errText.includes('100.64.12.9'))
    assert.ok(!errText.includes('/Users/stacc/hooked.json'))
    assert.ok(!errText.includes('secretStackFrame'))
  })

  test('adversarial inputs: rejects self-compose, proto pollution, deep nesting, oversized bodies, bad JSON, and bad HTTP methods', async () => {
    let executorCalled = false
    const srv = await startTestServer({
      executeTool: async () => {
        executorCalled = true
        return { status: 200, body: { ok: true } }
      },
    })
    after(() => srv.close())

    // Self-compose of lp-zap program in MCP tools/call (top-level programId & nested instructions[])
    for (const args of [
      { programId: LP_ZAP_PROGRAM_ID },
      { instructions: [{ programId: LP_ZAP_PROGRAM_ID, accounts: [] }] },
    ]) {
      const r = await fetch(`${srv.base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'ftl_composer_batch', arguments: args },
        }),
      })
      assert.equal(r.status, 200)
      const j = await r.json() as any
      assert.equal(j.result.isError, true)
      assert.match(j.result.structuredContent.error, /Self-composition of lp-zap program is disallowed/)
    }
    assert.equal(executorCalled, false, 'Self-compose must be rejected before executeTool')

    // Malformed JSON -> 400 -32700
    const badJson = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc": "2.0", "method": ',
    })
    assert.equal(badJson.status, 400)
    assert.equal((await badJson.json() as any).error.code, -32700)

    // JSON null body -> 400 -32600 (never 500/502)
    const nullBody = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    })
    assert.equal(nullBody.status, 400)
    assert.equal((await nullBody.json() as any).error.code, -32600)

    // Prototype pollution key -> 400 -32600
    const protoBody = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ftl_lp_zap_in","arguments":{"__proto__":{"polluted":true}}}}',
    })
    assert.equal(protoBody.status, 400)
    assert.equal((await protoBody.json() as any).error.code, -32600)

    // Deeply nested JSON (>12 levels) -> 400 -32600
    let deep: any = { leaf: 1 }
    for (let i = 0; i < 16; i++) deep = { nested: deep }
    const deepRes = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ftl_lp_zap_in', arguments: deep } }),
    })
    assert.equal(deepRes.status, 400)
    assert.equal((await deepRes.json() as any).error.code, -32600)

    // Oversized body (>32 KiB) -> 413 -32600
    const bigRes = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(40_000) } }),
    })
    assert.equal(bigRes.status, 413)
    assert.equal((await bigRes.json() as any).error.code, -32600)

    // Unknown tool & non-object arguments -> HTTP 200 JSON-RPC -32602
    const unkTool = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'nonexistent_tool' } }),
    })
    assert.equal(unkTool.status, 200)
    assert.equal((await unkTool.json() as any).error.code, -32602)

    const badArgs = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'ftl_lp_zap_in', arguments: ['bad'] } }),
    })
    assert.equal(badArgs.status, 200)
    assert.equal((await badArgs.json() as any).error.code, -32602)

    // Unsupported HTTP methods -> 405
    for (const [m, p] of [
      ['POST', '/.well-known/x402.json'],
      ['PUT', '/openapi.json'],
      ['DELETE', '/.well-known/mcp.json'],
      ['DELETE', '/mcp'],
      ['POST', '/.well-known/agent-card.json'],
    ] as const) {
      const r = await fetch(`${srv.base}${p}`, { method: m })
      assert.equal(r.status, 405, `${m} ${p} should return 405`)
      assert.ok(r.headers.get('allow'))
    }
  })
})
