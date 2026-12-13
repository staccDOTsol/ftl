// Holosol fleet RPC/DAS auth and automatic Helius failover.
// Keeps HOLOSOL_FLEET_TOKEN in the Authorization header (never in URLs or logs),
// fails over cleanly to the configured fallback endpoint on network/5xx/402/429
// errors, and caches only a resolved cooldown timestamp (never an unsettled Promise).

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
  baseFetch?: typeof fetch
  cooldownMs?: number
  now?: () => number
}

const FAILOVER_STATUSES = new Set([402, 429, 500, 502, 503, 504, 520, 522, 524])

export function createHolosolFailoverFetch(options: HolosolFailoverOptions = {}): typeof fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch
  const cooldownMs = options.cooldownMs ?? 15_000
  const now = options.now ?? Date.now
  let failoverUntil = 0

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!isHolosolUrl(url)) return baseFetch(input, init)

    const token = options.fleetToken
    const fallback = options.fallbackUrl
    const primaryInit = attachHolosolAuth(url, init, token)

    if (fallback && now() < failoverUntil) {
      return baseFetch(fallback, stripHolosolAuth(init))
    }

    let primaryRes: Response | null = null
    let primaryErr: unknown = null
    try {
      primaryRes = await baseFetch(input, primaryInit)
      if (!FAILOVER_STATUSES.has(primaryRes.status) || !fallback) {
        if (primaryRes.ok) failoverUntil = 0
        return primaryRes
      }
      await primaryRes.body?.cancel().catch(() => {})
    } catch (err) {
      primaryErr = err
      if (!fallback) throw err
    }

    failoverUntil = now() + cooldownMs
    try {
      return await baseFetch(fallback, stripHolosolAuth(init))
    } catch (fallbackErr) {
      if (primaryRes) return primaryRes
      throw primaryErr ?? fallbackErr
    }
  }) as typeof fetch
}

export const solanaRpcFetch: typeof fetch = createHolosolFailoverFetch({
  fleetToken: config.holosolFleetToken,
  fallbackUrl: config.solanaRpcFallback,
})

export const solanaDasFetch: typeof fetch = createHolosolFailoverFetch({
  fleetToken: config.holosolFleetToken,
  fallbackUrl: config.solanaDasFallback,
})
