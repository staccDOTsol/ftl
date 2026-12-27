// HTTP + websocket API. Reads are open; writes carry an ed25519 signature.

import http from 'node:http'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { db } from './db.ts'
import { bus, counters, getToken, laneStatus, rowToEvent, rowToPool, rowToToken, rowToWallet, setTokenMeta } from './hub.ts'
import { enrich } from './meta.ts'
import { prices } from './prices.ts'
import { getResearch, listResearch, startResearch } from './research.ts'
import { blockTimeUsage } from './solana/blocktime.ts'
import { programBackfillStatus, type ProgramBackfillStatus } from './solana/program-backfill.ts'
import { quotePonsV2 } from './robinhood/pons-quote.ts'
import { quoteV4 } from './robinhood/v4-quote.ts'
import { HttpError, callers, createPost, deleteAccount, follow, follows, getPost, like, listPosts, profile, registerPush, setProfile, verify } from './social.ts'
import { handleHeliusWaas } from './helius-waas.ts'
import { poolWallets } from './pool-crowd.ts'
import { config } from './config.ts'
import { createSolanaRouterHandler } from './solana/router.ts'
import { createSolanaHoldingsHandler } from './solana/holdings.ts'
import { createPoolStatsHandler } from './solana/pool-stats.ts'
import { createSolanaWrapHandler } from './solana/wrap.ts'
import { createSolanaZapHandler } from './solana/zap.ts'
import { createTokenMetaHandler, type TokenMetaRecord } from './solana/token-meta.ts'
import { createComposerServiceHandler } from './solana/composer-service.ts'
import { solanaDasFetch, solanaRpcFetch } from './solana/holosol-rpc.ts'
import { validPublicKey } from './solana/router.ts'
import type { Chain, ClientMsg, FlowEvent, Kind, ServerMsg, Status } from '../../shared/types.ts'
import { getProgram, getProgramIdl, listPrograms, programBus } from './solana/program-service.ts'
import { programIds as solanaProgramIds, venueOf as solanaVenueOf } from './solana/programs.ts'
import { validProgram } from './solana/program-observation.ts'
import type { ProgramUpdate } from '../../shared/programs.ts'
import { FTL_X402_ENDPOINTS } from './x402/registry.ts'
import { buildFtlGamesCatalog } from './x402/games.ts'
import {
  getDynamicWares,
  getFeedbackLoopSnapshot,
  getLivePulseSlot,
  getWaresHeaders,
  setLocalFeedbackStateSupplier,
  setLocalRelevantGameSupplier,
  startWaresRefresher,
} from './x402/wares.ts'
import { createX402Router } from './x402/paywall.ts'
import { buildLlmsFullProtocolSurface, buildLlmsTxtX402Section, createX402CatalogHandler } from './x402/catalog.ts'
import { createDynamicX402Spawner, dispatchDynamicMcpTool, handleDynamicX402NodeHttp, type DynamicSpawnerDeps } from './x402/dynamic-spawner.ts'
import { INTERCOMPOSE_MCP_TOOLS, executeIntercomposeMcpTool } from './solana/intercompose-recipes.ts'

const handleSolanaRouter = createSolanaRouterHandler({ routerUrl: config.solanaRouterUrl,
  rpcUrl: config.solanaRpc, quoteRpcUrl: config.solanaQuoteRpc, selfRouter: config.solanaSelfRouter, composerProgramId: config.lpZapProgramId, fetch: solanaRpcFetch, quoteFetch: solanaRpcFetch })
// Wallet holdings read the same server-side RPC and FTL's own token and pool
// rows; the hot() ranking below feeds the buy suggestions.
// Venue-published pool yield (TVL, volume, fee APR) over the same bounded transport.
const handlePoolStats = createPoolStatsHandler()
const handleSolanaHoldings = createSolanaHoldingsHandler({ rpcUrl: config.solanaQuoteRpc, fetch: solanaRpcFetch, positions: handleSolanaRouter.positions, catalog: {
  token: mint => getToken('solana', mint),
  pools: (mint, limit) => (db.prepare('SELECT * FROM pools WHERE chain = ? AND token = ? ORDER BY funded DESC, created_ts DESC LIMIT ?').all('solana', mint, limit) as any[]).map(rowToPool),
  hot: limit => hot(new URLSearchParams({ chain: 'solana', limit: String(limit) })),
} })
const handleSolanaWrap = createSolanaWrapHandler({ rpcUrl: config.solanaQuoteRpc, fetch: solanaRpcFetch })
// Simple liquidity: plan (pool choice + split + quotes) and per-step build of
// SOL → LP and LP → SOL over the router handler's own quote and build paths.
const handleSolanaZap = createSolanaZapHandler({ rpcUrl: config.solanaQuoteRpc, fetch: solanaRpcFetch, router: handleSolanaRouter, composerProgramId: config.lpZapProgramId, catalog: {
  token: mint => getToken('solana', mint),
  pools: (mint, limit) => (db.prepare('SELECT * FROM pools WHERE chain = ? AND token = ? ORDER BY funded DESC, created_ts DESC LIMIT ?').all('solana', mint, limit) as any[]).map(rowToPool),
} })
// Symbol / name / image / decimals for any mint, FTL row → DAS → mint account;
// DAS answers are written back through setTokenMeta like the enrichment queue.
const handleTokenMeta = createTokenMetaHandler({ dasUrl: config.solanaDasRpc, rpcUrl: config.solanaRpc, fetch: solanaDasFetch, catalog: {
  token: mint => getToken('solana', mint),
  tokenProgram: mint => { try { return (db.prepare('SELECT program_id FROM research_holder_state WHERE mint = ?').get(mint) as any)?.program_id ?? null } catch { return null } },
  learn: (mint, meta, complete) => setTokenMeta('solana', mint, meta, complete),
} })
let activeFirehoseProgramsCache: { at: number; set: Set<string> } = { at: 0, set: new Set() }
function isProgramActiveOnFirehose(programId: string): boolean {
  const nowMs = Date.now()
  if (nowMs - activeFirehoseProgramsCache.at > 60_000) {
    const next = new Set<string>(HEADLINER_SEED_PROGRAMS)
    try {
      const cutoff = nowMs - 14 * 24 * 60 * 60 * 1000
      const rows = db.prepare("SELECT DISTINCT venue FROM events WHERE chain = 'solana' AND ts >= ?").all(cutoff) as { venue: string }[]
      const byVenue = new Map<string, string[]>()
      for (const [pid, venue] of solanaVenueOf.entries()) {
        const list = byVenue.get(venue) ?? []
        list.push(pid)
        byVenue.set(venue, list)
      }
      for (const r of rows) {
        for (const pid of byVenue.get(r.venue) ?? []) next.add(pid)
      }
    } catch {}
    activeFirehoseProgramsCache = { at: nowMs, set: next }
  }
  return activeFirehoseProgramsCache.set.has(programId)
}
const HEADLINER_SEED_PROGRAMS = [
  'Hbu4EByGc17GxHYyiazxDMvtL6VvKxV4aRsZW95uzfu7', // Stars War (Last-Bidder-Wins)
  'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY', // toroSOL Sanctum StakePool
  'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', // toroSOL Orca CLMM (3m5V1Ufe...)
]
const x402Spawner = createDynamicX402Spawner({
  persistPath: process.env.FTL_SPAWNED_X402_PATH || path.join(config.dataDir, 'spawned-x402.json'),
  fallbackPersistPath: path.join(config.dataDir, 'spawned-x402.fallback.json'),
  sqliteDb: db,
  isProgramActiveOnFirehose,
  composerProgramId: config.lpZapProgramId,
  rpcUrl: config.solanaQuoteRpc,
  rpcFetch: solanaRpcFetch,
})
const handleComposerService = createComposerServiceHandler({
  rpcUrl: config.solanaQuoteRpc,
  fetch: solanaRpcFetch,
  composerProgramId: config.lpZapProgramId,
  router: handleSolanaRouter,
  hotTokens: limit => hot(new URLSearchParams({ chain: 'solana', limit: String(limit) })),
  // Free /api/composer/* copies of paid routes: small per-IP budget for the app,
  // unlimited with the operator token, 402 pointing at the paid route after that.
  gate: {
    token: process.env.FTL_SPAWN_ADMIN_TOKEN || process.env.HOLOSOL_FLEET_TOKEN || '',
    freePerMinute: Number.isFinite(Number(process.env.FTL_COMPOSER_FREE_PER_MIN))
      ? Number(process.env.FTL_COMPOSER_FREE_PER_MIN)
      : 12,
  },
})
// Only paid learns (x402 routes) feed the spawner catalog. Free learns no longer
// graduate new paid endpoints.
const paidLearnProgram: typeof handleComposerService.learnProgram = async (...args) => {
  const learned = await handleComposerService.learnProgram(...args)
  try { x402Spawner.recordDiscovery(learned) } catch {}
  return learned
}
const x402Services: Record<string, unknown> = {
  db,
  // Lets paid read endpoints refuse (503, unsettled) instead of charging for an empty window while the firehose is down.
  solanaLanesConnected: () => laneStatus().filter(l => l.chain === 'solana' && l.enabled && l.connected).length,
  rpcUrl: config.solanaQuoteRpc,
  quoteRpcUrl: config.solanaQuoteRpc,
  dasUrl: config.solanaDasRpc,
  fetch: solanaRpcFetch,
  rpcFetch: solanaRpcFetch,
  dasFetch: solanaDasFetch,
  composerProgramId: config.lpZapProgramId,
  router: handleSolanaRouter,
  composer: handleComposerService,
  learnProgram: paidLearnProgram,
  fetchIdl: handleComposerService.fetchIdl,
  positions: handleSolanaRouter.positions,
  prices,
  catalog: {
    token: (mint: string) => getToken('solana', mint),
    pools: (mint: string, limit: number) => (db.prepare('SELECT * FROM pools WHERE chain = ? AND token = ? ORDER BY funded DESC, created_ts DESC LIMIT ?').all('solana', mint, limit) as any[]).map(rowToPool),
    hot: (limit: number) => hot(new URLSearchParams({ chain: 'solana', limit: String(limit) })),
  },
  hotTokens: (limit: number) => hot(new URLSearchParams({ chain: 'solana', limit: String(limit) })),
}
const x402Router = createX402Router(FTL_X402_ENDPOINTS, {
  fleetToken: config.holosolFleetToken,
  services: x402Services,
})
const x402DynamicDeps: Omit<DynamicSpawnerDeps, 'res'> = {
  spawner: x402Spawner,
  paywall: x402Router.paywall,
  composer: handleComposerService,
  rpcUrl: config.solanaQuoteRpc,
  rpcFetch: solanaRpcFetch,
  composerProgramId: config.lpZapProgramId,
  getFirehosePrograms: (limit: number) => {
    const out: string[] = [...HEADLINER_SEED_PROGRAMS]
    try {
      const rows = db.prepare("SELECT DISTINCT venue FROM events WHERE chain = 'solana' ORDER BY ts DESC LIMIT ?").all(limit) as { venue: string }[]
      const byVenue = new Map<string, string>()
      for (const [pid, venue] of solanaVenueOf.entries()) if (!byVenue.has(venue)) byVenue.set(venue, pid)
      for (const r of rows) {
        const pid = byVenue.get(r.venue)
        if (pid && !out.includes(pid)) out.push(pid)
      }
    } catch {}
    return out.slice(0, Math.max(limit, HEADLINER_SEED_PROGRAMS.length))
  },
}
const handleX402Catalog = createX402CatalogHandler({
  endpoints: FTL_X402_ENDPOINTS,
  getDynamicEntries: () => x402Spawner.getCatalogEntries(),
  lpZapProgramId: config.lpZapProgramId,
  venuesCount: solanaProgramIds.length,
  extraFreeMcpTools: INTERCOMPOSE_MCP_TOOLS.filter(t => t.name === 'ftl_intercompose_recipes').map(t => ({
    name: t.name,
    title: t.title,
    description: t.description,
    endpoint: '/api/composer/intercompose',
    inputSchema: t.inputSchema,
    execute: async (args) => {
      const res = await executeIntercomposeMcpTool(t.name, args, {
        rpcUrl: config.solanaQuoteRpc,
        fetch: solanaRpcFetch,
      })
      return res.body
    },
  })),
  executeTool: async ({ endpoint, toolName, args, req }) => {
    const staticSpec = FTL_X402_ENDPOINTS.find(ep => ep.id === endpoint.id || ep.path === endpoint.path)
    const result = staticSpec
      ? await x402Router.paywall.handleRequest(staticSpec, {
          method: 'POST',
          url: staticSpec.path,
          headers: req.headers,
          rawBody: JSON.stringify(args ?? {}),
          remoteAddress: req.socket?.remoteAddress,
          isMcpToolCall: true,
        })
      : await dispatchDynamicMcpTool(toolName, args ?? {}, req.headers, x402DynamicDeps)
    if (!result) return null
    let paymentResponse: Record<string, unknown> | undefined
    const pr = result.headers['PAYMENT-RESPONSE'] ?? result.headers['payment-response']
    if (typeof pr === 'string' && pr) {
      try { paymentResponse = JSON.parse(Buffer.from(pr, 'base64').toString('utf8')) } catch {}
    }
    const trialActive = (result.headers['X-FTL-Trial'] ?? result.headers['x-ftl-trial']) === 'active'
    const trialRemRaw = result.headers['X-FTL-Trial-Remaining'] ?? result.headers['x-ftl-trial-remaining']
    const trialClaim = result.headers['X-FTL-Zero-SDK-Claim'] ?? result.headers['x-ftl-zero-sdk-claim'] ?? 'https://holosol.xyz/x402/claim'
    const trial = trialActive
      ? { active: true, remaining: Number(trialRemRaw ?? 0), limit: 3, claimUrl: trialClaim }
      : undefined
    return {
      status: result.status,
      body: result.body,
      ...(paymentResponse ? { paymentResponse } : {}),
      ...(trial ? { trial } : {}),
    }
  },
})
const started = Date.now()
const TRUSTED_PUBLIC_HOSTS = new Set([
  'ftl.holosol.xyz',
  'ftl.lping.fun',
  'liquidityxyz.fun',
  'www.liquidityxyz.fun',
])
function resolvePublicOrigin(req: http.IncomingMessage): string {
  const xfh = req.headers['x-forwarded-host']
  const host = req.headers.host
  const raw = (Array.isArray(xfh) ? xfh[0] : xfh) ?? (Array.isArray(host) ? host[0] : host) ?? ''
  const cleaned = raw.split(',')[0].trim().toLowerCase().replace(/:\d+$/, '')
  if (cleaned && TRUSTED_PUBLIC_HOSTS.has(cleaned)) return `https://${cleaned}`
  return 'https://ftl.holosol.xyz'
}

let liveRpcSlot = 0
async function refreshLiveRpcSlot(): Promise<void> {
  if (!config.solanaQuoteRpc || process.env.FTL_DISABLE_X402SCAN_PING === '1') return
  try {
    const r = await solanaRpcFetch(config.solanaQuoteRpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'ftl-revive/1 (stacc-fleet)' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: [{ commitment: 'confirmed' }] }),
      signal: AbortSignal.timeout(4_000),
    })
    if (!r.ok) return
    const j = await r.json() as { result?: unknown }
    if (typeof j.result === 'number' && Number.isFinite(j.result) && j.result > liveRpcSlot) {
      liveRpcSlot = Math.floor(j.result)
    }
  } catch {}
}
if (process.env.FTL_DISABLE_X402SCAN_PING !== '1') {
  void refreshLiveRpcSlot()
  const slotTimer = setInterval(() => { void refreshLiveRpcSlot() }, 15_000)
  slotTimer.unref()
}

function getBestLiveSlot(): number {
  const sol = laneStatus().find(l => l.lane === 'geyser-primary' && l.chain === 'solana')
  const laneSlot = typeof sol?.lastSlot === 'number' && sol.lastSlot > 0 ? sol.lastSlot : 0
  return Math.max(liveRpcSlot, getLivePulseSlot(), laneSlot)
}

const gamesJsonCache = new Map<string, { at: number; json: string }>()
const ogSvgCache = new Map<string, { at: number; svg: string }>()
const statusJsonCache = new Map<string, { at: number; json: string }>()
let statsJsonCache: { at: number; json: string } | null = null

function getCachedGamesJson(origin = 'https://ftl.holosol.xyz'): string {
  const now = Date.now()
  const hit = gamesJsonCache.get(origin)
  if (hit && now - hit.at < 15_000) return hit.json
  const payload = {
    ...getCachedGamesCatalog(origin),
    feedbackLoop: getFeedbackLoopSnapshot({ priceUsd: 0.0005, origin }),
  }
  const json = JSON.stringify(payload)
  gamesJsonCache.set(origin, { at: now, json })
  return json
}

function getCachedStatusJson(origin = 'https://ftl.holosol.xyz'): string {
  const now = Date.now()
  const hit = statusJsonCache.get(origin)
  if (hit && now - hit.at < 5_000) return hit.json
  const s = status()
  const dynamicCount = x402Spawner.listRecords().length
  const wares = getDynamicWares('ftl')
  const json = JSON.stringify({
    ...s,
    dropped: counters.dropped(),
    liveRates: buildLiveRates(s),
    venuesCount: solanaProgramIds.length,
    x402DynamicCount: dynamicCount,
    x402TotalCount: FTL_X402_ENDPOINTS.length + dynamicCount,
    rpcCostUsd: 0,
    feedbackLoop: getFeedbackLoopSnapshot({ priceUsd: 0.0005, origin }),
    parlay: wares.parlay,
  })
  statusJsonCache.set(origin, { at: now, json })
  return json
}

function getCachedOgSvg(origin = 'https://ftl.holosol.xyz'): string {
  const now = Date.now()
  const hit = ogSvgCache.get(origin)
  if (hit && now - hit.at < 15_000) return hit.svg
  const svg = renderOgSvg(origin)
  ogSvgCache.set(origin, { at: now, svg })
  return svg
}

function getCachedStatsJson(): string {
  const now = Date.now()
  if (statsJsonCache && now - statsJsonCache.at < 5_000) return statsJsonCache.json
  const json = JSON.stringify({
    ...x402Router.paywall.getStats(),
    staticEndpoints: FTL_X402_ENDPOINTS.length,
    discoveredEndpoints: x402Spawner.listRecords().length,
  })
  statsJsonCache = { at: now, json }
  return json
}

const gamesCatalogCache = new Map<string, { at: number; value: ReturnType<typeof buildFtlGamesCatalog> }>()
function getCachedGamesCatalog(origin = 'https://ftl.holosol.xyz') {
  const now = Date.now()
  const hit = gamesCatalogCache.get(origin)
  if (hit && now - hit.at < 15_000) return hit.value
  const value = buildFtlGamesCatalog({
    db,
    origin,
    lastSlot: () => getBestLiveSlot() || null,
    composerProgramId: config.lpZapProgramId,
  })
  gamesCatalogCache.set(origin, { at: now, value })
  return value
}
setLocalRelevantGameSupplier(() => {
  try {
    const cat = getCachedGamesCatalog()
    const g = cat.games.find(x => x.id === 'ftl:fee-sniper') ?? cat.games[0]
    if (!g) return null
    return {
      gameId: g.id,
      product: 'ftl',
      x402Endpoint: g.endpoint,
      verifyCurl: g.verifyCurl,
      expectedValueBps: g.expectedValueBps,
      measuredAt: cat.generatedAt,
      activeGameState: g.activeGameState,
      equilibrium: g.equilibrium,
    }
  } catch { return null }
})
setLocalFeedbackStateSupplier(() => {
  const uptimeHr = Math.max(1 / 3600, (Date.now() - started) / 3_600_000)
  const totals = x402Router.paywall.getStats().totals
  let slot: number | null = getBestLiveSlot() || null
  if (!slot) {
    try {
      const cat = getCachedGamesCatalog()
      if (typeof cat.slotOrBlock === 'number' && cat.slotOrBlock > 0) slot = cat.slotOrBlock
    } catch {}
  }
  return {
    slot,
    live402PerHr: Math.round((totals.challengesIssued ?? 0) / uptimeHr),
    activeEndpoints: FTL_X402_ENDPOINTS.length + x402Spawner.listRecords().length,
    programId: config.lpZapProgramId,
    origin: 'https://ftl.holosol.xyz',
  }
})

function escSvg(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function renderOgSvg(origin = 'https://ftl.holosol.xyz'): string {
  const s = status()
  const rates = buildLiveRates(s)
  const loop = getFeedbackLoopSnapshot({ priceUsd: 0.0005, origin })
  const dynamicCount = x402Spawner.listRecords().length
  let topLabel = 'LIVE SOLANA LP'
  let topScore = ''
  try {
    const top = hot(new URLSearchParams({ chain: 'solana', hours: '1', limit: '3' }))
      .find(t => t.fundedPools > 0 && !t.flags.includes('honeypot_fee'))
    if (top) {
      topLabel = (top.symbol || `${top.address.slice(0, 6)}...${top.address.slice(-4)}`).slice(0, 18)
      topScore = `SCORE ${Math.round(top.score).toLocaleString()} · ${top.fundedPools} POOLS · ${top.lpWallets} LPs`
    }
  } catch {}
  const perHr = Math.max(rates.msgsPerHr, rates.eventsPerHr)
  const hrText = perHr >= 1_000_000
    ? `${(perHr / 1_000_000).toFixed(1)}M/HR`
    : perHr >= 1_000
      ? `${Math.round(perHr / 1_000)}k/HR`
      : perHr > 0
        ? `${perHr}/HR`
        : `${s.eventsStored.toLocaleString()} EVTS`
  const slotText = loop.onchain.slot ? `SLOT #${loop.onchain.slot.toLocaleString()}` : 'MAINNET LIVE'
  const navText = loop.onchain.toroSolNavSol ? `toroSOL ${loop.onchain.toroSolNavSol.toFixed(4)} SOL` : 'HOLOSOL 3-WAY SYNC'
  const hostLabel = origin.replace(/^https?:\/\//, '')
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090c12"/>
      <stop offset="60%" stop-color="#0d1520"/>
      <stop offset="100%" stop-color="#091a16"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#54f3b8"/>
      <stop offset="100%" stop-color="#a78bfa"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect x="0" y="0" width="1200" height="6" fill="url(#accent)"/>
  <rect x="44" y="44" width="1112" height="542" rx="20" fill="#0e131b" stroke="#223247" stroke-width="2"/>
  <text x="84" y="106" fill="#54f3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700" letter-spacing="2">FTL · HOLOSOL · LIVE SOLANA LP FIREHOSE</text>
  <text x="1116" y="106" text-anchor="end" fill="#94a3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="20">${escSvg(slotText)}</text>
  <text x="84" y="218" fill="#f8fafc" font-family="system-ui,-apple-system,sans-serif" font-size="78" font-weight="800" letter-spacing="-2">${escSvg(topLabel)}</text>
  <text x="84" y="264" fill="#54f3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="24" font-weight="600">${escSvg(topScore || '37 SOLANA DEXs · 1-TX ATOMIC LP-ZAP · 1 BP')}</text>
  <rect x="84" y="308" width="242" height="118" rx="14" fill="#131c27" stroke="#1e3a34" stroke-width="2"/>
  <text x="108" y="346" fill="#94a3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">DEX COVERAGE</text>
  <text x="108" y="400" fill="#54f3b8" font-family="system-ui,-apple-system,sans-serif" font-size="44" font-weight="800">${solanaProgramIds.length} DEXs</text>
  <rect x="346" y="308" width="256" height="118" rx="14" fill="#131c27" stroke="#263248" stroke-width="2"/>
  <text x="370" y="346" fill="#94a3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">FIREHOSE VELOCITY</text>
  <text x="370" y="400" fill="#f8fafc" font-family="system-ui,-apple-system,sans-serif" font-size="42" font-weight="800">${escSvg(hrText)}</text>
  <rect x="622" y="308" width="268" height="118" rx="14" fill="#131c27" stroke="#31244d" stroke-width="2"/>
  <text x="646" y="346" fill="#94a3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">x402 v2 APIS</text>
  <text x="646" y="400" fill="#c4b5fd" font-family="system-ui,-apple-system,sans-serif" font-size="44" font-weight="800">${dynamicCount}+ LIVE</text>
  <rect x="910" y="308" width="206" height="118" rx="14" fill="#131c27" stroke="#42361c" stroke-width="2"/>
  <text x="934" y="346" fill="#94a3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16">COMPOSER FEE</text>
  <text x="934" y="400" fill="#fbbf24" font-family="system-ui,-apple-system,sans-serif" font-size="44" font-weight="800">1 BP</text>
  <text x="84" y="492" fill="#e2e8f0" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="21">lp-zap v4 (ETZVHjJs) · Base + Solana USDC x402 v2 · ${escSvg(navText)}</text>
  <text x="84" y="544" fill="#54f3b8" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="20">${escSvg(hostLabel)}/zap   ·   holosol.xyz/pulse   ·   HX402 CbVwNM5W</text>
</svg>`
}
let programStatusCache: { at: number; value: ProgramBackfillStatus } | null = null

const eventSelect = `SELECT e.*, t.symbol AS t_symbol, t.name AS t_name, t.image AS t_image, t.decimals AS t_decimals
  FROM events e LEFT JOIN tokens t ON t.chain = e.chain AND t.address = e.token`

const CHAINS = new Set(['solana', 'robinhood'])
const KINDS = new Set(['launch', 'pool_init', 'liq_add', 'liq_remove', 'graduate'])
const chainOf = (v: string | null) => (v && CHAINS.has(v) ? (v as Chain) : null)
const normAddr = (chain: Chain, a: string) => (chain === 'robinhood' ? a.toLowerCase() : a)

function buildLiveRates(s: Status) {
  const uptimeSec = Math.max(1, Math.round((Date.now() - started) / 1000))
  const solLanes = s.lanes.filter(l => l.enabled && l.chain === 'solana')
  const msgsTotal = solLanes.reduce((n, l) => n + (l.msgs ?? 0), 0)
  const eventsTotal = solLanes.reduce((n, l) => n + (l.events ?? 0), 0)
  const windowBytes = solLanes.reduce((n, l) => n + (l.estimatedWindowPayloadBytes ?? 0), 0)
  const sessionBytes = solLanes.reduce((n, l) => n + (l.estimatedPayloadBytes ?? 0), 0)
  const filterPrograms = Math.max(0, ...solLanes.map(l => l.filterPrograms ?? 0))
  const bytesPerHr = uptimeSec >= 3600
    ? (windowBytes > 0 ? windowBytes : (sessionBytes * 3600) / uptimeSec)
    : (sessionBytes > 0 ? (sessionBytes * 3600) / uptimeSec : windowBytes)
  return {
    uptimeSec,
    msgsPerHr: Math.round((msgsTotal * 3600) / uptimeSec),
    eventsPerHr: Math.round((eventsTotal * 3600) / uptimeSec),
    mibPerHr: Number((bytesPerHr / (1024 * 1024)).toFixed(2)),
    filterPrograms,
  }
}

function renderLlmsTxt(s: Status, liveRates: ReturnType<typeof buildLiveRates>, origin = 'https://ftl.holosol.xyz', variant: 'index' | 'full' = 'index'): string {
  const lpZap = config.lpZapProgramId
  const x402Options = {
    origin,
    endpoints: FTL_X402_ENDPOINTS,
    getDynamicEntries: () => x402Spawner.getCatalogEntries(),
    lpZapProgramId: config.lpZapProgramId,
    venuesCount: solanaProgramIds.length,
  }
  return [
    '# FTL (Powered by Holosol)',
    '',
    '> Real-time 37-DEX Solana LP firehose, atomic lp-zap v4 Composer, and greedy on-chain program researcher running live on Holosol RPC at $0 incremental RPC cost.',
    '',
    '## Live URLs',
    `- App: ${origin} (primary: https://ftl.holosol.xyz, mirror: https://ftl.lping.fun)`,
    `- Atomic Composer UI: ${origin}/composer`,
    `- A2A Endpoint: ${origin}/a2a`,
    `- Live OG Card: ${origin}/og.svg`,
    '- Live Telemetry & Outside-Payer Pulse: https://holosol.xyz/pulse',
    '- On-Chain Token-2022 x402 Mint (HX402): CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D (https://holosol.xyz/api/x402/t22/CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D)',
    '- RPC Infrastructure: https://holosol.xyz (x402 SuperRPC, Official MCP xyz.holosol/superrpc)',
    '',
    '## Mainnet Atomic Composer (lp-zap v4)',
    `- Program ID: ${lpZap}`,
    '- Fee: 1 bp (0.01%) on fee-enabled composed hops; 0 custody (every builder returns unsigned v0 transactions)',
    `- Indexed Solana LP DEXs: ${solanaProgramIds.length}`,
    `- Live Stream Rates: ${liveRates.filterPrograms} programs, ${liveRates.eventsPerHr} events/hr, ${liveRates.msgsPerHr} msgs/hr, ${liveRates.mibPerHr} MiB/hr (${s.eventsStored} events stored)`,
    '',
    '## HTTP API Endpoints',
    '- GET /api/status : live lanes, slot tip, and rolling hourly rates (liveRates)',
    '- GET /api/venues/solana : full list of 37 indexed Solana LP DEX program IDs',
    '- GET /api/feed?chain=solana&limit=50 : live LP events (optional &venue=<slug>)',
    '- GET /api/leaderboard/wallets?chain=solana : active Solana LP wallets',
    '- GET /api/programs?filter=known : indexed programs including lp-zap v4 + 37 DEXs',
    '- GET /api/composer/health : composer status, lp-zap v4 programId, feeBps=1, recognizedPrograms map',
    '- GET /api/composer/idl/:program : shipped or on-chain Anchor IDL',
    '- POST /api/composer/learn/:program : greedy parallel on-chain researcher (IDL inflate, ProgramData, recent tx sampling, constant accounts, CPI callees, mints, recipes)',
    '- POST /api/composer/intent : optimistic intent planner + live mainnet simulateTransaction',
    '- POST /api/composer/yolo : multi-attempt build+simulate loop returning unsigned v0 tx + fresh blockhash timestamps',
    '- POST /api/composer/tx/batch : multi-instruction atomic compose wrapper via lp-zap v4',
    '- GET /api/solana/quote & POST /api/solana/swap : direct on-chain Solana router (1-hop and 2-hop atomic lp-zap)',
    '- POST /api/solana/zap/plan & /api/solana/zap/build : one-tap LP zap-in and zap-out planner/builder',
    '- WS /ws : live LP firehose WebSocket stream',
    '',
    '## Content Negotiation',
    '- GET / with Accept: text/markdown or text/plain returns this manifest.',
    '- GET / with Accept: application/json returns structured JSON discovery + liveRates.',
    '',
    variant === 'full'
      ? buildLlmsTxtX402Section(x402Options, 'full') + '\n\n' + buildLlmsFullProtocolSurface(x402Options)
      : buildLlmsTxtX402Section(x402Options, 'index'),
    '',
  ].join('\n')
}

function status(): Status {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as any).n
  const at = Date.now()
  if (!programStatusCache || at - programStatusCache.at >= 15_000)
    programStatusCache = { at, value: programBackfillStatus() }
  return { startedTs: started, lanes: laneStatus(), clients: clients.size, eventsStored: n, prices,
    researchStream: blockTimeUsage(), programBackfill: programStatusCache.value }
}

function parseLimit(raw: string | null, fallback: number, max: number): number {
  if (raw === null || raw === '') return fallback
  if (!/^[0-9]+$/.test(raw)) throw new HttpError(400, 'invalid limit')
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, 'invalid limit')
  return Math.min(n, max)
}

function parseOptionalNumber(raw: string | null, name: string): number | null {
  if (raw === null || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `invalid ${name}`)
  return n
}

function feed(q: URLSearchParams) {
  const where: string[] = []
  const args: any[] = []
  const chain = chainOf(q.get('chain'))
  if (chain) { where.push('e.chain = ?'); args.push(chain) }
  const kinds = (q.get('kinds') ?? '').split(',').filter(k => KINDS.has(k))
  if (kinds.length) { where.push(`e.kind IN (${kinds.map(() => '?').join(',')})`); args.push(...kinds) }
  if (q.get('flagged') === '1') where.push("e.flags != '[]' AND e.flags != '[\"first_pool\"]'")
  const minQuote = parseOptionalNumber(q.get('minQuote'), 'minQuote') ?? 0
  if (minQuote > 0) { where.push('e.quote_ui >= ?'); args.push(minQuote) }
  const before = parseOptionalNumber(q.get('before'), 'before') ?? 0
  if (before) { where.push('e.ts < ?'); args.push(before) }
  const after = parseOptionalNumber(q.get('after'), 'after') ?? 0
  if (after) { where.push('e.ts > ?'); args.push(after) }
  if (q.get('token')) { where.push('e.token = ?'); args.push(q.get('token')) }
  if (q.get('wallet')) { where.push('e.wallet = ?'); args.push(q.get('wallet')) }
  if (q.get('venue')) { where.push('e.venue = ?'); args.push(q.get('venue')) }
  const as = q.get('as')
  if (as) {
    where.push(`((e.chain, e.wallet) IN (SELECT chain, address FROM follows WHERE user = ? AND kind = 'wallet')
      OR (e.chain, e.token) IN (SELECT chain, address FROM follows WHERE user = ? AND kind = 'token'))`)
    args.push(as, as)
  }
  const limit = parseLimit(q.get('limit'), 60, 300)
  const sql = `${eventSelect} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.ts DESC LIMIT ?`
  return (db.prepare(sql).all(...args, limit) as any[]).map(rowToEvent)
}

function hot(q: URLSearchParams) {
  const chain = chainOf(q.get('chain'))
  const hoursRaw = parseOptionalNumber(q.get('hours'), 'hours')
  const hours = Math.min(hoursRaw === null ? 6 : Math.max(1, hoursRaw), 72)
  const limit = parseLimit(q.get('limit'), 50, 200)
  const sort = q.get('sort') === 'new' ? 'first_pool_ts DESC' : 'score DESC, last_ts DESC'
  const rows = db.prepare(`SELECT t.*, (SELECT COUNT(*) FROM follows f WHERE f.kind = 'token' AND f.chain = t.chain AND f.address = t.address) AS followers
    FROM tokens t WHERE t.last_ts > ? AND t.pools > 0 ${chain ? 'AND t.chain = ?' : ''} AND t.address NOT IN (${QUOTE_LIST})
    ORDER BY ${sort} LIMIT ?`).all(...[Date.now() - hours * 3600_000, ...(chain ? [chain] : []), limit]) as any[]
  return rows.map(rowToToken)
}
const QUOTE_LIST = `'So11111111111111111111111111111111111111112','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB','USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB','2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo','0x0000000000000000000000000000000000000000','0x0bd7d308f8e1639fab988df18a8011f41eacad73','0x5fc5360d0400a0fd4f2af552add042d716f1d168'`

function tokenPage(chain: Chain, address: string, viewer: string | null) {
  const token = getToken(chain, address)
  if (!token) throw new HttpError(404, 'token not seen yet')
  if (!token.symbol || !token.image) enrich(chain, address)
  const pools = (db.prepare('SELECT * FROM pools WHERE chain = ? AND token = ? ORDER BY created_ts DESC LIMIT 100').all(chain, address) as any[]).map(rowToPool)
  const events = (db.prepare(`${eventSelect} WHERE e.chain = ? AND e.token = ? ORDER BY e.ts DESC LIMIT 200`).all(chain, address) as any[]).map(rowToEvent)
  const wallets = (db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM follows f WHERE f.kind = 'wallet' AND f.chain = w.chain AND f.address = w.address) AS followers
    FROM wallets w WHERE w.chain = ? AND w.address IN (SELECT DISTINCT wallet FROM events WHERE chain = ? AND token = ? AND kind IN ('pool_init','liq_add'))
    ORDER BY w.hits DESC LIMIT 50`).all(chain, chain, address) as any[]).map(rowToWallet)
  return { token, pools, events, wallets, posts: listPosts({ chain, token: address, viewer }) }
}

function walletPage(chain: Chain, address: string) {
  const r = db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM follows f WHERE f.kind = 'wallet' AND f.chain = w.chain AND f.address = w.address) AS followers
    FROM wallets w WHERE chain = ? AND address = ?`).get(chain, address)
  if (!r) throw new HttpError(404, 'wallet not seen yet')
  const events = (db.prepare(`${eventSelect} WHERE e.chain = ? AND e.wallet = ? ORDER BY e.ts DESC LIMIT 200`).all(chain, address) as any[]).map(rowToEvent)
  const tokens = (db.prepare(`SELECT t.*, wt.first_ts AS wt_first, wt.hit AS wt_hit FROM wallet_tokens wt JOIN tokens t ON t.chain = wt.chain AND t.address = wt.token
    WHERE wt.chain = ? AND wt.wallet = ? ORDER BY wt.first_ts DESC LIMIT 200`).all(chain, address) as any[]).map(x => ({ ...rowToToken(x), touchedTs: x.wt_first, hit: !!x.wt_hit }))
  return { wallet: rowToWallet(r), events, tokens }
}

function leaderboard(q: URLSearchParams) {
  const chain = chainOf(q.get('chain'))
  const min = Math.max(1, Number(q.get('min') ?? 3))
  const rows = db.prepare(`SELECT w.*, (SELECT COUNT(*) FROM follows f WHERE f.kind = 'wallet' AND f.chain = w.chain AND f.address = w.address) AS followers
    FROM wallets w WHERE w.tokens >= ? ${chain ? 'AND w.chain = ?' : ''}
    ORDER BY w.hits DESC, (CAST(w.hits AS REAL) / w.tokens) DESC, w.last_ts DESC LIMIT 100`).all(...[min, ...(chain ? [chain] : [])]) as any[]
  if (rows.length > 0) return rows.map(rowToWallet)
  // Fresh-boot / live fallback: aggregate active LP wallets directly from stored events + wallets table.
  const liveRows = db.prepare(`SELECT
      e.chain AS chain,
      e.wallet AS address,
      w.label AS label,
      SUM(CASE WHEN e.kind = 'pool_init' THEN 1 ELSE 0 END) AS inits,
      SUM(CASE WHEN e.kind = 'liq_add' THEN 1 ELSE 0 END) AS adds,
      SUM(CASE WHEN e.kind = 'liq_remove' THEN 1 ELSE 0 END) AS removes,
      COUNT(DISTINCT CASE WHEN e.token IS NOT NULL AND e.token != '' THEN e.token END) AS tokens,
      COALESCE(w.hits, 0) AS hits,
      MIN(e.ts) AS first_ts,
      MAX(e.ts) AS last_ts,
      COUNT(*) AS events,
      COUNT(DISTINCT CASE WHEN e.pool IS NOT NULL AND e.pool != '' THEN e.pool END) AS pools,
      ROUND(COALESCE(SUM(CASE WHEN e.kind IN ('pool_init', 'liq_add') THEN COALESCE(e.quote_ui, 0) ELSE 0 END), 0), 4) AS inflow_quote,
      (SELECT e2.venue FROM events e2 WHERE e2.chain = e.chain AND e2.wallet = e.wallet GROUP BY e2.venue ORDER BY COUNT(*) DESC LIMIT 1) AS top_venue,
      (SELECT COUNT(*) FROM follows f WHERE f.kind = 'wallet' AND f.chain = e.chain AND f.address = e.wallet) AS followers
    FROM events e
    LEFT JOIN wallets w ON w.chain = e.chain AND w.address = e.wallet
    WHERE e.wallet != '' ${chain ? 'AND e.chain = ?' : ''}
    GROUP BY e.chain, e.wallet
    ORDER BY (inits + adds + removes) DESC, events DESC, last_ts DESC
    LIMIT 100`).all(...(chain ? [chain] : [])) as any[]
  return liveRows.map(r => ({
    ...rowToWallet(r),
    events: r.events,
    pools: r.pools,
    inflowQuote: r.inflow_quote,
    topVenue: r.top_venue ?? null,
  }))
}

// A pasted Solana mint FTL has never indexed still resolves: the meta lookup
// names it (and persists what DAS knows) so pickers can show a symbol.
function unseenToken(record: TokenMetaRecord) {
  return getToken('solana', record.mint) ?? rowToToken({ chain: 'solana', address: record.mint, symbol: record.symbol, name: record.name, image: record.image, decimals: record.decimals,
    launched_ts: null, launch_venue: null, graduated_ts: null, first_pool_ts: null, pools: 0, funded_pools: 0, lp_wallets: 0, events: 0, last_ts: 0, score: 0, flags: '[]' })
}
async function search(qs: string) {
  const q = qs.trim()
  if (!q) return { tokens: [], wallets: [], profiles: [] }
  const like = `%${q.replace(/[%_]/g, '')}%`
  let tokens = (db.prepare(`SELECT * FROM tokens WHERE (address = ? OR address = ? OR symbol LIKE ? OR name LIKE ?) AND pools > 0 ORDER BY score DESC LIMIT 20`).all(q, q.toLowerCase(), like, like) as any[]).map(rowToToken)
  if (!tokens.length && validPublicKey(q)) {
    const record = await handleTokenMeta.lookup(q).catch(() => null)
    if (record) tokens = [unseenToken(record)]
  }
  const wallets = (db.prepare('SELECT * FROM wallets WHERE address = ? OR address = ? LIMIT 5').all(q, q.toLowerCase()) as any[]).map(rowToWallet)
  const profiles = (db.prepare('SELECT * FROM users WHERE handle LIKE ? OR pubkey = ? LIMIT 10').all(like, q) as any[]).map(r => profile(r.pubkey))
  return { tokens, wallets, profiles }
}

async function quote(q: URLSearchParams) {
  const token = q.get('tokenOut')?.toLowerCase() ?? ''
  const known = getToken('robinhood', token)
  const direct = await quotePonsV2(q, known?.decimals ?? 18)
  if (direct) return direct
  const v4 = await quoteV4(q, known?.decimals ?? 18)
  if (v4) return v4
  throw new HttpError(404, 'No live ETH route to this token is available yet')
}

// ---- server -----------------------------------------------------------------

const clients = new Map<WebSocket, { programs?: boolean; chains?: Set<Chain>; kinds?: Set<Kind>; flaggedOnly?: boolean; minQuote?: number; wallets?: Set<string>; tokens?: Set<string> }>()

function matches(f: ReturnType<typeof clients.get> & {}, e: FlowEvent): boolean {
  if (f.wallets || f.tokens) {
    const hit = (f.wallets?.has(`${e.chain}:${e.wallet}`)) || (e.token && f.tokens?.has(`${e.chain}:${e.token}`))
    if (!hit) return false
  }
  if (f.chains && !f.chains.has(e.chain)) return false
  if (f.kinds && !f.kinds.has(e.kind)) return false
  if (f.flaggedOnly && !e.flags.some(x => x !== 'first_pool')) return false
  if (f.minQuote && (e.quoteUi ?? 0) < f.minQuote) return false
  return true
}

function send(ws: WebSocket, m: ServerMsg) { if (ws.readyState === 1 && ws.bufferedAmount < 4_000_000) ws.send(JSON.stringify(m)) }

export function startApi(port: number) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader(
      'access-control-allow-headers',
      'content-type, authorization, accept, payment-signature, x-payment, sign-in-with-x, x-holosol-session, x-holosol-session-url, x-holosol-fleet-token, x-holosol-force-402, mcp-session-id, mcp-protocol-version, last-event-id, x-ftl-pubkey, x-ftl-ts, x-ftl-sig',
    )
    res.setHeader(
      'access-control-expose-headers',
      'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-FTL-X402-Auth, X-FTL-X402-Tag, X-FTL-X402-Endpoint, X-FTL-X402-Price-Usdc-Micro, X-FTL-X402-Facilitator, X-FTL-Trial, X-FTL-Trial-Remaining, X-FTL-Zero-SDK-Claim, X-Holosol-Arena, X-Holosol-Wares, X-Holosol-Top-EV, X-Holosol-Discovery',
    )
    res.setHeader('access-control-allow-methods', 'GET, POST, HEAD, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
    const url = new URL(req.url ?? '/', 'http://x')
    const q = url.searchParams
    const parts = url.pathname.split('/').filter(Boolean)
    let body = ''
    if (req.method === 'POST') { for await (const c of req) { body += c; if (Buffer.byteLength(body) > 32_000) break } }
    const json = () => { try { return JSON.parse(body || '{}') } catch { throw new HttpError(400, 'bad json') } }
    const viewer = q.get('viewer')
    try {
      if (await handleX402Catalog(req, res, url, body)) return
      if (await handleDynamicX402NodeHttp(req, res, url, body, x402DynamicDeps)) return
      const reqOrigin = resolvePublicOrigin(req)
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/og.svg') {
        const svg = getCachedOgSvg(reqOrigin)
        res.writeHead(200, {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'public, max-age=15, stale-while-revalidate=30',
          'x-content-type-options': 'nosniff',
          'access-control-allow-origin': '*',
        }).end(req.method === 'HEAD' ? '' : svg)
        return
      }
      if (url.pathname === '/api/x402/games') {
        if (req.method === 'GET' || req.method === 'HEAD') {
          const jsonText = getCachedGamesJson(reqOrigin)
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'public, max-age=15, stale-while-revalidate=30',
            'access-control-allow-origin': '*',
            ...getWaresHeaders(),
          }).end(req.method === 'HEAD' ? '' : jsonText)
          return
        }
        res.writeHead(405, {
          'content-type': 'application/json; charset=utf-8',
          allow: 'GET, HEAD, OPTIONS',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          ...getWaresHeaders(),
        }).end(JSON.stringify({
          error: 'Method not allowed; use GET /api/x402/games for the free holosol.game.v1 catalog, or POST /api/x402/game/{copy-lp,fee-sniper,kelly-lp}.',
          catalog: '/api/x402/games',
          endpoints: ['/api/x402/game/copy-lp', '/api/x402/game/fee-sniper', '/api/x402/game/kelly-lp'],
        }))
        return
      }
      if (url.pathname === '/api/x402/stats') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'GET, HEAD, OPTIONS', 'cache-control': 'no-store', ...getWaresHeaders() })
            .end(JSON.stringify({ error: 'Method not allowed; use GET /api/x402/stats.' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=5, stale-while-revalidate=15', ...getWaresHeaders() })
          .end(req.method === 'HEAD' ? '' : getCachedStatsJson())
        return
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=5, stale-while-revalidate=15' })
          .end(req.method === 'HEAD' ? '' : getCachedStatusJson(reqOrigin))
        return
      }
      const x402Spec = x402Router.match(url.pathname)
      if (x402Spec) {
        const method = (req.method ?? 'GET').toUpperCase()
        const result = await x402Router.paywall.handleRequest(x402Spec, {
          method,
          url: req.url ?? x402Spec.path,
          headers: req.headers,
          rawBody: method === 'POST' ? Buffer.from(body, 'utf8') : undefined,
          remoteAddress: req.socket?.remoteAddress,
        })
        if (result.status === 204) { res.writeHead(204, result.headers).end(); return }
        res.writeHead(result.status, result.headers).end(JSON.stringify(result.body))
        return
      }
      if (await handleSolanaRouter(req, res, url, body)) return
      if (await handleSolanaHoldings(req, res, url)) return
      if (await handlePoolStats(req, res, url)) return
      if (await handleSolanaWrap(req, res, url, body)) return
      if (await handleSolanaZap(req, res, url, body)) return
      if (await handleTokenMeta(req, res, url)) return
      if (await handleComposerService(req, res, url, body)) return
      if (await handleHeliusWaas(req, res, url, body)) return
      let out: unknown
      const [a, b, c, d] = parts
      if (a !== 'api') {
        const discoveryHeaders = {
          link: '<https://holosol.xyz/.well-known/x402.json>; rel="payment", <https://holosol.xyz/.well-known/mcp.json>; rel="mcp", <https://holosol.xyz/llms.txt>; rel="llms"',
          'x-holosol-discovery': 'https://holosol.xyz/.well-known/x402.json',
          vary: 'Accept',
        }
        if (url.pathname === '/llms.txt' || url.pathname === '/llms-full.txt') {
          const s = status()
          const variant = url.pathname === '/llms-full.txt' ? 'full' : 'index'
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=15', ...discoveryHeaders })
            .end(req.method === 'HEAD' ? '' : renderLlmsTxt(s, buildLiveRates(s), reqOrigin, variant))
          return
        }
        if (url.pathname === '/') {
          const accept = String(req.headers.accept ?? '').toLowerCase()
          if (!accept.includes('text/html') && (accept.includes('text/markdown') || accept.includes('text/plain'))) {
            const s = status()
            res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=15', ...discoveryHeaders })
              .end(renderLlmsTxt(s, buildLiveRates(s), reqOrigin))
            return
          }
          if (!accept.includes('text/html') && accept.includes('application/json')) {
            const s = status()
            const liveRates = buildLiveRates(s)
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...discoveryHeaders }).end(JSON.stringify({
              name: 'FTL',
              poweredBy: 'https://holosol.xyz',
              urls: { app: reqOrigin, mirror: reqOrigin === 'https://ftl.lping.fun' ? 'https://ftl.holosol.xyz' : 'https://ftl.lping.fun', composer: `${reqOrigin}/composer`, a2a: `${reqOrigin}/a2a`, ogImage: `${reqOrigin}/og.svg`, llmsTxt: `${reqOrigin}/llms.txt` },
              lpZap: { programId: config.lpZapProgramId, feeBps: 1 },
              venuesCount: solanaProgramIds.length,
              liveRates,
              endpoints: {
                status: '/api/status',
                venues: '/api/venues/solana',
                feed: '/api/feed?chain=solana',
                composerHealth: '/api/composer/health',
                composerLearn: '/api/composer/learn/:program',
                composerIntent: '/api/composer/intent',
                composerYolo: '/api/composer/yolo',
                composerBatch: '/api/composer/tx/batch',
                llmsTxt: '/llms.txt',
              },
            }))
            return
          }
          res.writeHead(200, { 'content-type': 'text/plain', ...discoveryHeaders }).end('ftl ok')
          return
        }
        if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ftl ok'); return }
        throw new HttpError(404, 'not found')
      }
      if (req.method === 'GET') {
        if (b === 'status') {
          const s = status()
          const dynamicCount = x402Spawner.listRecords().length
          const wares = getDynamicWares('ftl')
          out = {
            ...s,
            dropped: counters.dropped(),
            liveRates: buildLiveRates(s),
            venuesCount: solanaProgramIds.length,
            x402DynamicCount: dynamicCount,
            x402TotalCount: FTL_X402_ENDPOINTS.length + dynamicCount,
            rpcCostUsd: 0,
            feedbackLoop: getFeedbackLoopSnapshot({ priceUsd: 0.0005, origin: reqOrigin }),
            parlay: wares.parlay,
          }
        }
        else if (b === 'venues' && c === 'solana' && !d) {
          out = { count: solanaProgramIds.length, venues: solanaProgramIds.map(program => ({ venue: solanaVenueOf.get(program)!, program })) }
        }
        else if (b === 'programs' && !c) {
          const integer = (name: string, fallback: number, max: number) => {
            const value = q.get(name)
            if (value === null) return fallback
            const number = Number(value)
            if (!Number.isSafeInteger(number) || number < 0 || number > max) throw new HttpError(400, `invalid ${name}`)
            return number
          }
          out = await listPrograms({ search: q.get('search') ?? '', filter: q.get('filter') ?? 'unseen', sort: q.get('sort') ?? 'new',
            offset: integer('offset', 0, 1_000_000), limit: integer('limit', 75, 200), hours: integer('hours', 1, 168) })
        }
        else if (b === 'programs' && c === 'solana' && d && !parts[5]) {
          if (!validProgram(d)) throw new HttpError(400, 'invalid program address')
          if (parts[4] === 'idl') {
            const idl = await getProgramIdl(d)
            if (!idl) throw new HttpError(404, 'No indexed IDL is available yet')
            res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${d}.json"`, 'cache-control': 'no-store' }).end(idl)
            return
          }
          if (parts[4]) throw new HttpError(404, 'not found')
          out = await getProgram(d)
          if (!out) throw new HttpError(404, 'program not observed yet')
        }
        else if (b === 'feed') out = feed(q)
        else if (b === 'event' && c && !d) {
          const id=decodeURIComponent(c)
          if(id.length>240)throw new HttpError(400,'invalid event ID')
          const row=db.prepare(`${eventSelect} WHERE e.id = ?`).get(id)
          if(!row)throw new HttpError(404,'event not found')
          out=rowToEvent(row)
        }
        else if (b === 'tokens' && c === 'hot') out = hot(q)
        else if (b === 'research' && !c) out = listResearch(q)
        else if (b === 'research' && chainOf(c ?? null) && d) out = getResearch(c as Chain, normAddr(c as Chain, d))
        else if (b === 'token' && chainOf(c ?? null) && d) out = tokenPage(c as Chain, normAddr(c as Chain, d), viewer)
        else if (b === 'wallet' && chainOf(c ?? null) && d) out = walletPage(c as Chain, normAddr(c as Chain, d))
        else if (b === 'pool' && chainOf(c ?? null) && d && parts[4] === 'wallets' && !parts[5]) out = poolWallets(c as Chain, normAddr(c as Chain, d), viewer)
        else if (b === 'leaderboard' && c === 'wallets') out = leaderboard(q)
        else if (b === 'leaderboard' && c === 'callers') out = callers()
        else if (b === 'posts' && !c) out = listPosts({
          chain: q.get('chain') ?? undefined, token: q.get('token') ?? undefined,
          user: q.get('user') ?? undefined, following: q.get('following') ?? undefined,
          kind: q.get('kind') === 'call' || q.get('kind') === 'comment' ? q.get('kind')! : undefined,
          before: Number(q.get('before') ?? 0) || undefined,
          limit: Math.max(1, Math.min(Number(q.get('limit') ?? 50) || 50, 200)), viewer,
        })
        else if (b === 'profile' && c) out = { profile: profile(c), follows: follows(c), posts: listPosts({ user: c, viewer }) }
        else if (b === 'search') out = await search(q.get('q') ?? '')
        else if (b === 'quote' && c === 'robinhood') out = await quote(q)
        else throw new HttpError(404, 'not found')
      } else if (req.method === 'POST') {
        const user = verify('POST', url.pathname, body, req.headers)
        if (b === 'me') { const j = json(); out = setProfile(user, j.handle, j.bio) }
        else if (b === 'follow') out = follow(user, json(), true)
        else if (b === 'unfollow') out = follow(user, json(), false)
        else if (b === 'posts' && !c) {
          const p = createPost(user, json())
          for (const ws of clients.keys()) send(ws, { t: 'post', p })
          out = p
        }
        else if (b === 'posts' && c && (d === 'like' || d === 'unlike')) out = like(user, Number(c), d === 'like')
        else if (b === 'push') out = registerPush(user, json())
        else if (b === 'account' && c === 'delete' && !d) out = deleteAccount(user)
        else throw new HttpError(404, 'not found')
      } else throw new HttpError(405, 'method')
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': req.method === 'GET' && (b === 'leaderboard') ? 'public, max-age=15' : 'no-store' })
      res.end(JSON.stringify(out))
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500
      if (status === 500) console.error('[api]', req.method, url.pathname, e)
      res.writeHead(status, { 'content-type': 'application/json', ...getWaresHeaders() }).end(JSON.stringify({ error: e?.message ?? 'error' }))
    }
  })

  const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false })
  wss.on('connection', (ws) => {
    clients.set(ws, {})
    send(ws, { t: 'hello', serverTs: Date.now() })
    send(ws, { t: 'status', s: status() })
    let alive = true
    ws.on('pong', () => { alive = true })
    const hb = setInterval(() => { if (!alive) { ws.terminate(); return } alive = false; ws.ping() }, 25_000)
    ws.on('message', (raw) => {
      try {
        const m = JSON.parse(String(raw)) as ClientMsg
        if (m.t === 'filter') {
          clients.set(ws, {
            programs: clients.get(ws)?.programs,
            chains: m.chains?.length ? new Set(m.chains) : undefined,
            kinds: m.kinds?.length ? new Set(m.kinds) : undefined,
            flaggedOnly: !!m.flaggedOnly,
            minQuote: m.minQuote,
            wallets: m.follow ? new Set(m.follow.wallets) : undefined,
            tokens: m.follow ? new Set(m.follow.tokens) : undefined,
          })
        } else if (m.t === 'program-subscribe') {
          const previous = clients.get(ws) ?? {}
          clients.set(ws, { ...previous, programs: m.enabled === true })
          if (m.enabled === true) void listPrograms({ filter: 'unseen', limit: 150 }).then(snapshot => {
            if (!clients.get(ws)?.programs) return
            send(ws, { t: 'programs', sequence: snapshot.sequence, reset: true, records: snapshot.items, activity: snapshot.activity,
              totals: snapshot.totals, buckets: snapshot.buckets, coverage: snapshot.coverage, ts: Date.now() })
          }).catch(() => {})
        }
      } catch {}
    })
    ws.on('close', () => { clearInterval(hb); clients.delete(ws) })
  })

  bus.on('event', (e: FlowEvent) => {
    for (const [ws, f] of clients) if (matches(f, e)) send(ws, { t: 'event', e })
    if (e.token && !e.tokenMeta?.image) enrich(e.chain, e.token)
  })
  // names and images resolve after the event went out: patch them into every open feed
  bus.on('meta', (chain: Chain, address: string, m: any) => {
    const msg: ServerMsg = { t: 'meta', chain, address, m: { symbol: m.symbol, name: m.name, image: m.image, decimals: m.decimals } }
    for (const ws of clients.keys()) send(ws, msg)
  })
  bus.on('upgrade', (u: ServerMsg) => { for (const ws of clients.keys()) send(ws, u) })
  programBus.on('update', (update: ProgramUpdate) => {
    for (const [ws, filters] of clients) if (filters.programs) send(ws, update)
  })

  // Research invalidations are coalesced across all FTL events. At very high
  // rates, one all=true message replaces a large address list; clients then
  // refetch visible rows. This never makes a provider call.
  const researchDirty = new Set<string>()
  let researchEnrolled = false
  let researchAll = false
  bus.on('research', (chain: Chain, address: string, enrolled: boolean) => {
    researchEnrolled ||= enrolled
    if (researchAll) return
    researchDirty.add(`${chain}:${address}`)
    if (researchDirty.size > 2000) { researchDirty.clear(); researchAll = true }
  })
  const t1 = setInterval(() => {
    if (!researchDirty.size && !researchAll) return
    const msg: ServerMsg = { t: 'research', keys: researchAll ? [] : [...researchDirty], enrolled: researchEnrolled, all: researchAll, ts: Date.now() }
    researchDirty.clear(); researchEnrolled = false; researchAll = false
    for (const ws of clients.keys()) send(ws, msg)
  }, 1000)
  t1.unref()

  // token summaries change on every event; coalesce to one push per token per second
  const dirty = new Set<string>()
  bus.on('token', (chain: Chain, address: string) => dirty.add(`${chain}|${address}`))
  const t2 = setInterval(() => {
    if (!dirty.size || !clients.size) { dirty.clear(); return }
    const keys = [...dirty].slice(0, 200)
    dirty.clear()
    for (const k of keys) {
      const [chain, address] = k.split('|') as [Chain, string]
      const s = getToken(chain, address)
      if (!s || s.pools === 0) continue
      for (const ws of clients.keys()) send(ws, { t: 'token', s })
    }
  }, 1000)
  t2.unref()
  const t3 = setInterval(() => { if (!clients.size) return; const s = status(); for (const ws of clients.keys()) send(ws, { t: 'status', s }) }, 5000)
  t3.unref()
  server.on('close', () => { clearInterval(t1); clearInterval(t2); clearInterval(t3) })

  server.listen(port, '0.0.0.0', 4096, () => console.log(`[api] listening on :${port}`))
  if (port !== 0) {
    startResearch()
    if (process.env.FTL_DISABLE_STARTUP_SWEEP !== '1') {
      const stopWares = startWaresRefresher(60_000)
      server.on('close', () => stopWares())
      x402Spawner.resurrectDormantEndpoints({ persist: true })
      const runSweep = (maxPrograms = 16) => {
        x402Spawner.runOpportunisticSweep({ ...x402DynamicDeps, maxPrograms }).catch(() => {})
      }
      setTimeout(() => runSweep(37), 12_000).unref()
      const tSweep = setInterval(() => runSweep(16), 10 * 60_000)
      tSweep.unref()
      server.on('close', () => clearInterval(tSweep))
    }
  }
  return server
}
