import assert from 'node:assert/strict'
import { test } from 'node:test'
import crypto from 'node:crypto'
import { Keypair } from '@solana/web3.js'
import { ONE_BYTE_TAG_PROGRAMS, lookup, programIds, rolesOf, specs, venueOf } from '../src/solana/programs.ts'
import { decode, type NTx } from '../src/solana/decode.ts'

const key = (n: number) => Keypair.fromSeed(new Uint8Array(32).fill(n)).publicKey.toBase58()
const disc = (name: string) => Buffer.from(crypto.createHash('sha256').update('global:' + name).digest().subarray(0, 8))

const EXPECTED_NEW_VENUES: [string, string][] = [
  ['byreal-clmm', 'REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2'],
  ['pancakeswap-clmm', 'HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq'],
  ['cropper-clmm', 'H8W3ctz92svYg6mkn1UtGfu2aQr2fnUFHM1RhScEtQDt'],
  ['goosefx-gamma', 'GAMMA7meSFWaBXF25oSUgmGRwaW6sCMFLmBNiMSdbHVT'],
  ['saber', 'SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ'],
  ['orca-swap-v2', '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP'],
  ['saros-amm', 'SSwapUtytfBdBn1b9NUGG6foMVPtcWgpRU32HToDUZr'],
  ['fluxbeam', 'FLUXubRmkEi2q6K3Y9kBPg9248ggaZVsoSFhtJHSrm1X'],
  ['spl-token-swap', 'SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8'],
  ['dooar', 'Dooar9JkhdZ7J3LHN3A7YCuoGRUggXhQaG4kijfLGU2j'],
  ['cropper-amm', 'CTMAxxk34HjKWxQ3QLZK1HpaLXmBveao3ESePXbiyfzh'],
  ['step-swap', 'SSwpMgqNDsyV7mAgN9ady4bDVu5ySjmmXejXvy2vLt1'],
  ['penguin-swap', 'PSwapMdSai8tjrEXcxFeQth87xC4rRsa4VA5mhGhXkP'],
  ['raydium-stable-amm', '5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h'],
  ['mercurial-stable', 'MERLuDFBMmsHnsBPZw2sDQZHvXFMwp8EdjudcU2HKky'],
  ['saros-dlmm', '1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE'],
  ['stabble-stable', 'swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ'],
  ['stabble-weighted', 'swapFpHZwjELNnjvThjajtiVmkz3yPQEHjLtka2fwHW'],
  ['lifinity-v2', '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c'],
  ['crema-clmm', 'CLMM9tUoggJu2wagPkkqs9eFG4BWhVBZWkP1qv3Sp7tR'],
  ['invariant', 'HyaB3W9q6XdA5xwpU4XnSZV94htfmbmqJXZcEbRaJutt'],
  ['bonkswap', 'BSwp6bEBihVLdqJRKGgzjcGLHkcTuzmSo1TQkHepzH8p'],
  ['guacswap', 'Gswppe6ERWKpUTXvRPfXdzHhiCyJvLadVvXGfdpBqcE1'],
  ['aldrin-v1', 'AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6'],
  ['aldrin-v2', 'CURVGoZn8zycx6FXwwevgBTB2gVvdbGTEpvMJDbgs2t4'],
  ['kamino-liquidity', '6LtLpnUFNByNXLyCoK9wA2MykKAmQNZKBdY8s47dehDc'],
]

test('all 37 Solana LP DEX programs (11 original + 26 lping.fun venues) are registered with unique IDs', () => {
  assert.equal(programIds.length, 37)
  assert.equal(new Set(programIds).size, 37)
  for (const [venue, program] of EXPECTED_NEW_VENUES) {
    assert.equal(venueOf.get(program), venue, `${venue} should map from ${program}`)
    assert.ok((specs.get(program)?.size ?? 0) >= 2, `${venue} should have >=2 instruction specs`)
  }
})

test('every registered new venue decodes into a FlowEvent with a valid pool address', () => {
  const wallet = key(1)
  const mintA = key(2)
  const mintB = 'So11111111111111111111111111111111111111112'
  for (const [venue, program] of EXPECTED_NEW_VENUES) {
    const programSpecs = specs.get(program)!
    for (const [hexDisc, spec] of programSpecs) {
      const r = rolesOf(spec)
      assert.ok(r.pool >= 0, `${venue}:${spec.name} must resolve a pool account index`)
      const data = ONE_BYTE_TAG_PROGRAMS.has(program)
        ? Buffer.concat([Buffer.from(hexDisc, 'hex'), Buffer.alloc(16)])
        : Buffer.concat([Buffer.from(hexDisc, 'hex'), Buffer.alloc(16)])
      assert.equal(lookup(program, data)?.name, spec.name)

      // Build synthetic NTx covering all spec accounts and vault deltas
      const keys = [wallet, ...spec.accounts.map((_, i) => key(10 + (i % 200)))]
      const accts = spec.accounts.map((_, i) => i + 1)
      const vaultIdx = r.vaults[0] !== undefined ? accts[r.vaults[0]] : 0
      const tx: NTx = {
        sig: `sig-${venue}-${spec.name}`,
        slot: 480_880_000,
        keys,
        ixs: [{ prog: program, accts, data, n: '0' }],
        pre: vaultIdx ? [{ idx: vaultIdx, mint: mintA, owner: keys[r.pool + 1], amount: 1000n, decimals: 6 }]
          : [{ idx: 0, mint: mintA, owner: wallet, amount: 5000n, decimals: 6 }],
        post: vaultIdx ? [{ idx: vaultIdx, mint: mintA, owner: keys[r.pool + 1], amount: 2500n, decimals: 6 }]
          : [{ idx: 0, mint: mintA, owner: wallet, amount: 3500n, decimals: 6 }],
      }
      const evs = decode(tx, 'geyser-primary', 'confirmed')
      assert.equal(evs.length, 1, `${venue}:${spec.name} should emit 1 decoded event`)
      assert.equal(evs[0].venue, venue)
      assert.equal(evs[0].kind, spec.kind)
      assert.equal(evs[0].pool, keys[accts[r.pool]])
    }
  }
})

test('verified discriminators match lp-gobbler mainnet byte arrays', () => {
  // Saros DLMM decrease_position = [57, 125, 21, 59, 200, 137, 179, 108]
  assert.equal(lookup('1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE', Buffer.from([57, 125, 21, 59, 200, 137, 179, 108]))?.kind, 'liq_remove')
  // Stabble withdraw = [183, 18, 70, 156, 148, 109, 161, 34]
  assert.equal(lookup('swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ', Buffer.from([183, 18, 70, 156, 148, 109, 161, 34]))?.kind, 'liq_remove')
  // Lifinity v2 withdraw_all_token_types = [189, 254, 156, 174, 210, 9, 164, 216]
  assert.equal(lookup('2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c', Buffer.from([189, 254, 156, 174, 210, 9, 164, 216]))?.kind, 'liq_remove')
  // Crema CLMM decrease_liquidity = [160, 38, 208, 111, 104, 91, 44, 1]
  assert.equal(lookup('CLMM9tUoggJu2wagPkkqs9eFG4BWhVBZWkP1qv3Sp7tR', Buffer.from([160, 38, 208, 111, 104, 91, 44, 1]))?.kind, 'liq_remove')
  // Invariant remove_position = [219, 24, 236, 110, 138, 80, 129, 6]
  assert.equal(lookup('HyaB3W9q6XdA5xwpU4XnSZV94htfmbmqJXZcEbRaJutt', Buffer.from([219, 24, 236, 110, 138, 80, 129, 6]))?.kind, 'liq_remove')
  // BonkSwap / GuacSwap withdraw_shares = [176, 104, 154, 105, 250, 80, 68, 244]
  assert.equal(lookup('BSwp6bEBihVLdqJRKGgzjcGLHkcTuzmSo1TQkHepzH8p', Buffer.from([176, 104, 154, 105, 250, 80, 68, 244]))?.kind, 'liq_remove')
  assert.equal(lookup('Gswppe6ERWKpUTXvRPfXdzHhiCyJvLadVvXGfdpBqcE1', Buffer.from([176, 104, 154, 105, 250, 80, 68, 244]))?.kind, 'liq_remove')
  // Aldrin v1 / v2 redeem_basket = [37, 133, 222, 57, 189, 160, 151, 41]
  assert.equal(lookup('AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6', Buffer.from([37, 133, 222, 57, 189, 160, 151, 41]))?.kind, 'liq_remove')
  assert.equal(lookup('CURVGoZn8zycx6FXwwevgBTB2gVvdbGTEpvMJDbgs2t4', Buffer.from([37, 133, 222, 57, 189, 160, 151, 41]))?.kind, 'liq_remove')
  // Byreal CLMM & PancakeSwap CLMM increase_liquidity_v2 = global:increase_liquidity_v2
  assert.equal(lookup('REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2', disc('increase_liquidity_v2'))?.kind, 'liq_add')
  assert.equal(lookup('HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq', disc('increase_liquidity_v2'))?.kind, 'liq_add')
})
