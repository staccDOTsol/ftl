import test from 'node:test'
import assert from 'node:assert/strict'
import { venue, venueHue } from '../src/lib/format.ts'
import { KNOWN_PROGRAMS, LP_ZAP_V4_PROGRAM_ID, programName } from '../src/lib/known-programs.ts'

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

test('KNOWN_PROGRAMS recognizes mainnet FTL lp-zap v4 and all 37 Solana DEX programs', () => {
  assert.equal(programName(LP_ZAP_V4_PROGRAM_ID), 'FTL lp-zap v4 (Atomic Composer · 1 bp)')
  const dexIds = [
    'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP',
    'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj', '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8',
    '5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h', 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
    'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN', 'MERLuDFBMmsHnsBPZw2sDQZHvXFMwp8EdjudcU2HKky',
    '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
    'REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2', 'HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq',
    'H8W3ctz92svYg6mkn1UtGfu2aQr2fnUFHM1RhScEtQDt', 'CTMAxxk34HjKWxQ3QLZK1HpaLXmBveao3ESePXbiyfzh',
    'GAMMA7meSFWaBXF25oSUgmGRwaW6sCMFLmBNiMSdbHVT', 'SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ',
    'SSwapUtytfBdBn1b9NUGG6foMVPtcWgpRU32HToDUZr', '1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE',
    'FLUXubRmkEi2q6K3Y9kBPg9248ggaZVsoSFhtJHSrm1X', 'SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8',
    'Dooar9JkhdZ7J3LHN3A7YCuoGRUggXhQaG4kijfLGU2j', 'SSwpMgqNDsyV7mAgN9ady4bDVu5ySjmmXejXvy2vLt1',
    'PSwapMdSai8tjrEXcxFeQth87xC4rRsa4VA5mhGhXkP', 'swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ',
    'swapFpHZwjELNnjvThjajtiVmkz3yPQEHjLtka2fwHW', '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c',
    'CLMM9tUoggJu2wagPkkqs9eFG4BWhVBZWkP1qv3Sp7tR', 'HyaB3W9q6XdA5xwpU4XnSZV94htfmbmqJXZcEbRaJutt',
    'BSwp6bEBihVLdqJRKGgzjcGLHkcTuzmSo1TQkHepzH8p', 'Gswppe6ERWKpUTXvRPfXdzHhiCyJvLadVvXGfdpBqcE1',
    'AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6', 'CURVGoZn8zycx6FXwwevgBTB2gVvdbGTEpvMJDbgs2t4',
    '6LtLpnUFNByNXLyCoK9wA2MykKAmQNZKBdY8s47dehDc',
  ]
  assert.equal(dexIds.length, 37)
  for (const id of dexIds) assert.ok(KNOWN_PROGRAMS[id], `missing ${id} in KNOWN_PROGRAMS`)
})
