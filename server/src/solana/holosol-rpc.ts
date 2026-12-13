// Holosol fleet RPC/DAS auth, multi-node Holosol failover (rpc.holosol.xyz ->
// chi1.holosol.xyz -> Helius), and bounded 429 backoff retry.
// Keeps HOLOSOL_FLEET_TOKEN strictly in Authorization headers on *.holosol.xyz
// hosts (stripped on non-Holosol fallbacks, never in URLs or logs), and caches
// only resolved cooldown timestamps (never unsettled Promises).

import { config } from '../config.ts'

export function isHolosolUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host === 'holosol.xyz' || host.endsWith('.holosol.xyz')
  } catch {
    return false
  }
}

export function attachHolosolAuth(url: string, init: RequestInit | undefined, fleetToken: string | undefined): RequestInit {
  if (!fleetToken || !isHolosolUrl(url)) return init ?? {}
  const headers = new Headers(init?.headers)
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${fleetToken}`)
  if (!headers.has('x-holosol-app')) headers.set('x-holosol-app', 'ftl')
  return { ...init, headers }
}

function stripHolosolAuth(init: RequestInit | undefined): RequestInit {
  if (!init?.headers) return init ?? {}
  const headers = new Headers(init.headers)
  headers.delete('authorization')
  headers.delete('x-holosol-fleet-token')
  headers.delete('x-holosol-app')
  return { ...init, headers }
}

export type HolosolFailoverOptions = {
  fleetToken?: string
  fallbackUrl?: string
  fallbackUrls?: string[]
  baseFetch?: typeof fetch
  cooldownMs?: number
  retry429Attempts?: number
  retry429BaseDelayMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

const FAILOVER_STATUSES = new Set([402, 429, 500, 502, 503, 504, 520, 522, 524])

function parseRetryAfterMs(value: string | null, nowMs: number): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000)
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs)
}

export function createHolosolFailoverFetch(options: HolosolFailoverOptions = {}): typeof fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch
  const cooldownMs = options.cooldownMs ?? 15_000
  const retry429Attempts = Math.max(0, options.retry429Attempts ?? 1)
  const retry429BaseDelayMs = Math.max(0, options.retry429BaseDelayMs ?? 250)
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const random = options.random ?? Math.random
  const configuredFallbacks = [
    ...(options.fallbackUrls ?? []),
    ...(options.fallbackUrl ? [options.fallbackUrl] : []),
  ].filter(Boolean)
  const cooldownUntil = new Map<string, number>()

  function prepareInit(targetUrl: string, init: RequestInit | undefined): RequestInit {
    return isHolosolUrl(targetUrl)
      ? attachHolosolAuth(targetUrl, init, options.fleetToken)
      : stripHolosolAuth(init)
  }

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const primaryUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!isHolosolUrl(primaryUrl)) return baseFetch(input, init)

    const candidates: string[] = [primaryUrl]
    for (const fb of configuredFallbacks) {
      if (fb && !candidates.includes(fb)) candidates.push(fb)
    }

    let lastRes: Response | null = null
    let lastErr: unknown = null
    let saw429 = false

    for (let pass = 0; pass <= retry429Attempts; pass++) {
      const t = now()
      const active = candidates.filter(u => (cooldownUntil.get(u) ?? 0) <= t)
      const order = pass === 0 && active.length > 0 ? active : candidates
      let retryAfterHint: number | null = null
      saw429 = false

      for (let i = 0; i < order.length; i++) {
        const target = order[i]
        const targetInput = target === primaryUrl ? input : target
        const targetInit = prepareInit(target, init)
        try {
          const res = await baseFetch(targetInput, targetInit)
          if (!FAILOVER_STATUSES.has(res.status)) {
            cooldownUntil.delete(target)
            return res
          }
          if (res.status === 429) {
            saw429 = true
            const hinted = parseRetryAfterMs(res.headers.get('retry-after'), now())
            if (hinted !== null) retryAfterHint = retryAfterHint === null ? hinted : Math.min(retryAfterHint, hinted)
          }
          cooldownUntil.set(target, now() + cooldownMs)
          const hasMore = i + 1 < order.length || (pass < retry429Attempts && saw429)
          if (hasMore) {
            await res.body?.cancel().catch(() => {})
            lastRes = res
          } else {
            return res
          }
        } catch (err) {
          if (init?.signal?.aborted) throw err
          lastErr = err
          cooldownUntil.set(target, now() + cooldownMs)
        }
      }

      if (pass < retry429Attempts && saw429 && !init?.signal?.aborted) {
        const computed = Math.round(retry429BaseDelayMs * (1 + 0.5 * random()))
        const delayMs = Math.min(1_200, retryAfterHint !== null ? Math.max(50, retryAfterHint) : computed)
        if (delayMs > 0) await sleep(delayMs)
      } else {
        break
      }
    }

    if (lastRes) return lastRes
    throw lastErr ?? new Error('All Solana RPC endpoints failed')
  }) as typeof fetch
}

export const solanaRpcFetch: typeof fetch = createHolosolFailoverFetch({
  fleetToken: config.holosolFleetToken,
  fallbackUrls: [config.solanaRpcSecondary, config.solanaRpcFallback].filter(Boolean) as string[],
})

export const solanaDasFetch: typeof fetch = createHolosolFailoverFetch({
  fleetToken: config.holosolFleetToken,
  fallbackUrl: config.solanaDasFallback,
})
