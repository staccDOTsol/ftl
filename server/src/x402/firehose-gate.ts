// Firehose gate for paid read endpoints.
//
// The x402 paywall settles after any handler result below 400. When no Solana
// firehose lane is connected and the requested window holds no events, the
// read endpoints would otherwise return an empty 200 and the caller would be
// charged for nothing. These helpers let a handler return 503 instead, which
// the paywall does not settle.

import type { X402HandlerContext } from './types.ts'

export const FIREHOSE_DOWN_CODE = 'FIREHOSE_DOWN'
export const FIREHOSE_DOWN_MESSAGE =
  'No Solana firehose lane is connected and the window holds no events, so there is nothing to sell; try again later (not charged)'

function finiteCount(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : null
}

/**
 * Connected Solana lanes, from ctx.lanesConnected, services.lanesConnected or
 * services.solanaLanesConnected(). Returns null when nothing reports it, so
 * callers that inject only a db (tests, embedders) are never gated.
 */
export function solanaLanesConnected(ctx: X402HandlerContext | undefined): number | null {
  const direct = finiteCount((ctx as Record<string, unknown> | undefined)?.lanesConnected)
  if (direct !== null) return direct
  const svc = ctx?.services
  if (!svc || typeof svc !== 'object') return null
  const fromSvc = finiteCount((svc as Record<string, unknown>).lanesConnected)
  if (fromSvc !== null) return fromSvc
  const fn = (svc as Record<string, unknown>).solanaLanesConnected
  if (typeof fn === 'function') {
    try {
      return finiteCount((fn as () => unknown)())
    } catch {
      return null
    }
  }
  return null
}

/** True when the firehose is known to be down and the result is empty. */
export function firehoseDownAndEmpty(ctx: X402HandlerContext | undefined, eventsInWindow: number): boolean {
  return solanaLanesConnected(ctx) === 0 && !(eventsInWindow > 0)
}

export function firehoseDownResponse(): { status: number; body: Record<string, unknown> } {
  return {
    status: 503,
    body: { ok: false, error: { code: FIREHOSE_DOWN_CODE, message: FIREHOSE_DOWN_MESSAGE } },
  }
}
