import test from 'node:test'
import assert from 'node:assert/strict'
import { venue, venueHue } from '../src/lib/format.ts'

const EXPANDED_37 = [
  'orca', 'raydium-clmm', 'raydium-cpmm', 'raydium-launchlab', 'raydium-amm',
  'meteora-dlmm', 'meteora-damm', 'meteora-damm-v2', 'meteora-dbc', 'pumpfun', 'pumpswap',
  'byreal-clmm', 'pancakeswap-clmm', 'cropper-clmm', 'goosefx-gamma',
  'saber', 'orca-swap-v2', 'saros-amm', 'fluxbeam', 'spl-token-swap', 'dooar', 'cropper-amm', 'step-swap', 'penguin-swap',
  'raydium-stable-amm', 'mercurial-stable',
  'saros-dlmm', 'stabble-stable', 'stabble-weighted', 'lifinity-v2', 'crema-clmm', 'invariant', 'bonkswap', 'guacswap', 'aldrin-v1', 'aldrin-v2', 'kamino-liquidity',
]

test('all 37 expanded Solana DEX venue slugs resolve to clean labels and valid hues', () => {
  for (const slug of EXPANDED_37) {
    const label = venue(slug)
    assert.ok(label.length > 0 && label !== slug, `expected formatted label for ${slug}, got ${label}`)
    const hue = venueHue(slug)
    assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360, `invalid hue ${hue} for ${slug}`)
  }
})

test('unknown future DEX venue slugs auto-format cleanly with deterministic hue', () => {
  assert.equal(venue('hyper-clmm-v3'), 'Hyper CLMM v3')
  assert.equal(venue('new_sol_amm'), 'New SOL AMM')
  assert.equal(venueHue('hyper-clmm-v3'), venueHue('hyper-clmm-v3'))
})
