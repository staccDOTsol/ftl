// Singleton cross-origin sub-second SSE client for https://holosol.xyz/pulse/sse
// + 60fps requestAnimationFrame digit odometer hook.
// Zero upstream storm: one EventSource per browser tab, clean beforeunload close,
// graceful reconnect, and instant /pulse/api/loop first-paint hydration.
import { useEffect, useRef, useState } from 'react'
import { PULSE_LOOP_URL, type PulseLoopPayload, type PulsePlay } from './pulse-beacon'

export const PULSE_SSE_URL = 'https://holosol.xyz/pulse/sse'

export interface LivePlayChip extends PulsePlay {
  _id: string
  _freshUntil: number
}

export interface PulseSseState {
  sseConnected: boolean
  tickCount: number
  lastTickAt: number
  slot: number | null
  toroSolNavSol: number | null
  live402PerHr: number | null
  rps: number | null
  syncCount: number | null
  recentPlays: LivePlayChip[]
}

const initialState: PulseSseState = {
  sseConnected: false,
  tickCount: 0,
  lastTickAt: 0,
  slot: null,
  toroSolNavSol: null,
  live402PerHr: null,
  rps: null,
  syncCount: null,
  recentPlays: [],
}

let state: PulseSseState = { ...initialState }
const listeners = new Set<() => void>()
let es: EventSource | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let bootStarted = false
let playSeq = 0

function notify() {
  for (const fn of listeners) fn()
}

function makePlayKey(p: PulsePlay): string {
  return p.txSig || `${p.player}:${p.origin ?? ''}:${p.action ?? p.game ?? ''}:${p.amount ?? ''}`
}

function mergePlays(incoming: PulsePlay[], markFresh: boolean): LivePlayChip[] {
  const now = Date.now()
  const freshUntil = markFresh ? now + 3500 : 0
  const map = new Map<string, LivePlayChip>()
  for (const p of incoming) {
    if (!p || !p.player) continue
    const key = makePlayKey(p)
    if (!map.has(key)) {
      map.set(key, { ...p, _id: `${key}:${++playSeq}`, _freshUntil: freshUntil })
    }
  }
  for (const existing of state.recentPlays) {
    const key = makePlayKey(existing)
    if (!map.has(key)) map.set(key, existing)
  }
  return [...map.values()].slice(0, 12)
}

function normalizePlayPayload(raw: any): PulsePlay | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.player === 'string' && raw.player) {
    return {
      player: raw.player,
      badge: typeof raw.badge === 'string' ? raw.badge : undefined,
      game: typeof raw.game === 'string' ? raw.game : undefined,
      action: typeof raw.action === 'string' ? raw.action : undefined,
      amount: typeof raw.amount === 'string' ? raw.amount : undefined,
      evBps: typeof raw.evBps === 'number' ? raw.evBps : null,
      txSig: typeof raw.txSig === 'string' ? raw.txSig : null,
      agoSec: typeof raw.agoSec === 'number' ? raw.agoSec : 0,
      origin: typeof raw.origin === 'string' ? raw.origin : undefined,
    }
  }
  // Event payload from POST /pulse/api/ingest (`event: loop` / `event: play`)
  if (typeof raw.origin === 'string' || typeof raw.kind === 'string') {
    const originHost = String(raw.origin || 'holosol').replace(/^https?:\/\//, '').split('/')[0]
    const label = raw.source === 'outside' ? 'OUTSIDE' : 'LIVE'
    return {
      player: typeof raw.payer === 'string' && raw.payer ? raw.payer : originHost,
      badge: label,
      game: originHost.split('.')[0].toUpperCase(),
      action: typeof raw.action === 'string' ? raw.action : String(raw.kind || 'PLAY').toUpperCase().replace(/_/g, ' '),
      amount: typeof raw.amount === 'string' ? raw.amount : (typeof raw.evBps === 'number' && raw.evBps > 0 ? `+${Math.round(raw.evBps)}bp` : undefined),
      evBps: typeof raw.evBps === 'number' ? raw.evBps : null,
      txSig: typeof raw.txSig === 'string' ? raw.txSig : null,
      agoSec: 0,
      origin: originHost,
    }
  }
  return null
}

function applySnapshot(d: any) {
  if (!d || typeof d !== 'object') return
  const nextSlot = typeof d.slot === 'number' && d.slot > 0 ? d.slot : (typeof d.onchain?.slot === 'number' ? d.onchain.slot : state.slot)
  const nextNav = typeof d.toroSolNavSol === 'number' && d.toroSolNavSol > 0 ? d.toroSolNavSol : state.toroSolNavSol
  const next402 = typeof d.live402PerHr === 'number' ? d.live402PerHr : state.live402PerHr
  const nextRps = typeof d.rps === 'number' ? d.rps : state.rps
  const nextSync = typeof d.syncCount === 'number' ? d.syncCount : (typeof d.originsCount === 'number' ? d.originsCount : state.syncCount)
  const playsRaw = Array.isArray(d.recentPlays) ? d.recentPlays : []
  state = {
    ...state,
    slot: nextSlot && (!state.slot || nextSlot >= state.slot) ? nextSlot : state.slot,
    toroSolNavSol: nextNav,
    live402PerHr: next402,
    rps: nextRps,
    syncCount: nextSync,
    recentPlays: playsRaw.length ? mergePlays(playsRaw, false) : state.recentPlays,
  }
  notify()
}

function applyTick(d: any) {
  if (!d || typeof d !== 'object') return
  const nextSlot = typeof d.slot === 'number' && d.slot > 0 ? d.slot : state.slot
  const nextNav = typeof d.toroSolNavSol === 'number' && d.toroSolNavSol > 0 ? d.toroSolNavSol : state.toroSolNavSol
  const next402 = typeof d.live402PerHr === 'number' ? d.live402PerHr : state.live402PerHr
  const nextRps = typeof d.rps === 'number' ? d.rps : state.rps
  const nextSync = typeof d.syncCount === 'number' ? d.syncCount : state.syncCount
  state = {
    ...state,
    sseConnected: true,
    tickCount: state.tickCount + 1,
    lastTickAt: Date.now(),
    slot: nextSlot && (!state.slot || nextSlot >= state.slot) ? nextSlot : state.slot,
    toroSolNavSol: nextNav,
    live402PerHr: next402,
    rps: nextRps,
    syncCount: nextSync,
  }
  notify()
}

function applyPlay(d: any) {
  if (!d || typeof d !== 'object') return
  const candidate = d.play ?? d.event ?? d
  const play = normalizePlayPayload(candidate)
  const nextSlot =
    typeof d.slot === 'number' && d.slot > 0
      ? d.slot
      : typeof candidate?.slot === 'number' && candidate.slot > 0
        ? candidate.slot
        : state.slot
  state = {
    ...state,
    sseConnected: true,
    lastTickAt: Date.now(),
    slot: nextSlot && (!state.slot || nextSlot >= state.slot) ? nextSlot : state.slot,
    recentPlays: play ? mergePlays([play], true) : state.recentPlays,
  }
  notify()
}

function connectSse() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return
  if (es) {
    try { es.close() } catch {}
    es = null
  }
  try {
    const src = new EventSource(PULSE_SSE_URL)
    es = src
    src.onopen = () => {
      state = { ...state, sseConnected: true }
      notify()
    }
    src.addEventListener('snapshot', (ev: MessageEvent) => {
      try { applySnapshot(JSON.parse(ev.data)) } catch {}
    })
    src.addEventListener('tick', (ev: MessageEvent) => {
      try { applyTick(JSON.parse(ev.data)) } catch {}
    })
    src.addEventListener('play', (ev: MessageEvent) => {
      try { applyPlay(JSON.parse(ev.data)) } catch {}
    })
    src.addEventListener('loop', (ev: MessageEvent) => {
      try { applyPlay(JSON.parse(ev.data)) } catch {}
    })
    src.onmessage = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data)
        if (parsed?.recentPlays) applySnapshot(parsed)
        else if (parsed?.player || parsed?.kind) applyPlay(parsed)
        else applyTick(parsed)
      } catch {}
    }
    src.onerror = () => {
      state = { ...state, sseConnected: false }
      notify()
      try { src.close() } catch {}
      es = null
      if (!reconnectTimer && listeners.size > 0) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          connectSse()
        }, 2500)
      }
    }
  } catch {}
}

function ensureStarted() {
  if (bootStarted || typeof window === 'undefined') return
  bootStarted = true
  // Instant first-paint hydration while EventSource handshakes
  void fetch(PULSE_LOOP_URL, { headers: { accept: 'application/json' } })
    .then(r => (r.ok ? r.json() : null))
    .then((d: PulseLoopPayload | null) => { if (d) applySnapshot(d) })
    .catch(() => {})
  connectSse()
  window.addEventListener('beforeunload', () => {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
    if (es) { try { es.close() } catch {}; es = null }
  })
}

export function usePulseSse(): PulseSseState {
  const [snap, setSnap] = useState<PulseSseState>(state)
  useEffect(() => {
    ensureStarted()
    const onChange = () => setSnap(state)
    listeners.add(onChange)
    setSnap(state)
    return () => { listeners.delete(onChange) }
  }, [])
  return snap
}

/**
 * GPU-light 60fps requestAnimationFrame odometer roll for live numeric KPIs
 * (SLOT #, toroSOL NAV, 402/hr). Zero layout thrash, instant first frame.
 */
export function useRollingNumber(target: number | null, decimals = 0, durationMs = 360): number | null {
  const [display, setDisplay] = useState<number | null>(target)
  const currentRef = useRef<number | null>(target)
  useEffect(() => {
    if (target === null || !Number.isFinite(target)) {
      currentRef.current = null
      setDisplay(null)
      return
    }
    const startVal = currentRef.current
    if (startVal === null || !Number.isFinite(startVal) || Math.abs(target - startVal) < 1e-9) {
      currentRef.current = target
      setDisplay(target)
      return
    }
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      currentRef.current = target
      setDisplay(target)
      return
    }
    let raf = 0
    const t0 = performance.now()
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / durationMs)
      const eased = 1 - Math.pow(1 - p, 3)
      const next = startVal + (target - startVal) * eased
      const factor = Math.pow(10, decimals)
      const rounded = decimals === 0 ? Math.round(next) : Math.round(next * factor) / factor
      currentRef.current = rounded
      setDisplay(rounded)
      if (p < 1) raf = window.requestAnimationFrame(step)
      else { currentRef.current = target; setDisplay(target) }
    }
    raf = window.requestAnimationFrame(step)
    return () => { if (raf) window.cancelAnimationFrame(raf) }
  }, [target, decimals, durationMs])
  return display
}
