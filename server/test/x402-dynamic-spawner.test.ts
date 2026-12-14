import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { VersionedTransaction } from '@solana/web3.js'
import {
  buildAgentCard,
  buildMcpTools,
  buildOpenApiSpec,
  buildWellKnownX402,
  validateEndpointSpec as validateCatalogEndpointSpec,
} from '../src/x402/catalog.ts'
import {
  buildCompliantSummary,
  createDynamicX402Spawner,
  DEFAULT_IDLE_PRUNE_MS,
  DEFAULT_RECENT_HIT_WINDOW_MS,
  dispatchDynamicMcpTool,
  getDynamicX402CatalogEntries,
  handleDynamicX402Route,
  notifyDiscoveryRefresh,
  recordComposerDiscovery,
  SLUG_REGEX,
  type ComposerLearnedResult,
} from '../src/x402/dynamic-spawner.ts'
import {
  createX402Paywall,
  validateEndpointSpec as validatePaywallEndpointSpec,
} from '../src/x402/paywall.ts'
import {
  LP_ZAP_PROGRAM_ID,
  PAYMENT_REQUIRED_HEADER_MAX_BYTES,
  PINNED_FACILITATORS,
  SOLANA_MAINNET_CAIP2,
  SOLANA_USDC_MINT,
} from '../src/x402/types.ts'

const ORCA_PROGRAM = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc'
const METEORA_DLMM_PROGRAM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'
const RAYDIUM_CLMM_PROGRAM = 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'
const CUSTOM_DEX_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
const MARINADE_PROGRAM = 'MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD'
const TEST_WALLET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'
const TEST_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'
const TEST_MINT = 'So11111111111111111111111111111111111111112'
const MOCK_BLOCKHASH = '11111111111111111111111111111111'

function makeTmpPersistPath(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftl-spawner-test-'))
  return path.join(dir, `${name}.json`)
}

function makeMockRpcFetch(opts?: { simErr?: unknown; throwMsg?: string }): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    if (opts?.throwMsg) throw new Error(opts.throwMsg)
    const payload = JSON.parse(String(init?.body ?? '{}'))
    if (payload.method === 'getLatestBlockhash') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id ?? 1,
          result: { value: { blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 345_678_900 } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (payload.method === 'simulateTransaction') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id ?? 1,
          result: {
            value: {
              err: opts?.simErr ?? null,
              logs: ['Program log: dynamic-spawner-sim-ok'],
              unitsConsumed: 142_300,
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

function makeMockFacilitatorFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/verify')) {
      return new Response(JSON.stringify({ isValid: true, payer: TEST_WALLET }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/settle')) {
      return new Response(
        JSON.stringify({
          success: true,
          transaction: '5MockSettledTxSig111111111111111111111111111111111111111111111111111111111111111111',
          network: SOLANA_MAINNET_CAIP2,
          payer: TEST_WALLET,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 })
  }) as typeof fetch
}

function makePaymentSignatureHeader(priceMicroUsdc: number, resourceUrl: string): string {
  const fac = PINNED_FACILITATORS[0]
  const payload = {
    x402Version: 2,
    resource: { url: resourceUrl, description: 'test', mimeType: 'application/json' },
    accepted: {
      scheme: 'exact',
      network: SOLANA_MAINNET_CAIP2,
      amount: String(priceMicroUsdc),
      asset: SOLANA_USDC_MINT,
      payTo: 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv',
      maxTimeoutSeconds: 60,
      extra: { feePayer: fac.feePayer, facilitator: fac.url, facilitatorName: fac.name },
    },
    payload: {
      transaction: Buffer.from('mock-signed-x402-usdc-tx-' + cryptoRandomHex(8)).toString('base64'),
    },
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

function cryptoRandomHex(bytes: number): string {
  return Array.from({ length: bytes }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join('')
}

function sampleOrcaLearned(): ComposerLearnedResult {
  return {
    address: ORCA_PROGRAM,
    recognizedAs: 'orca',
    program: { exists: true, executable: true, owner: 'BPFLoaderUpgradeab1e11111111111111111111111', recognizedAs: 'orca' },
    hasPublishedIdl: true,
    idlInstructionCount: 2,
    idl: {
      name: 'whirlpool',
      instructions: [
        {
          name: 'swap',
          discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
          accounts: [
            { name: 'token_program', writable: false, signer: false, address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
            { name: 'token_authority', writable: false, signer: true },
            { name: 'whirlpool', writable: true, signer: false },
            { name: 'token_mint_a', writable: false, signer: false },
          ],
          args: [{ name: 'amount', type: 'u64' }],
        },
      ],
    },
    instructions: [
      {
        name: 'swap',
        nameSource: 'idl',
        discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
        accounts: [
          { name: 'token_program', signer: false, writable: false, address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
          { name: 'token_authority', signer: true, writable: false },
          { name: 'whirlpool', signer: false, writable: true },
          { name: 'token_mint_a', signer: false, writable: false },
        ],
        argsHex: ['40420f0000000000'],
        observedIn: 5,
        exampleSignatures: [
          'SigOrcaSwap111111111111111111111111111111111111111111111111111111111111111',
          'SigOrcaSwap222222222222222222222222222222222222222222222222222222222222222',
          'SigOrcaSwap333333333333333333333333333333333333333333333333333333333333333',
        ],
        cpiCallees: [
          { program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', name: 'SPL Token' },
          { program: METEORA_DLMM_PROGRAM, name: 'meteora-dlmm' },
        ],
        mints: [TEST_MINT],
      },
      {
        // Duplicate alias with same discriminator should merge cleanly into `orca/swap`
        name: 'swap_ix',
        nameSource: 'discriminator',
        discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
        accounts: [
          { name: 'token_program', signer: false, writable: false },
          { name: 'token_authority', signer: true, writable: false },
          { name: 'whirlpool', signer: false, writable: true },
        ],
        observedIn: 2,
        exampleSignatures: [
          'SigOrcaSwap444444444444444444444444444444444444444444444444444444444444444',
        ],
      },
      {
        // Anchor self-CPI event must always be skipped
        name: 'anchor_self_cpi_event',
        nameSource: 'idl',
        discriminator: [228, 69, 165, 46, 81, 203, 154, 29],
        accounts: [],
        observedIn: 12,
      },
    ],
    mintsObserved: [TEST_MINT],
  }
}

describe('Dynamic Greedy/Opportunistic x402 Auto-Spawner', () => {
  it('1. rejects self-compose lp-zap and pure System/ComputeBudget/Token/non-executable stubs', () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('reject'),
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    const selfRes = spawner.recordComposerDiscovery({
      address: LP_ZAP_PROGRAM_ID,
      recognizedAs: 'lp-zap',
      hasPublishedIdl: true,
      instructions: [{ name: 'compose', discriminator: [0, 1, 2, 3, 4, 5, 6, 7], observedIn: 20 }],
    })
    assert.equal(selfRes.accepted, false)
    assert.equal(selfRes.rejectedReason, 'self_compose_disallowed')
    assert.equal(spawner.listRecords().length, 0)

    const stubs = [
      '11111111111111111111111111111111',
      'ComputeBudget111111111111111111111111111111',
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
      'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
      'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
    ]
    for (const pid of stubs) {
      const r = spawner.recordComposerDiscovery({
        address: pid,
        hasPublishedIdl: true,
        instructions: [{ name: 'transfer', discriminator: [1, 2, 3, 4, 5, 6, 7, 8], observedIn: 10 }],
      })
      assert.equal(r.accepted, false)
      assert.equal(r.rejectedReason, 'trivial_core_program_disallowed')
    }

    const nonExec = spawner.recordComposerDiscovery({
      address: CUSTOM_DEX_PROGRAM,
      program: { exists: true, executable: false },
      hasPublishedIdl: true,
      instructions: [{ name: 'route', discriminator: [1, 2, 3, 4, 5, 6, 7, 8], observedIn: 10 }],
    })
    assert.equal(nonExec.accepted, false)
    assert.equal(nonExec.rejectedReason, 'program_not_executable')
    assert.equal(spawner.listRecords().length, 0)
  })

  it('2. enforces graduation gates (IDL OR >=3 consistent mainnet samples with confidence >=0.75)', () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('gate'),
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    // Only 2 mainnet samples without IDL -> MUST NOT graduate
    const failRes = spawner.recordComposerDiscovery({
      address: CUSTOM_DEX_PROGRAM,
      recognizedAs: 'Jupiter v6',
      hasPublishedIdl: false,
      instructions: [
        {
          name: 'shared_accounts_route',
          nameSource: 'discriminator',
          discriminator: [193, 32, 155, 51, 65, 217, 156, 12],
          accounts: [
            { name: 'user', signer: true, writable: true },
            { name: 'pool', signer: false, writable: true },
            { name: 'mint', signer: false, writable: false },
          ],
          observedIn: 2,
          exampleSignatures: ['SigA111111111111111111111111111111111111111', 'SigB222222222222222222222222222222222222222'],
        },
      ],
    })
    assert.equal(failRes.accepted, true)
    assert.equal(failRes.graduated.length, 0)
    assert.ok(failRes.skipped.some((s) => s.reason.includes('insufficient_tx_samples')))

    // 4 mainnet samples without IDL + consistent accounts -> graduates as mainnet-tx with confidence >= 0.75
    const passRes = spawner.recordComposerDiscovery({
      address: CUSTOM_DEX_PROGRAM,
      recognizedAs: 'Jupiter v6',
      hasPublishedIdl: false,
      instructions: [
        {
          name: 'shared_accounts_route',
          nameSource: 'discriminator',
          discriminator: [193, 32, 155, 51, 65, 217, 156, 12],
          accounts: [
            { name: 'user', signer: true, writable: true, evidence: 'observed 4/4x: 9xQe...' },
            { name: 'pool', signer: false, writable: true, evidence: 'observed 4/4x: 58oQ...' },
            { name: 'token_program', signer: false, writable: false, address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
          ],
          observedIn: 4,
          exampleSignatures: [
            'Sig111111111111111111111111111111111111111111',
            'Sig222222222222222222222222222222222222222222',
            'Sig333333333333333333333333333333333333333333',
            'Sig444444444444444444444444444444444444444444',
          ],
        },
      ],
    })
    assert.equal(passRes.graduated.length, 1)
    const rec = passRes.graduated[0]
    assert.equal(rec.programSlug, 'jupiter-v6')
    assert.equal(rec.actionSlug, 'shared-accounts-route')
    assert.equal(rec.source, 'mainnet-tx')
    assert.ok(rec.confidence >= 0.75, `expected confidence >= 0.75, got ${rec.confidence}`)
    assert.ok(rec.txSamples >= 4)
    assert.match(rec.programSlug, SLUG_REGEX)
    assert.match(rec.actionSlug, SLUG_REGEX)
  })

  it('3. greedily merges alias duplicates and spawns multi-program CPI composite groups with provenance', () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('composite'),
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    const learned = sampleOrcaLearned()
    learned.compositeChains = [
      {
        actionName: 'withdraw-swap-add-liquidity',
        steps: [
          { programId: ORCA_PROGRAM, programName: 'orca', actionName: 'decrease_liquidity' },
          { programId: CUSTOM_DEX_PROGRAM, programName: 'jupiter-v6', actionName: 'swap' },
          { programId: RAYDIUM_CLMM_PROGRAM, programName: 'raydium-clmm', actionName: 'increase_liquidity' },
        ],
        observedIn: 4,
        exampleSignatures: [
          'CompSig111111111111111111111111111111111111111',
          'CompSig222222222222222222222222222222222222222',
          'CompSig333333333333333333333333333333333333333',
          'CompSig444444444444444444444444444444444444444',
        ],
        mints: [TEST_MINT],
      },
    ]

    const res = recordComposerDiscovery(learned, { spawner, notifyOrigin: false })
    assert.equal(res.accepted, true)

    // `orca/swap` merged `swap` + `swap_ix` into ONE record (not 2)
    const swapRec = spawner.getRecord('orca', 'swap')
    assert.ok(swapRec, 'orca/swap should graduate')
    assert.equal(swapRec.source, 'hybrid')
    assert.ok(swapRec.aliases.includes('swap'))
    assert.ok(swapRec.aliases.includes('swap_ix'))
    assert.ok(swapRec.txSamples >= 4)

    // Auto-inferred recurring CPI composite: `orca/swap-via-meteora-dlmm` (SPL Token filtered out!)
    const cpiComposite = spawner.getRecord('orca', 'swap-via-meteora-dlmm')
    assert.ok(cpiComposite, 'orca/swap-via-meteora-dlmm should graduate')
    assert.equal(cpiComposite.isComposite, true)
    assert.deepEqual(cpiComposite.cpiPrograms, [ORCA_PROGRAM, METEORA_DLMM_PROGRAM])
    assert.equal(cpiComposite.cpiProvenance.length, 2)
    assert.equal(cpiComposite.cpiProvenance[0].role, 'primary')
    assert.equal(cpiComposite.cpiProvenance[1].role, 'cpi-callee')
    assert.equal(cpiComposite.cpiProvenance[1].programSlug, 'meteora-dlmm')

    // Explicit 3-program composite chain: `orca/withdraw-swap-add-liquidity`
    const chainComposite = spawner.getRecord('orca', 'withdraw-swap-add-liquidity')
    assert.ok(chainComposite, 'orca/withdraw-swap-add-liquidity should graduate')
    assert.equal(chainComposite.isComposite, true)
    assert.equal(chainComposite.cpiPrograms.length, 3)
    assert.ok(chainComposite.priceMicroUsdc >= 800 && chainComposite.priceMicroUsdc <= 1000)

    // `anchor_self_cpi_event` was skipped
    assert.equal(spawner.getRecord('orca', 'anchor-self-cpi-event'), undefined)
  })

  it('4. enforces pay v0.30.0 summaries (24..63 chars), <=12KiB PAYMENT-REQUIRED, and merges cleanly into catalog.ts', () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('catalog'),
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    spawner.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })

    // Edge-case summary lengths
    for (const [p, a, comp] of [
      ['ab', 'xy', false],
      ['very-long-solana-dex-protocol-name-v2', 'super-long-concentrated-liquidity-rebalance-action', true],
      ['orca', 'swap', false],
    ] as const) {
      const s = buildCompliantSummary(p, a, comp)
      assert.ok(s.length >= 24 && s.length <= 63, `summary length out of bounds: "${s}" (${s.length})`)
      assert.match(s, /^[A-Z][a-z]+\s/)
    }

    const entries = getDynamicX402CatalogEntries({ spawner })
    assert.ok(entries.length >= 2)
    for (const entry of entries) {
      assert.ok(entry.summary.length >= 24 && entry.summary.length <= 63)
      assert.ok(entry.priceMicroUsdc >= 500 && entry.priceMicroUsdc <= 1000)
      assert.equal(entry.priceMicroUsdc, entry.priceUsdcMicro)
      assert.match(entry.mcpToolName, /^ftl_d_[a-z0-9_]+$/)

      const paywallIssues = validatePaywallEndpointSpec(entry)
      assert.deepEqual(paywallIssues, [], `paywall spec issues for ${entry.path}`)
      const catalogIssues = validateCatalogEndpointSpec(entry)
      assert.deepEqual(catalogIssues, [], `catalog spec issues for ${entry.path}`)
    }

    // Live integration with x402-comp-16's catalog.ts builders!
    const catalogOpts = { getDynamicEntries: () => getDynamicX402CatalogEntries({ spawner }) }
    const wellKnown = buildWellKnownX402(catalogOpts)
    const openapi = buildOpenApiSpec(catalogOpts)
    const mcpTools = buildMcpTools(catalogOpts)
    const agentCard = buildAgentCard(catalogOpts)

    assert.ok(wellKnown.resources.some((r: string) => r.includes('/api/x402/d/orca/swap')))
    assert.ok(openapi.paths['/api/x402/d/orca/swap'], 'OpenAPI should include dynamic route')
    assert.ok(mcpTools.some((t: any) => t.name === 'ftl_d_orca_swap'), 'MCP tools/list should include dynamic tool')
    assert.ok(agentCard.skills.some((s: any) => s.id === 'd-orca-swap'), 'Agent card should include dynamic skill')
  })

  it('5. graduates 120+ qualified endpoints uncapped with zero headcount ceiling and ranks highest activity first', () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('uncapped120'),
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    const instructions = Array.from({ length: 120 }, (_, idx) => ({
      name: `action_cluster_${idx}`,
      nameSource: 'idl',
      discriminator: [10, 20, 30, 40, 50, 60, (idx >> 8) & 0xff, idx & 0xff],
      accounts: [
        { name: 'wallet', signer: true, writable: true },
        { name: 'pool', signer: false, writable: true },
      ],
      observedIn: idx + 1,
    }))

    const res = spawner.recordComposerDiscovery(
      {
        address: CUSTOM_DEX_PROGRAM,
        recognizedAs: 'jupiter-v6',
        hasPublishedIdl: true,
        instructions,
      },
      { notifyOrigin: false },
    )

    const active = spawner.listRecords()
    assert.equal(res.graduated.length, 120)
    assert.equal(res.activeCount, 120)
    assert.equal(active.length, 120)
    assert.equal(getDynamicX402CatalogEntries({ spawner }).length, 120)
    assert.equal(active[0].actionSlug, 'action-cluster-119')
    assert.ok(active.some((r) => r.actionSlug === 'action-cluster-0'))
  })

  it('6. serves GET /discovered, GET manifest card (200 + 3-rel Link), empty POST -> 402, and paid POST -> 200 simulated tx', async () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('routes'),
      rpcUrl: 'https://rpc.holosol.xyz',
      rpcFetch: makeMockRpcFetch(),
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    spawner.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })

    const paywall = createX402Paywall({
      publicOrigin: 'https://ftl.holosol.xyz',
      fetch: makeMockFacilitatorFetch(),
    })
    const deps = {
      spawner,
      paywall,
      rpcUrl: 'https://rpc.holosol.xyz',
      rpcFetch: makeMockRpcFetch(),
      publicOrigin: 'https://ftl.holosol.xyz',
    }

    // 6a. GET /api/x402/discovered
    const listRes = await handleDynamicX402Route(
      { method: 'GET', headers: {} },
      new URL('https://ftl.holosol.xyz/api/x402/discovered'),
      deps,
    )
    assert.ok(listRes)
    assert.equal(listRes.status, 200)
    const listBody = listRes.body as any
    assert.equal(listBody.ok, true)
    assert.ok(listBody.count >= 2)
    assert.ok(listRes.headers.link.includes('rel="payment"'))
    assert.ok(listRes.headers.link.includes('rel="mcp"'))
    assert.ok(listRes.headers.link.includes('rel="llms"'))
    assert.equal(listRes.headers.vary, 'Accept')

    // 6b. GET /api/x402/d/orca/swap -> HTTP 200 Discoverability++ manifest card
    const cardRes = await handleDynamicX402Route(
      { method: 'GET', headers: { accept: 'application/json' } },
      new URL('https://ftl.holosol.xyz/api/x402/d/orca/swap'),
      deps,
    )
    assert.ok(cardRes)
    assert.equal(cardRes.status, 200)
    const cardBody = cardRes.body as any
    assert.equal(cardBody.ok, true)
    assert.equal(cardBody.path, '/api/x402/d/orca/swap')
    assert.ok(cardBody.openapiFragment.paths['/api/x402/d/orca/swap'])
    assert.ok(cardBody.x402.paymentRequiredHeaderBytes <= PAYMENT_REQUIRED_HEADER_MAX_BYTES)
    assert.ok(cardRes.headers.link.includes('rel="payment"'))
    assert.equal(cardRes.headers.vary, 'Accept')

    // Markdown content negotiation on manifest card
    const mdCard = await handleDynamicX402Route(
      { method: 'GET', headers: { accept: 'text/markdown' } },
      new URL('https://ftl.holosol.xyz/api/x402/discovered/orca/swap'),
      deps,
    )
    assert.ok(mdCard)
    assert.equal(mdCard.status, 200)
    assert.ok(String(mdCard.body).includes('# Swap Orca'))

    // 6c. Empty POST -> HTTP 402 with <= 12 KiB PAYMENT-REQUIRED header (both canonical and alias path)
    for (const p of ['/api/x402/d/orca/swap', '/api/x402/discovered/orca/swap']) {
      const challengeRes = await handleDynamicX402Route(
        { method: 'POST', headers: { 'content-type': 'application/json' }, rawBody: '' },
        new URL(`https://ftl.holosol.xyz${p}`),
        deps,
      )
      assert.ok(challengeRes)
      assert.equal(challengeRes.status, 402)
      const header = challengeRes.headers['PAYMENT-REQUIRED']
      assert.ok(header, 'PAYMENT-REQUIRED header must be set')
      assert.ok(Buffer.byteLength(header, 'utf8') <= PAYMENT_REQUIRED_HEADER_MAX_BYTES)
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
      assert.equal(decoded.x402Version, 2)
      assert.equal(decoded.accepts.length, 4)
      assert.equal(decoded.accepts[0].extra.gasCostSol, 0)
      assert.equal(decoded.accepts[3].network, 'eip155:8453')
    }

    // 6d. Paid POST -> HTTP 200 with PAYMENT-RESPONSE + valid V0 txBase64 + holosolRpcHandled: true
    const rec = spawner.getRecord('orca', 'swap')!
    const paymentHeader = makePaymentSignatureHeader(rec.priceMicroUsdc, 'https://ftl.holosol.xyz/api/x402/d/orca/swap')
    const paidRes = await handleDynamicX402Route(
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'payment-signature': paymentHeader,
        },
        rawBody: JSON.stringify({
          wallet: TEST_WALLET,
          pool: TEST_POOL,
          mint: TEST_MINT,
          amount: '10000000',
        }),
      },
      new URL('https://ftl.holosol.xyz/api/x402/d/orca/swap'),
      deps,
    )
    assert.ok(paidRes)
    assert.equal(paidRes.status, 200)
    assert.ok(paidRes.headers['PAYMENT-RESPONSE'], 'PAYMENT-RESPONSE header must be set')
    const paidBody = paidRes.body as any
    assert.equal(paidBody.ok, true)
    assert.equal(paidBody.simOk, true)
    assert.equal(paidBody.blockhash, MOCK_BLOCKHASH)
    assert.equal(paidBody.holosolRpcHandled, true)
    assert.ok(typeof paidBody.txBase64 === 'string' && paidBody.txBase64.length > 50)
    assert.ok(Array.isArray(paidBody.accountsUsed) && paidBody.accountsUsed.length > 0)
    // Verify txBase64 deserializes as a real VersionedTransaction
    const tx = VersionedTransaction.deserialize(Buffer.from(paidBody.txBase64, 'base64'))
    assert.ok(tx.message.staticAccountKeys.length > 0)
    assert.equal(spawner.getRecord('orca', 'swap')?.callsServed, 1)
  })

  it('7. dispatches dynamic MCP tools through x402 paywall (unpaid -> 402, paid -> 200)', async () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('mcp'),
      rpcFetch: makeMockRpcFetch(),
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    spawner.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })

    const paywall = createX402Paywall({
      publicOrigin: 'https://ftl.holosol.xyz',
      fetch: makeMockFacilitatorFetch(),
      fleetToken: 'test-fleet-token-12345678',
    })

    // Unpaid MCP tool call MUST return 402
    const unpaid = await dispatchDynamicMcpTool(
      'ftl_d_orca_swap',
      { wallet: TEST_WALLET, pool: TEST_POOL, mint: TEST_MINT, amount: '50000' },
      {},
      { spawner, paywall, rpcFetch: makeMockRpcFetch() },
    )
    assert.ok(unpaid)
    assert.equal(unpaid.status, 402)

    // Authorized MCP tool call returns 200 simulated atomic tx
    const paid = await dispatchDynamicMcpTool(
      'ftl_d_orca_swap',
      { wallet: TEST_WALLET, pool: TEST_POOL, mint: TEST_MINT, amount: '50000' },
      { authorization: 'Bearer test-fleet-token-12345678' },
      { spawner, paywall, rpcFetch: makeMockRpcFetch() },
    )
    assert.ok(paid)
    assert.equal(paid.status, 200)
    assert.equal((paid.body as any).simOk, true)
    assert.equal((paid.body as any).holosolRpcHandled, true)

    // Unknown tool returns null
    const missing = await dispatchDynamicMcpTool('ftl_d_unknown_noop', {}, {}, { spawner, paywall })
    assert.equal(missing, null)
  })

  it('8. persists atomically (tmp+rename), reloads cleanly, strips tampered entries, and falls back when primary path is unwritable', () => {
    const persistPath = makeTmpPersistPath('persist')
    const spawner1 = createDynamicX402Spawner({
      persistPath,
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    spawner1.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })
    assert.ok(fs.existsSync(persistPath))

    // Ensure no leftover .tmp files remain in directory
    const leftovers = fs.readdirSync(path.dirname(persistPath)).filter((f) => f.endsWith('.tmp'))
    assert.equal(leftovers.length, 0)

    // Inject a tampered self-compose record into persisted JSON and verify reload rejects it
    const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
    raw.endpoints.push({
      ...raw.endpoints[0],
      key: 'lp-zap/compose',
      programId: LP_ZAP_PROGRAM_ID,
      programSlug: 'lp-zap',
      actionSlug: 'compose',
    })
    fs.writeFileSync(persistPath, JSON.stringify(raw), 'utf8')

    const spawner2 = createDynamicX402Spawner({
      persistPath,
      disableDiscoveryPing: true,
      autoLoad: true,
    })
    assert.ok(spawner2.getRecord('orca', 'swap'))
    assert.equal(spawner2.getRecord('lp-zap', 'compose'), undefined)

    // Unwritable primary path falls back cleanly
    const fallbackPath = makeTmpPersistPath('fallback')
    const spawner3 = createDynamicX402Spawner({
      persistPath: '/dev/null/cannot-mkdir/spawned-x402.json',
      fallbackPersistPath: fallbackPath,
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    spawner3.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })
    assert.equal(spawner3.getPersistPathUsed(), fallbackPath)
    assert.ok(fs.existsSync(fallbackPath))
  })

  it('9. runs bounded rate-limited opportunistic sweep and rate-limited fail-open notifyDiscoveryRefresh', async () => {
    let fakeNow = 1_765_000_000_000
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('sweep'),
      now: () => fakeNow,
      sweepCooldownMs: 30_000,
      refreshCooldownMs: 3_600_000,
      disableDiscoveryPing: false,
      autoLoad: false,
    })

    const pingCalls: string[] = []
    const mockPingFetch = (async (input: string | URL | Request) => {
      pingCalls.push(String(input))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    // Respects FTL_DISABLE_X402SCAN_PING=1, then verifies enabled rate-limiting + fail-open
    const prevEnv = process.env.FTL_DISABLE_X402SCAN_PING
    try {
      process.env.FTL_DISABLE_X402SCAN_PING = '1'
      const disabledRes = await notifyDiscoveryRefresh('https://ftl.holosol.xyz', {
        spawner,
        fetch: mockPingFetch,
      })
      assert.equal(disabledRes.attempted, false)
      assert.equal(disabledRes.skippedReason, 'disabled_by_env')
      assert.equal(pingCalls.length, 0)

      // Clear env flag to test live enabled rate-limiting & fail-open behavior
      delete process.env.FTL_DISABLE_X402SCAN_PING

      const ping1 = await notifyDiscoveryRefresh('https://ftl.holosol.xyz', { spawner, fetch: mockPingFetch })
      assert.equal(ping1.attempted, true)
      assert.equal(ping1.ok, true)
      assert.equal(pingCalls.length, 1)

      const ping2 = await notifyDiscoveryRefresh('https://ftl.holosol.xyz', { spawner, fetch: mockPingFetch })
      assert.equal(ping2.attempted, false)
      assert.equal(ping2.skippedReason, 'rate_limited')
      assert.equal(pingCalls.length, 1)

      // Network failure fails open without throwing
      fakeNow += 3_600_001
      const pingErr = await notifyDiscoveryRefresh('https://ftl.holosol.xyz', {
        spawner,
        fetch: (async () => {
          throw new Error('ECONNREFUSED 10.0.0.1:443')
        }) as typeof fetch,
      })
      assert.equal(pingErr.attempted, true)
      assert.equal(pingErr.ok, false)
      assert.equal(pingErr.skippedReason, 'network_error_fail_open')
    } finally {
      if (prevEnv === undefined) delete process.env.FTL_DISABLE_X402SCAN_PING
      else process.env.FTL_DISABLE_X402SCAN_PING = prevEnv
    }

    // POST /api/x402/spawn/sweep
    const mockComposer = {
      learnProgram: async (pid: string) => (pid === ORCA_PROGRAM ? sampleOrcaLearned() : { address: pid, instructions: [] }),
    }
    const sweep1 = await handleDynamicX402Route(
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer sweep-admin' },
        rawBody: JSON.stringify({ programs: [ORCA_PROGRAM, LP_ZAP_PROGRAM_ID], maxPrograms: 4 }),
      },
      new URL('https://ftl.holosol.xyz/api/x402/spawn/sweep'),
      { spawner, composer: mockComposer, disableDiscoveryPing: true, adminToken: 'sweep-admin' },
    )
    assert.ok(sweep1)
    assert.equal(sweep1.status, 200)
    const sweepBody = sweep1.body as any
    assert.equal(sweepBody.ok, true)
    assert.deepEqual(sweepBody.scannedPrograms, [ORCA_PROGRAM]) // LP_ZAP_PROGRAM_ID filtered out!
    assert.ok(sweepBody.graduatedCount >= 2)

    // Immediate second sweep is rate-limited (429 + Retry-After)
    const sweep2 = await handleDynamicX402Route(
      { method: 'POST', headers: { 'x-holosol-fleet-token': 'sweep-admin' }, rawBody: '{}' },
      new URL('https://ftl.holosol.xyz/api/x402/spawn/sweep'),
      { spawner, composer: mockComposer, disableDiscoveryPing: true, adminToken: 'sweep-admin' },
    )
    assert.ok(sweep2)
    assert.equal(sweep2.status, 429)
    assert.ok(Number(sweep2.headers['retry-after']) >= 1)

    // Anonymous and wrong-token sweeps are refused before any work.
    const anon = await handleDynamicX402Route(
      { method: 'POST', headers: {}, rawBody: '{}' },
      new URL('https://ftl.holosol.xyz/api/x402/spawn/sweep'),
      { spawner, composer: mockComposer, disableDiscoveryPing: true, adminToken: 'sweep-admin' },
    )
    assert.equal(anon?.status, 401)
    const wrong = await handleDynamicX402Route(
      { method: 'POST', headers: { authorization: 'Bearer nope' }, rawBody: '{}' },
      new URL('https://ftl.holosol.xyz/api/x402/spawn/sweep'),
      { spawner, composer: mockComposer, disableDiscoveryPing: true, adminToken: 'sweep-admin' },
    )
    assert.equal(wrong?.status, 401)
    const prevA = process.env.FTL_SPAWN_ADMIN_TOKEN
    const prevF = process.env.HOLOSOL_FLEET_TOKEN
    delete process.env.FTL_SPAWN_ADMIN_TOKEN
    delete process.env.HOLOSOL_FLEET_TOKEN
    try {
      const disabled = await handleDynamicX402Route(
        { method: 'POST', headers: { authorization: 'Bearer x' }, rawBody: '{}' },
        new URL('https://ftl.holosol.xyz/api/x402/spawn/sweep'),
        { spawner, composer: mockComposer, disableDiscoveryPing: true },
      )
      assert.equal(disabled?.status, 403)
    } finally {
      if (prevA !== undefined) process.env.FTL_SPAWN_ADMIN_TOKEN = prevA
      if (prevF !== undefined) process.env.HOLOSOL_FLEET_TOKEN = prevF
    }
  })

  it('10. blocks adversarial inputs and leaks zero secrets, raw IPs, or local paths on RPC errors', async () => {
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('security'),
      rpcFetch: makeMockRpcFetch({
        throwMsg:
          'Upstream https://rpc.holosol.xyz?api-key=SUPERSECRET999 failed at 100.64.12.34:8899 Bearer tok_live_abc123456 in /Users/stacc/secret.ts',
      }),
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    spawner.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })
    const rec = spawner.getRecord('orca', 'swap')!

    // Invalid pubkey
    const badWallet = await spawner.executeEndpoint(rec, { wallet: 'not-a-pubkey', pool: TEST_POOL, mint: TEST_MINT, amount: '10' })
    assert.equal(badWallet.status, 400)

    // Prototype pollution key
    const protoBody = JSON.parse('{"__proto__":{"polluted":true},"wallet":"9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"}')
    const badProto = await spawner.executeEndpoint(rec, protoBody)
    assert.equal(badProto.status, 400)

    // RPC error redaction: zero secrets, zero raw IPs, zero URLs, zero /Users paths
    const errRes = await spawner.executeEndpoint(rec, {
      wallet: TEST_WALLET,
      pool: TEST_POOL,
      mint: TEST_MINT,
      amount: '100000',
    })
    assert.equal(errRes.status, 502)
    const serialized = JSON.stringify(errRes.body)
    assert.ok(!serialized.includes('SUPERSECRET999'), 'secret leaked')
    assert.ok(!serialized.includes('tok_live_abc123456'), 'bearer token leaked')
    assert.ok(!serialized.includes('100.64.12.34'), 'raw IP leaked')
    assert.ok(!serialized.includes('/Users/stacc'), 'local path leaked')
    assert.ok(!serialized.includes('https://rpc.holosol.xyz'), 'raw URL leaked')
  })

  it('11. graduates 100+ distinct qualified programs live with zero headcount cap and exposes uncapped stats on GET /discovered', async () => {
    let fakeNow = 1_765_000_000_000
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('uncapped-multi'),
      now: () => fakeNow,
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    // Batch 1: 70 actions on Jupiter v6
    spawner.recordDiscovery(
      {
        address: CUSTOM_DEX_PROGRAM,
        recognizedAs: 'jupiter-v6',
        hasPublishedIdl: true,
        instructions: Array.from({ length: 70 }, (_, idx) => ({
          name: `route_kind_${idx}`,
          nameSource: 'idl',
          discriminator: [11, 22, 33, 44, 55, 66, (idx >> 8) & 0xff, idx & 0xff],
          accounts: [
            { name: 'wallet', signer: true, writable: true },
            { name: 'pool', signer: false, writable: true },
          ],
          observedIn: 2,
        })),
      },
      { notifyOrigin: false },
    )

    // Batch 2: 40 more actions on Marinade (total 110 — zero headcount eviction!)
    const res2 = spawner.recordDiscovery(
      {
        address: MARINADE_PROGRAM,
        recognizedAs: 'marinade',
        hasPublishedIdl: true,
        instructions: Array.from({ length: 40 }, (_, idx) => ({
          name: `stake_kind_${idx}`,
          nameSource: 'idl',
          discriminator: [21, 22, 33, 44, 55, 66, (idx >> 8) & 0xff, idx & 0xff],
          accounts: [{ name: 'wallet', signer: true, writable: true }],
          observedIn: 3,
        })),
      },
      { notifyOrigin: false },
    )

    assert.equal(res2.graduated.length, 40)
    assert.equal(res2.activeCount, 110)
    assert.equal(res2.prunedUnusedCount, 0)
    assert.equal(spawner.listRecords().length, 110)
    assert.equal(getDynamicX402CatalogEntries({ spawner }).length, 110)

    // GET /api/x402/discovered reports uncapped: true, activeCount: 110, prunedUnusedCount: 0, lastPrunedAt: null
    const listRes = await handleDynamicX402Route(
      { method: 'GET', headers: {} },
      new URL('https://ftl.holosol.xyz/api/x402/discovered'),
      { spawner },
    )
    assert.ok(listRes)
    assert.equal(listRes.status, 200)
    const listBody = listRes.body as any
    assert.equal(listBody.uncapped, true)
    assert.equal(listBody.activeCount, 110)
    assert.equal(listBody.count, 110)
    assert.equal(listBody.prunedUnusedCount, 0)
    assert.equal(listBody.lastPrunedAt, null)
    assert.equal(listBody.activeCap, undefined)
    assert.equal(listBody.maxEndpoints, undefined)
    assert.equal(listBody.endpoints.length, 110)

    // Per-route PAYMENT-REQUIRED header remains <= 12 KiB even with 110+ active dynamic routes
    const paywall = createX402Paywall({ publicOrigin: 'https://ftl.holosol.xyz' })
    const challengeRes = await handleDynamicX402Route(
      { method: 'POST', headers: { 'content-type': 'application/json' }, rawBody: '' },
      new URL('https://ftl.holosol.xyz/api/x402/d/marinade/stake-kind-0'),
      { spawner, paywall },
    )
    assert.ok(challengeRes && challengeRes.status === 402)
    assert.ok(Buffer.byteLength(challengeRes.headers['PAYMENT-REQUIRED'], 'utf8') <= PAYMENT_REQUIRED_HEADER_MAX_BYTES)
  })

  it('12. enforces generous 14d/30d survival defaults and soft-dormancy ONLY past idlePruneMs while protecting paid and recently-hit endpoints', async () => {
    assert.equal(DEFAULT_IDLE_PRUNE_MS, 14 * 24 * 60 * 60 * 1000)
    assert.equal(DEFAULT_RECENT_HIT_WINDOW_MS, 30 * 24 * 60 * 60 * 1000)

    let fakeNow = 1_765_000_000_000
    const persistPath = makeTmpPersistPath('usage-prune')
    const spawner = createDynamicX402Spawner({
      persistPath,
      now: () => fakeNow,
      rpcFetch: makeMockRpcFetch(),
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    // Default survival windows are 14d and 30d
    assert.equal(spawner.getUsageStats().idlePruneMs, 1_209_600_000)
    assert.equal(spawner.getUsageStats().recentHitWindowMs, 2_592_000_000)

    // Seed 3 endpoints at T=0: paid-action, recent-hit-action, stale-unused
    spawner.recordComposerDiscovery(
      {
        address: CUSTOM_DEX_PROGRAM,
        recognizedAs: 'jupiter-v6',
        hasPublishedIdl: true,
        instructions: [
          { name: 'paid_action', nameSource: 'idl', discriminator: [1, 1, 1, 1, 1, 1, 1, 1], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
          { name: 'recent_hit_action', nameSource: 'idl', discriminator: [2, 2, 2, 2, 2, 2, 2, 2], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
          { name: 'stale_unused', nameSource: 'idl', discriminator: [3, 3, 3, 3, 3, 3, 3, 3], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 10 },
        ],
      },
      { notifyOrigin: false },
    )
    assert.equal(spawner.listRecords().length, 3)

    // Paid x402 POST on paid-action -> settled=1, revenueUsdcMicro>0, sticky=true
    const paywall = createX402Paywall({
      publicOrigin: 'https://ftl.holosol.xyz',
      fetch: makeMockFacilitatorFetch(),
    })
    const paidRec = spawner.getRecord('jupiter-v6', 'paid-action')!
    const payHeader = makePaymentSignatureHeader(
      paidRec.priceMicroUsdc,
      'https://ftl.holosol.xyz/api/x402/d/jupiter-v6/paid-action',
    )
    const paidCall = await handleDynamicX402Route(
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'payment-signature': payHeader },
        rawBody: JSON.stringify({ wallet: TEST_WALLET }),
      },
      new URL('https://ftl.holosol.xyz/api/x402/d/jupiter-v6/paid-action'),
      { spawner, paywall, rpcFetch: makeMockRpcFetch() },
    )
    assert.ok(paidCall && paidCall.status === 200)
    assert.equal(spawner.getRecord('jupiter-v6', 'paid-action')?.settled, 1)
    assert.equal(spawner.getRecord('jupiter-v6', 'paid-action')?.sticky, true)
    assert.ok((spawner.getRecord('jupiter-v6', 'paid-action')?.revenueUsdcMicro ?? 0) >= 500)

    // External non-paid hit on recent-hit-action
    spawner.recordEndpointHit('jupiter-v6', 'recent-hit-action', { settled: false, atMs: fakeNow })

    // At T=10 days (< 14d idlePruneMs): add a fresh 0-hit endpoint; NOTHING is pruned even after 10 days!
    fakeNow += 10 * 24 * 60 * 60_000
    spawner.recordComposerDiscovery(
      {
        address: MARINADE_PROGRAM,
        recognizedAs: 'marinade',
        hasPublishedIdl: true,
        instructions: [
          { name: 'fresh_unused', nameSource: 'idl', discriminator: [4, 4, 4, 4, 4, 4, 4, 4], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 1 },
        ],
      },
      { notifyOrigin: false },
    )
    assert.equal(spawner.listRecords().length, 4)
    assert.equal(spawner.getUsageStats().prunedUnusedCount, 0)
    assert.equal(spawner.getUsageStats().dormantCount, 0)

    // At T=15 days: stale-unused crossed 14d -> transitions to soft-dormant (NOT hard-deleted!);
    // fresh-unused (5d old) stays active; paid-action & recent-hit-action stay protected!
    fakeNow += 5 * 24 * 60 * 60_000
    const prune1 = spawner.pruneUnusedEndpoints({ persist: true })
    assert.equal(prune1.prunedCount, 1)
    assert.equal(prune1.dormantCount, 1)
    assert.deepEqual(prune1.prunedKeys, ['jupiter-v6/stale-unused'])
    assert.equal(prune1.prunedUnusedCount, 1)
    assert.ok(prune1.lastPrunedAt)
    assert.equal(spawner.getRecord('jupiter-v6', 'stale-unused'), undefined)
    assert.ok(spawner.getDormantRecord('jupiter-v6', 'stale-unused'), 'must be soft-dormant, not hard-deleted')
    assert.ok(spawner.getRecord('marinade', 'fresh-unused'))
    assert.ok(spawner.getRecord('jupiter-v6', 'paid-action'))
    assert.ok(spawner.getRecord('jupiter-v6', 'recent-hit-action'))

    // At T=45 days: fresh-unused crosses 14d -> soft-dormant; paid-action & recent-hit-action NEVER pruned!
    fakeNow += 30 * 24 * 60 * 60_000
    const prune2 = spawner.pruneUnusedEndpoints({ persist: true })
    assert.equal(prune2.prunedCount, 1)
    assert.equal(prune2.dormantCount, 2)
    assert.deepEqual(prune2.prunedKeys, ['marinade/fresh-unused'])
    assert.equal(prune2.prunedUnusedCount, 2)
    assert.ok(spawner.getRecord('jupiter-v6', 'paid-action'), 'paid endpoint must never be pruned')
    assert.ok(spawner.getRecord('jupiter-v6', 'recent-hit-action'), 'hit endpoint must never be pruned')

    // Verify dormantEndpoints, prunedUnusedCount & lastPrunedAt survive atomic reload
    const reloaded = createDynamicX402Spawner({
      persistPath,
      now: () => fakeNow,
      disableDiscoveryPing: true,
      autoLoad: true,
    })
    assert.equal(reloaded.getUsageStats().prunedUnusedCount, 2)
    assert.equal(reloaded.getUsageStats().dormantCount, 2)
    assert.equal(reloaded.getUsageStats().lastPrunedAt, prune2.lastPrunedAt)
    assert.ok(reloaded.getRecord('jupiter-v6', 'paid-action'))
    assert.ok(reloaded.getDormantRecord('jupiter-v6', 'stale-unused'))
  })

  it('13. promotes legacy persisted candidateQueue entries immediately on boot and strips dead fomox402 entries', () => {
    const persistPath = makeTmpPersistPath('boot-promote')
    const baseSpawner = createDynamicX402Spawner({
      persistPath,
      disableDiscoveryPing: true,
      autoLoad: false,
    })
    baseSpawner.recordComposerDiscovery(
      {
        address: MARINADE_PROGRAM,
        recognizedAs: 'marinade',
        hasPublishedIdl: true,
        instructions: [
          { name: 'active_one', nameSource: 'idl', discriminator: [31, 1, 1, 1, 1, 1, 1, 1], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 2 },
          { name: 'queued_one', nameSource: 'idl', discriminator: [32, 2, 2, 2, 2, 2, 2, 2], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 2 },
        ],
      },
      { notifyOrigin: false },
    )

    // Craft a legacy v3 file with `candidateQueue`, `evictedCount`, and a dead `fomox402` record
    const saved = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
    const activeOne = saved.endpoints.find((e: any) => e.actionSlug === 'active-one')
    const queuedOne = saved.endpoints.find((e: any) => e.actionSlug === 'queued-one')
    const deadLegacy = {
      ...activeOne,
      key: 'stars-war-fomo3-d-fomox402/ix-0-6f940c76',
      id: 'd-stars-war-fomo3-d-fomox402-ix-0',
      path: '/api/x402/d/stars-war-fomo3-d-fomox402/ix-0-6f940c76',
      programSlug: 'stars-war-fomo3-d-fomox402',
      actionSlug: 'ix-0-6f940c76',
      summary: 'Build Stars War Fomo3 D Fomox402 ix 0 Solana tx',
    }
    fs.writeFileSync(
      persistPath,
      JSON.stringify({
        version: 3,
        evictedCount: 7,
        lastEvictedAt: '2026-12-13T10:00:00.000Z',
        endpoints: [activeOne, deadLegacy],
        candidateQueue: [queuedOne],
      }),
      'utf8',
    )

    // Boot fresh spawner: queuedOne MUST promote immediately to active, deadLegacy MUST be purged!
    const migrated = createDynamicX402Spawner({
      persistPath,
      disableDiscoveryPing: true,
      autoLoad: true,
    })
    assert.ok(migrated.getRecord('marinade', 'active-one'))
    assert.ok(migrated.getRecord('marinade', 'queued-one'), 'legacy candidateQueue must promote immediately on boot')
    assert.equal(migrated.getRecord('stars-war-fomo3-d-fomox402', 'ix-0-6f940c76'), undefined)
    assert.equal(migrated.listRecords().length, 2)
    assert.equal(migrated.getUsageStats().prunedUnusedCount, 7)
    assert.equal(migrated.getUsageStats().lastPrunedAt, '2026-12-13T10:00:00.000Z')
    // Disk file was rewritten cleanly without fomox402 or candidateQueue
    const rewritten = fs.readFileSync(persistPath, 'utf8')
    assert.ok(!rewritten.includes('fomox402'))
    assert.ok(!rewritten.includes('candidateQueue'))
  })

  it('14. protects endpoints made sticky by 402/GET/MCP probes OR active 37-DEX firehose programs from auto-dormancy', async () => {
    let fakeNow = 1_765_000_000_000
    const activeFirehoseSet = new Set<string>([ORCA_PROGRAM])
    const spawner = createDynamicX402Spawner({
      persistPath: makeTmpPersistPath('sticky-firehose'),
      now: () => fakeNow,
      isProgramActiveOnFirehose: (pid) => activeFirehoseSet.has(pid),
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    spawner.recordComposerDiscovery(
      {
        address: MARINADE_PROGRAM,
        recognizedAs: 'marinade',
        hasPublishedIdl: true,
        instructions: [
          { name: 'probed_402', nameSource: 'idl', discriminator: [41, 1, 1, 1, 1, 1, 1, 1], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
          { name: 'probed_mcp', nameSource: 'idl', discriminator: [42, 2, 2, 2, 2, 2, 2, 2], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
          { name: 'never_touched', nameSource: 'idl', discriminator: [43, 3, 3, 3, 3, 3, 3, 3], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
        ],
      },
      { notifyOrigin: false },
    )
    spawner.recordComposerDiscovery(sampleOrcaLearned(), { notifyOrigin: false })

    const paywall = createX402Paywall({ publicOrigin: 'https://ftl.holosol.xyz' })

    // 1) Empty POST 402 probe on marinade/probed-402 flips sticky=true
    const probe402 = await handleDynamicX402Route(
      { method: 'POST', headers: { 'user-agent': 'x402scan/1.0' }, rawBody: '' },
      new URL('https://ftl.holosol.xyz/api/x402/d/marinade/probed-402'),
      { spawner, paywall },
    )
    assert.ok(probe402 && probe402.status === 402)
    assert.equal(spawner.getRecord('marinade', 'probed-402')?.sticky, true)
    assert.equal(spawner.getRecord('marinade', 'probed-402')?.probeHits, 1)

    // 2) MCP tool probe on ftl_d_marinade_probed_mcp flips sticky=true
    const mcpProbe = await dispatchDynamicMcpTool('ftl_d_marinade_probed_mcp', {}, {}, { spawner, paywall })
    assert.ok(mcpProbe && mcpProbe.status === 402)
    assert.equal(spawner.getRecord('marinade', 'probed-mcp')?.sticky, true)

    // Advance 40 days (past both 14d idlePruneMs AND 30d recentHitWindowMs!)
    fakeNow += 40 * 24 * 60 * 60_000
    const prune = spawner.pruneUnusedEndpoints({ persist: true })

    // ONLY marinade/never-touched (0 probes, 0 calls, not on firehose) goes soft-dormant!
    assert.deepEqual(prune.prunedKeys, ['marinade/never-touched'])
    assert.ok(spawner.getRecord('marinade', 'probed-402'), '402-probed endpoint stays sticky')
    assert.ok(spawner.getRecord('marinade', 'probed-mcp'), 'MCP-probed endpoint stays sticky')
    assert.ok(spawner.getRecord('orca', 'swap'), 'active firehose DEX program stays protected')
    assert.ok(spawner.getDormantRecord('marinade', 'never-touched'))
  })

  it('15. transparently rehydrates soft-dormant endpoints on POST/MCP (zero 404s) and resurrects dormant endpoints cleanly', async () => {
    let fakeNow = 1_765_000_000_000
    const persistPath = makeTmpPersistPath('rehydrate')

    // Lightweight in-memory SQLite stub proving SQLite table persistence + rehydration works under both Bun and Node
    const rows = new Map<string, any>()
    const fakeSqlite = {
      exec: (_sql: string) => {},
      prepare: (sql: string) => ({
        run: (...params: any[]) => {
          if (sql.includes('INSERT INTO spawned_x402_endpoints')) {
            rows.set(String(params[0]), {
              key: params[0],
              mcp_tool_name: params[4],
              status: params[5],
              record_json: params[14],
            })
          }
        },
        get: (...params: any[]) => {
          if (sql.includes('WHERE key = ?')) return rows.get(String(params[0]))
          if (sql.includes('WHERE mcp_tool_name = ?')) {
            return [...rows.values()].find((r) => r.mcp_tool_name === String(params[0]))
          }
          return undefined
        },
        all: () => [...rows.values()],
      }),
    }

    const spawner = createDynamicX402Spawner({
      persistPath,
      sqliteDb: fakeSqlite,
      now: () => fakeNow,
      disableDiscoveryPing: true,
      autoLoad: false,
    })

    spawner.recordComposerDiscovery(
      {
        address: MARINADE_PROGRAM,
        recognizedAs: 'marinade',
        hasPublishedIdl: true,
        instructions: [
          { name: 'sleepy_post', nameSource: 'idl', discriminator: [51, 1, 1, 1, 1, 1, 1, 1], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
          { name: 'sleepy_mcp', nameSource: 'idl', discriminator: [52, 2, 2, 2, 2, 2, 2, 2], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
          { name: 'sleepy_bulk', nameSource: 'idl', discriminator: [53, 3, 3, 3, 3, 3, 3, 3], accounts: [{ name: 'wallet', signer: true, writable: true }], observedIn: 0 },
        ],
      },
      { notifyOrigin: false },
    )

    // Advance 15d -> all 3 transition to soft-dormant in memory + SQLite
    fakeNow += 15 * 24 * 60 * 60_000
    const prune = spawner.pruneUnusedEndpoints({ persist: true })
    assert.equal(prune.prunedCount, 3)
    assert.equal(spawner.listRecords().length, 0)
    assert.equal(spawner.listDormantRecords().length, 3)
    assert.equal(rows.get('marinade/sleepy-post')?.status, 'dormant')

    const paywall = createX402Paywall({ publicOrigin: 'https://ftl.holosol.xyz' })

    // 1) POST to dormant endpoint auto-rehydrates transparently (HTTP 402, ZERO 404!)
    const postDormant = await handleDynamicX402Route(
      { method: 'POST', headers: { 'content-type': 'application/json' }, rawBody: '' },
      new URL('https://ftl.holosol.xyz/api/x402/d/marinade/sleepy-post'),
      { spawner, paywall },
    )
    assert.ok(postDormant && postDormant.status === 402, 'dormant endpoint must rehydrate instead of 404')
    assert.ok(spawner.getRecord('marinade', 'sleepy-post'))
    assert.equal(spawner.getRecord('marinade', 'sleepy-post')?.status, 'active')
    assert.equal(spawner.getRecord('marinade', 'sleepy-post')?.sticky, true)
    assert.equal(rows.get('marinade/sleepy-post')?.status, 'active')

    // 2) MCP tool call to dormant endpoint auto-rehydrates transparently (HTTP 402, ZERO null/404!)
    const mcpDormant = await dispatchDynamicMcpTool('ftl_d_marinade_sleepy_mcp', {}, {}, { spawner, paywall })
    assert.ok(mcpDormant && mcpDormant.status === 402)
    assert.ok(spawner.getRecord('marinade', 'sleepy-mcp'))
    assert.equal(spawner.getUsageStats().rehydratedCount, 2)

    // 3) Bulk resurrect remaining dormant endpoints -> grants fresh 14d window
    const res = spawner.resurrectDormantEndpoints({ persist: true })
    assert.equal(res.resurrectedCount, 1)
    assert.deepEqual(res.resurrectedKeys, ['marinade/sleepy-bulk'])
    assert.equal(spawner.listRecords().length, 3)
    assert.equal(spawner.listDormantRecords().length, 0)
    assert.equal(spawner.getUsageStats().resurrectedCount, 1)
  })
})
