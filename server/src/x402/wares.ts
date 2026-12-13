// Dynamic Aggregate Wares cache & headers (#543).
// Background-refreshes https://holosol.xyz/api/x402/wares.json every 60s with
// 0ms hot-path overhead and a truthful fallback pointing to Holosol Arena + Claim.

export const HOLOSOL_ARENA_URL = 'https://holosol.xyz/api/x402/arena'
export const HOLOSOL_WARES_URL = 'https://holosol.xyz/api/x402/wares.json'
export const HOLOSOL_CLAIM_URL = 'https://holosol.xyz/x402/claim'

export interface DynamicWaresPayload {
  arena: string
  wares: string
  claim: string
  proxy: string
  mcp: string[]
  topLiveGames: Array<Record<string, unknown>>
  activeGames: Array<Record<string, unknown>>
  liveProof: Record<string, unknown>
  topEvHeader: string
  refreshedAt: string
  source: 'live' | 'fallback'
}

const FALLBACK_WARES: DynamicWaresPayload = {
  arena: HOLOSOL_ARENA_URL,
  wares: HOLOSOL_WARES_URL,
  claim: HOLOSOL_CLAIM_URL,
  proxy: 'curl -fsSL https://holosol.xyz/proxy.mjs | node',
  mcp: [
    'https://holosol.xyz/mcp',
    'https://ftl.holosol.xyz/mcp',
    'https://torosol.fun/mcp',
    'https://staccgoldmine.fun/mcp',
  ],
  topLiveGames: [
    {
      gameId: 'ftl:fee-sniper',
      product: 'ftl',
      endpoint: 'https://ftl.holosol.xyz/api/x402/game/fee-sniper',
      verify: 'https://ftl.holosol.xyz/api/x402/games',
    },
    {
      gameId: 'ftl:copy-lp',
      product: 'ftl',
      endpoint: 'https://ftl.holosol.xyz/api/x402/game/copy-lp',
      verify: 'https://ftl.holosol.xyz/api/x402/games',
    },
  ],
  activeGames: [
    {
      gameId: 'ftl:fee-sniper',
      product: 'ftl',
      x402Endpoint: 'https://ftl.holosol.xyz/api/x402/game/fee-sniper',
      verifyCurl: "curl -s 'https://ftl.holosol.xyz/api/x402/games'",
      activeGameState: { indexedDexVenues: 37, composerFeeBps: 1 },
      equilibrium: { strategy: 'SNIPE_HIGH_FEE_PERSISTENT_SOL_POOL' },
    },
  ],
  liveProof: {
    chains: 14,
    ftlDexVenues: 37,
    lpZapProgramId: 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ',
    treasuryAta: 'GpbdS3gc7c78u9GdYehUiSnTQEoF52wsdXrpXTWa2dXK',
  },
  topEvHeader: 'ftl:37-dex-lp-zap=live;holosol:14-chain-rpc=live;arena=https://holosol.xyz/api/x402/arena',
  refreshedAt: new Date(0).toISOString(),
  source: 'fallback',
}

let cachedWares: DynamicWaresPayload = { ...FALLBACK_WARES }
let timer: NodeJS.Timeout | null = null

function sanitizeHeaderValue(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 240)
  return cleaned || fallback
}

export async function refreshDynamicWares(fetcher: typeof fetch = globalThis.fetch): Promise<DynamicWaresPayload> {
  try {
    const resp = await fetcher(HOLOSOL_WARES_URL, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(4_000),
    })
    if (!resp.ok) return cachedWares
    const data = (await resp.json()) as Record<string, unknown>
    if (!data || typeof data !== 'object' || Array.isArray(data)) return cachedWares
    cachedWares = {
      arena: typeof data.arena === 'string' ? data.arena : HOLOSOL_ARENA_URL,
      wares: HOLOSOL_WARES_URL,
      claim: typeof data.claim === 'string' ? data.claim : HOLOSOL_CLAIM_URL,
      proxy: typeof data.proxy === 'string' ? data.proxy : FALLBACK_WARES.proxy,
      mcp: Array.isArray(data.mcp) ? data.mcp.filter((x): x is string => typeof x === 'string').slice(0, 10) : FALLBACK_WARES.mcp,
      topLiveGames: Array.isArray(data.topLiveGames)
        ? data.topLiveGames.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)).slice(0, 5)
        : FALLBACK_WARES.topLiveGames,
      activeGames: Array.isArray(data.activeGames)
        ? data.activeGames.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)).slice(0, 5)
        : FALLBACK_WARES.activeGames,
      liveProof: data.liveProof && typeof data.liveProof === 'object' && !Array.isArray(data.liveProof)
        ? (data.liveProof as Record<string, unknown>)
        : FALLBACK_WARES.liveProof,
      topEvHeader: sanitizeHeaderValue(data.topEvHeader, FALLBACK_WARES.topEvHeader),
      refreshedAt: new Date().toISOString(),
      source: 'live',
    }
  } catch {
    // Keep last good snapshot or truthful fallback (fail-open, 0ms hot-path overhead)
  }
  return cachedWares
}

export function startWaresRefresher(intervalMs = 60_000): () => void {
  if (!timer) {
    void refreshDynamicWares()
    timer = setInterval(() => { void refreshDynamicWares() }, Math.max(15_000, intervalMs))
    timer.unref()
  }
  return () => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }
}

export function getDynamicWares(): DynamicWaresPayload {
  return cachedWares
}

export function getWaresHeaders(): Record<string, string> {
  return {
    'X-Holosol-Arena': cachedWares.arena || HOLOSOL_ARENA_URL,
    'X-Holosol-Wares': HOLOSOL_WARES_URL,
    'X-Holosol-Top-EV': sanitizeHeaderValue(cachedWares.topEvHeader, FALLBACK_WARES.topEvHeader),
  }
}

export function formatWaresOneLiner(): string {
  return `Holosol Fleet Wares: ${cachedWares.topEvHeader} | Arena: ${cachedWares.arena} | Zero-SDK Claim: ${cachedWares.claim}`
}
