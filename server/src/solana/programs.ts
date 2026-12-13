// Solana venues FTL follows, and what each instruction means to it.
// Anchor IDLs supply discriminators and account order; the classifier maps
// instruction names onto FTL kinds. Raydium AMM v4 is native and hand-written.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Kind } from '../../../shared/types.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const idlDir = path.join(here, '..', '..', 'idl')

export interface IxSpec {
  program: string
  venue: string
  name: string
  kind: Kind
  accounts: string[]
  fundsOnInit?: boolean     // a pool_init that deposits the first liquidity itself
}

const VENUES: { file: string; venue: string; programOverride?: string }[] = [
  { file: 'orca_whirlpool.json', venue: 'orca' },
  { file: 'raydium_clmm.json', venue: 'raydium-clmm' },
  { file: 'raydium_cp_swap.json', venue: 'raydium-cpmm' },
  { file: 'raydium_launchpad.json', venue: 'raydium-launchlab' },
  { file: 'meteora_dlmm.json', venue: 'meteora-dlmm' },
  { file: 'meteora_damm_v1.json', venue: 'meteora-damm' },
  { file: 'meteora_damm_v2.json', venue: 'meteora-damm-v2' },
  { file: 'meteora_dbc.json', venue: 'meteora-dbc' },
  { file: 'pump.json', venue: 'pumpfun' },
  { file: 'pump_amm.json', venue: 'pumpswap' },
  // Exact IDL forks from lping.fun Solana DEX registry
  { file: 'raydium_clmm.json', venue: 'byreal-clmm', programOverride: 'REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2' },
  { file: 'raydium_clmm.json', venue: 'pancakeswap-clmm', programOverride: 'HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq' },
  { file: 'orca_whirlpool.json', venue: 'cropper-clmm', programOverride: 'H8W3ctz92svYg6mkn1UtGfu2aQr2fnUFHM1RhScEtQDt' },
  { file: 'raydium_cp_swap.json', venue: 'goosefx-gamma', programOverride: 'GAMMA7meSFWaBXF25oSUgmGRwaW6sCMFLmBNiMSdbHVT' },
]

// name -> kind, per venue where names collide in meaning (cpmm `initialize` is a pool, launchpad `initialize` is a launch)
function classify(venue: string, name: string): { kind: Kind; fundsOnInit?: boolean } | null {
  const n = name
  if (venue === 'pumpfun') {
    if (n === 'create' || n === 'create_v2') return { kind: 'launch' }
    if (n === 'migrate' || n === 'migrate_v2') return { kind: 'graduate' }
    return null
  }
  if (venue === 'raydium-launchlab') {
    if (/^initialize(_v2|_with_token_2022)?$/.test(n)) return { kind: 'launch' }
    if (/^migrate_to_(amm|cpswap)$/.test(n)) return { kind: 'graduate' }
    return null
  }
  if (venue === 'meteora-dbc') {
    if (/^initialize_virtual_pool_with_/.test(n)) return { kind: 'launch' }
    if (n === 'migrate_meteora_damm' || n === 'migration_damm_v2') return { kind: 'graduate' }
    return null
  }
  if (venue === 'pumpswap') {
    if (n === 'create_pool') return { kind: 'pool_init', fundsOnInit: true }
    if (n === 'deposit') return { kind: 'liq_add' }
    if (n === 'withdraw') return { kind: 'liq_remove' }
    return null
  }
  if (venue === 'raydium-cpmm' || venue === 'goosefx-gamma') {
    if (n === 'initialize' || n === 'initialize_with_permission') return { kind: 'pool_init', fundsOnInit: true }
    if (n === 'deposit') return { kind: 'liq_add' }
    if (n === 'withdraw') return { kind: 'liq_remove' }
    return null
  }
  if (venue === 'raydium-clmm' || venue === 'byreal-clmm' || venue === 'pancakeswap-clmm') {
    if (n === 'create_pool' || n === 'create_customizable_pool') return { kind: 'pool_init' }
    if (/^(increase_liquidity(_v2)?|open_position(_v2|_with_token22_nft)?)$/.test(n)) return { kind: 'liq_add' }
    if (/^decrease_liquidity(_v2)?$/.test(n)) return { kind: 'liq_remove' }
    return null
  }
  if (venue === 'orca' || venue === 'cropper-clmm') {
    if (/^initialize_pool/.test(n)) return { kind: 'pool_init' }
    if (/^increase_liquidity/.test(n)) return { kind: 'liq_add' }
    if (/^decrease_liquidity/.test(n)) return { kind: 'liq_remove' }
    return null
  }
  if (venue === 'meteora-dlmm') {
    if (/^initialize_(lb_pair2?|customizable_permissionless_lb_pair2?|permission_lb_pair)$/.test(n)) return { kind: 'pool_init' }
    if (/^add_liquidity/.test(n)) return { kind: 'liq_add' }
    if (/^remove_(all_)?liquidity/.test(n)) return { kind: 'liq_remove' }
    return null
  }
  if (venue === 'meteora-damm') {
    if (/^initialize_(permissionless|customizable_permissionless|permissioned)/.test(n)) return { kind: 'pool_init', fundsOnInit: true }
    if (/^(add_balance_liquidity|add_imbalance_liquidity|bootstrap_liquidity)$/.test(n)) return { kind: 'liq_add' }
    if (/^(remove_balance_liquidity|remove_liquidity_single_side)$/.test(n)) return { kind: 'liq_remove' }
    return null
  }
  if (venue === 'meteora-damm-v2') {
    if (/^initialize_(pool|customizable_pool|pool_with_dynamic_config)$/.test(n)) return { kind: 'pool_init', fundsOnInit: true }
    if (n === 'add_liquidity') return { kind: 'liq_add' }
    if (n === 'remove_liquidity' || n === 'remove_all_liquidity') return { kind: 'liq_remove' }
    return null
  }
  return null
}

export const RAYDIUM_AMM_V4 = '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'
export const ONE_BYTE_TAG_PROGRAMS = new Set<string>([RAYDIUM_AMM_V4])

export const specs = new Map<string, Map<string, IxSpec>>()   // program -> disc hex -> spec
export const programIds: string[] = []
export const venueOf = new Map<string, string>()

const anchorDiscHex = (name: string) =>
  Buffer.from(crypto.createHash('sha256').update('global:' + name).digest().subarray(0, 8)).toString('hex')

function registerProgram(program: string, venue: string, m: Map<string, IxSpec>, oneByteTag = false) {
  if (oneByteTag) ONE_BYTE_TAG_PROGRAMS.add(program)
  specs.set(program, m)
  programIds.push(program)
  venueOf.set(program, venue)
}

for (const v of VENUES) {
  const idl = JSON.parse(fs.readFileSync(path.join(idlDir, v.file), 'utf8'))
  const program: string = v.programOverride ?? idl.address ?? idl.metadata?.address
  const m = new Map<string, IxSpec>()
  for (const ix of idl.instructions) {
    const name: string = ix.name.replace(/[A-Z]/g, (c: string) => '_' + c.toLowerCase())
    const c = classify(v.venue, name)
    if (!c) continue
    const disc: number[] = ix.discriminator ?? [...crypto.createHash('sha256').update('global:' + name).digest().subarray(0, 8)]
    const accounts = flattenAccounts(ix.accounts)
    m.set(Buffer.from(disc).toString('hex'), { program, venue: v.venue, name, kind: c.kind, accounts, fundsOnInit: c.fundsOnInit })
  }
  registerProgram(program, v.venue, m)
}

// Raydium AMM v4 & Raydium Stable AMM: one-byte tags, accounts by position
for (const [program, venue] of [
  [RAYDIUM_AMM_V4, 'raydium-amm'],
  ['5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h', 'raydium-stable-amm'],
] as const) {
  const m = new Map<string, IxSpec>()
  m.set('01', { program, venue, name: 'initialize2', kind: 'pool_init', fundsOnInit: true,
    accounts: ['token_program', 'associated_token_program', 'system_program', 'rent', 'amm', 'amm_authority', 'amm_open_orders', 'lp_mint', 'coin_mint', 'pc_mint', 'pool_coin_token_account', 'pool_pc_token_account', 'pool_withdraw_queue', 'amm_target_orders', 'pool_temp_lp', 'serum_program', 'serum_market', 'user_wallet', 'user_token_coin', 'user_token_pc', 'user_lp_token_account'] })
  m.set('03', { program, venue, name: 'deposit', kind: 'liq_add',
    accounts: ['token_program', 'amm', 'amm_authority', 'amm_open_orders', 'amm_target_orders', 'lp_mint', 'pool_coin_token_account', 'pool_pc_token_account', 'serum_market', 'user_coin_token_account', 'user_pc_token_account', 'user_lp_token_account', 'user_owner', 'serum_event_queue'] })
  m.set('04', { program, venue, name: 'withdraw', kind: 'liq_remove',
    accounts: ['token_program', 'amm', 'amm_authority', 'amm_open_orders', 'amm_target_orders', 'lp_mint', 'pool_coin_token_account', 'pool_pc_token_account'] })
  registerProgram(program, venue, m, true)
}

// SPL Token Swap family (1-byte tags: 00=init, 02=deposit_all, 03=withdraw_all, 04=deposit_single, 05=withdraw_single)
const SPL_TOKEN_SWAP_VENUES: { program: string; venue: string; cropperStateOffset?: boolean }[] = [
  { program: 'SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ', venue: 'saber' },
  { program: '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP', venue: 'orca-swap-v2' },
  { program: 'SSwapUtytfBdBn1b9NUGG6foMVPtcWgpRU32HToDUZr', venue: 'saros-amm' },
  { program: 'FLUXubRmkEi2q6K3Y9kBPg9248ggaZVsoSFhtJHSrm1X', venue: 'fluxbeam' },
  { program: 'SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8', venue: 'spl-token-swap' },
  { program: 'Dooar9JkhdZ7J3LHN3A7YCuoGRUggXhQaG4kijfLGU2j', venue: 'dooar' },
  { program: 'CTMAxxk34HjKWxQ3QLZK1HpaLXmBveao3ESePXbiyfzh', venue: 'cropper-amm', cropperStateOffset: true },
  { program: 'SSwpMgqNDsyV7mAgN9ady4bDVu5ySjmmXejXvy2vLt1', venue: 'step-swap' },
  { program: 'PSwapMdSai8tjrEXcxFeQth87xC4rRsa4VA5mhGhXkP', venue: 'penguin-swap' },
]
for (const { program, venue, cropperStateOffset } of SPL_TOKEN_SWAP_VENUES) {
  const m = new Map<string, IxSpec>()
  m.set('00', { program, venue, name: 'initialize', kind: 'pool_init', fundsOnInit: true,
    accounts: ['pool', 'authority', 'token_vault_a', 'token_vault_b', 'lp_mint', 'fee_account', 'user_lp', 'token_program'] })
  m.set('02', { program, venue, name: 'deposit_all_token_types', kind: 'liq_add',
    accounts: cropperStateOffset
      ? ['pool', 'authority', 'user_transfer_authority', 'program_state', 'user_a', 'user_b', 'token_vault_a', 'token_vault_b', 'lp_mint', 'user_lp', 'token_program']
      : ['pool', 'authority', 'user_transfer_authority', 'user_a', 'user_b', 'token_vault_a', 'token_vault_b', 'lp_mint', 'user_lp', 'token_program'] })
  m.set('03', { program, venue, name: 'withdraw_all_token_types', kind: 'liq_remove',
    accounts: cropperStateOffset
      ? ['pool', 'authority', 'user_transfer_authority', 'program_state', 'lp_mint', 'user_lp', 'token_vault_a', 'token_vault_b', 'user_a', 'user_b', 'token_program']
      : ['pool', 'authority', 'user_transfer_authority', 'lp_mint', 'user_lp', 'token_vault_a', 'token_vault_b', 'user_a', 'user_b', 'token_program'] })
  m.set('04', { program, venue, name: 'deposit_single_token_type', kind: 'liq_add',
    accounts: ['pool', 'authority', 'user_transfer_authority', 'user_token', 'token_vault_a', 'token_vault_b', 'lp_mint', 'user_lp', 'token_program'] })
  m.set('05', { program, venue, name: 'withdraw_single_token_type', kind: 'liq_remove',
    accounts: ['pool', 'authority', 'user_transfer_authority', 'lp_mint', 'user_lp', 'token_vault_a', 'token_vault_b', 'user_token', 'token_program'] })
  registerProgram(program, venue, m, true)
}

// Mercurial Stable Swap (1-byte tags: 00=init, 01=add_liquidity, 02=remove_liquidity, 03=remove_liquidity_one_token)
{
  const program = 'MERLuDFBMmsHnsBPZw2sDQZHvXFMwp8EdjudcU2HKky'
  const venue = 'mercurial-stable'
  const m = new Map<string, IxSpec>()
  m.set('00', { program, venue, name: 'initialize', kind: 'pool_init', fundsOnInit: true,
    accounts: ['swap_info', 'authority', 'token_vault_a', 'token_vault_b'] })
  m.set('01', { program, venue, name: 'add_liquidity', kind: 'liq_add',
    accounts: ['swap_info', 'token_program', 'authority', 'user_authority', 'token_vault_a', 'token_vault_b'] })
  m.set('02', { program, venue, name: 'remove_liquidity', kind: 'liq_remove',
    accounts: ['swap_info', 'token_program', 'authority', 'user_authority', 'token_vault_a', 'token_vault_b'] })
  m.set('03', { program, venue, name: 'remove_liquidity_one_token', kind: 'liq_remove',
    accounts: ['swap_info', 'token_program', 'authority', 'user_authority', 'token_vault_a', 'token_vault_b'] })
  registerProgram(program, venue, m, true)
}

// Additional Anchor LP DEX venues from lping.fun (verified discriminators & account positions)
const ANCHOR_EXTRA_VENUES: {
  program: string
  venue: string
  ixs: { name: string; kind: Kind; accounts: string[]; fundsOnInit?: boolean }[]
}[] = [
  {
    program: '1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE',
    venue: 'saros-dlmm',
    ixs: [
      { name: 'initialize_pair', kind: 'pool_init', accounts: ['pair', 'bin_step_config', 'token_mint_x', 'token_mint_y'] },
      { name: 'increase_position', kind: 'liq_add', accounts: ['pair', 'position', 'position_mint', 'position_token_account', 'bin_array_lower', 'bin_array_upper', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'add_liquidity', kind: 'liq_add', accounts: ['pair', 'position', 'position_mint', 'position_token_account', 'bin_array_lower', 'bin_array_upper', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'decrease_position', kind: 'liq_remove', accounts: ['pair', 'position', 'position_mint', 'position_token_account', 'bin_array_lower', 'bin_array_upper', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'close_position', kind: 'liq_remove', accounts: ['pair', 'position', 'position_mint', 'position_token_account', 'bin_array_lower', 'bin_array_upper', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
    ],
  },
  {
    program: 'swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ',
    venue: 'stabble-stable',
    ixs: [
      { name: 'initialize', kind: 'pool_init', accounts: ['payer', 'pool_authority', 'pool', 'lp_mint'] },
      { name: 'deposit', kind: 'liq_add', accounts: ['user', 'user_pool_token', 'lp_mint', 'pool'] },
      { name: 'withdraw', kind: 'liq_remove', accounts: ['user', 'user_pool_token', 'lp_mint', 'pool'] },
    ],
  },
  {
    program: 'swapFpHZwjELNnjvThjajtiVmkz3yPQEHjLtka2fwHW',
    venue: 'stabble-weighted',
    ixs: [
      { name: 'initialize', kind: 'pool_init', accounts: ['payer', 'pool_authority', 'pool', 'lp_mint'] },
      { name: 'deposit', kind: 'liq_add', accounts: ['user', 'user_pool_token', 'lp_mint', 'pool'] },
      { name: 'withdraw', kind: 'liq_remove', accounts: ['user', 'user_pool_token', 'lp_mint', 'pool'] },
    ],
  },
  {
    program: '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c',
    venue: 'lifinity-v2',
    ixs: [
      { name: 'deposit_all_token_types', kind: 'liq_add', accounts: ['amm', 'authority', 'user_transfer_authority', 'source_a', 'source_b', 'token_vault_a', 'token_vault_b', 'lp_mint', 'dest_lp'] },
      { name: 'withdraw_all_token_types', kind: 'liq_remove', accounts: ['amm', 'authority', 'user_transfer_authority', 'source_lp', 'token_vault_a', 'token_vault_b', 'lp_mint', 'dest_a', 'dest_b'] },
    ],
  },
  {
    program: 'CLMM9tUoggJu2wagPkkqs9eFG4BWhVBZWkP1qv3Sp7tR',
    venue: 'crema-clmm',
    ixs: [
      { name: 'create_clmmpool', kind: 'pool_init', accounts: ['clmm_config', 'clmmpool', 'token_mint_a', 'token_mint_b', 'token_vault_a', 'token_vault_b'] },
      { name: 'open_position', kind: 'liq_add', accounts: ['owner', 'clmmpool', 'position'] },
      { name: 'increase_liquidity', kind: 'liq_add', accounts: ['owner', 'clmmpool', 'position', 'position_ata', 'user_a', 'user_b', 'token_vault_a', 'token_vault_b'] },
      { name: 'decrease_liquidity', kind: 'liq_remove', accounts: ['owner', 'clmmpool', 'position', 'position_ata', 'user_a', 'user_b', 'token_vault_a', 'token_vault_b'] },
    ],
  },
  {
    program: 'HyaB3W9q6XdA5xwpU4XnSZV94htfmbmqJXZcEbRaJutt',
    venue: 'invariant',
    ixs: [
      { name: 'create_pool', kind: 'pool_init', accounts: ['state', 'pool', 'fee_tier', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'create_position', kind: 'liq_add', accounts: ['state', 'pool', 'position_list', 'position', 'lower_tick', 'upper_tick', 'owner', 'token_mint_x', 'token_mint_y', 'user_x', 'user_y', 'reserve_x', 'reserve_y'] },
      { name: 'remove_position', kind: 'liq_remove', accounts: ['state', 'removed_position', 'position_list', 'last_position', 'pool', 'tickmap', 'lower_tick', 'upper_tick', 'owner', 'token_mint_x', 'token_mint_y', 'user_x', 'user_y', 'reserve_x', 'reserve_y'] },
    ],
  },
  {
    program: 'BSwp6bEBihVLdqJRKGgzjcGLHkcTuzmSo1TQkHepzH8p',
    venue: 'bonkswap',
    ixs: [
      { name: 'create_pool', kind: 'pool_init', fundsOnInit: true, accounts: ['state', 'pool', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'add_tokens', kind: 'liq_add', accounts: ['state', 'pool', 'provider', 'token_mint_x', 'token_mint_y', 'user_x', 'user_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'withdraw_shares', kind: 'liq_remove', accounts: ['state', 'pool', 'provider', 'token_mint_x', 'token_mint_y', 'user_x', 'user_y', 'token_vault_x', 'token_vault_y'] },
    ],
  },
  {
    program: 'Gswppe6ERWKpUTXvRPfXdzHhiCyJvLadVvXGfdpBqcE1',
    venue: 'guacswap',
    ixs: [
      { name: 'create_pool', kind: 'pool_init', fundsOnInit: true, accounts: ['state', 'pool', 'token_mint_x', 'token_mint_y', 'token_vault_x', 'token_vault_y'] },
      { name: 'add_tokens', kind: 'liq_add', accounts: ['state', 'pool', 'farm', 'provider', 'token_vault_x', 'token_vault_y'] },
      { name: 'withdraw_shares', kind: 'liq_remove', accounts: ['state', 'pool', 'farm', 'provider', 'token_vault_x', 'token_vault_y'] },
    ],
  },
  {
    program: 'AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6',
    venue: 'aldrin-v1',
    ixs: [
      { name: 'initialize_pool', kind: 'pool_init', fundsOnInit: true, accounts: ['pool', 'lp_mint', 'token_vault_a', 'token_vault_b'] },
      { name: 'deposit_all_token_types', kind: 'liq_add', accounts: ['pool', 'lp_mint', 'token_vault_a', 'token_vault_b'] },
      { name: 'redeem_basket', kind: 'liq_remove', accounts: ['pool', 'lp_mint', 'token_vault_a', 'token_vault_b'] },
    ],
  },
  {
    program: 'CURVGoZn8zycx6FXwwevgBTB2gVvdbGTEpvMJDbgs2t4',
    venue: 'aldrin-v2',
    ixs: [
      { name: 'initialize_pool', kind: 'pool_init', fundsOnInit: true, accounts: ['pool', 'lp_mint', 'token_vault_a', 'token_vault_b'] },
      { name: 'deposit_all_token_types', kind: 'liq_add', accounts: ['pool', 'lp_mint', 'token_vault_a', 'token_vault_b'] },
      { name: 'redeem_basket', kind: 'liq_remove', accounts: ['pool', 'lp_mint', 'token_vault_a', 'token_vault_b'] },
    ],
  },
  {
    program: '6LtLpnUFNByNXLyCoK9wA2MykKAmQNZKBdY8s47dehDc',
    venue: 'kamino-liquidity',
    ixs: [
      { name: 'deposit', kind: 'liq_add', accounts: ['user', 'strategy', 'global_config', 'pool'] },
      { name: 'deposit_and_invest', kind: 'liq_add', accounts: ['user', 'strategy', 'global_config', 'pool'] },
      { name: 'withdraw', kind: 'liq_remove', accounts: ['user', 'strategy', 'global_config', 'pool'] },
    ],
  },
]

for (const v of ANCHOR_EXTRA_VENUES) {
  const m = new Map<string, IxSpec>()
  for (const ix of v.ixs) {
    m.set(anchorDiscHex(ix.name), { program: v.program, venue: v.venue, name: ix.name, kind: ix.kind, accounts: ix.accounts, fundsOnInit: ix.fundsOnInit })
  }
  registerProgram(v.program, v.venue, m)
}

function flattenAccounts(accts: any[]): string[] {
  const out: string[] = []
  for (const a of accts ?? []) {
    if (a.accounts) out.push(...flattenAccounts(a.accounts))
    else out.push(String(a.name).replace(/[A-Z]/g, (c: string) => '_' + c.toLowerCase()))
  }
  return out
}

export function lookup(program: string, data: Uint8Array): IxSpec | null {
  const m = specs.get(program)
  if (!m || data.length < 1) return null
  if (ONE_BYTE_TAG_PROGRAMS.has(program)) return m.get(Buffer.from(data.subarray(0, 1)).toString('hex')) ?? null
  if (data.length < 8) return null
  return m.get(Buffer.from(data.subarray(0, 8)).toString('hex')) ?? null
}

// ---- account roles ----------------------------------------------------------

const POOL_NAMES = ['whirlpool', 'pool_state', 'lb_pair', 'pool', 'amm', 'virtual_pool', 'pool_id', 'clmmpool', 'pair', 'swap_info', 'strategy']
const MINT_PAIRS: [string, string][] = [
  ['token_mint_a', 'token_mint_b'], ['token_mint_0', 'token_mint_1'], ['token_0_mint', 'token_1_mint'], ['vault_0_mint', 'vault_1_mint'],
  ['token_x_mint', 'token_y_mint'], ['token_mint_x', 'token_mint_y'], ['token_a_mint', 'token_b_mint'], ['base_mint', 'quote_mint'], ['coin_mint', 'pc_mint'], ['mint_a', 'mint_b'],
]
const LAUNCH_MINT = ['mint', 'base_mint', 'token_mint', 'token_a_mint']

export function roles(spec: IxSpec) {
  const idx = (n: string) => spec.accounts.indexOf(n)
  const pool = POOL_NAMES.map(idx).find(i => i >= 0) ?? -1
  let mints: number[] = []
  const dbcLaunch = spec.venue === 'meteora-dbc' && spec.kind === 'launch'
  if (dbcLaunch) {
    mints = [idx('base_mint'), idx('quote_mint')].filter(i => i >= 0)
  } else if (spec.kind === 'launch' || spec.kind === 'graduate') {
    const i = LAUNCH_MINT.map(idx).find(i => i >= 0)
    if (i !== undefined) mints = [i]
  } else {
    for (const [a, b] of MINT_PAIRS) {
      const ia = idx(a), ib = idx(b)
      if (ia >= 0 && ib >= 0) { mints = [ia, ib]; break }
    }
  }
  // accounts that hold the pool's reserves: their balance change is the liquidity that moved
  const vaults = spec.accounts.map((n, i) => (/(^|_)vault(_|$)|^reserve(_[xy])?$|^token_vault_|^pool_(coin|pc|base|quote)_token_account$|_vault_[ab01]$/.test(n) && !/authority|lp|program|bin_array|event|config|signer|_mint$/.test(n)) ? i : -1).filter(i => i >= 0)
  // single-mint instructions (DLMM one-side adds) still name the side they touch
  if (!mints.length && spec.kind !== 'launch' && spec.kind !== 'graduate') { const i = idx('token_mint'); if (i >= 0) mints = [i] }
  return { pool: (spec.kind === 'launch' && !dbcLaunch) || spec.kind === 'graduate' ? -1 : pool, mints, vaults }
}

export const roleCache = new Map<IxSpec, ReturnType<typeof roles>>()
export function rolesOf(spec: IxSpec) {
  let r = roleCache.get(spec)
  if (!r) { r = roles(spec); roleCache.set(spec, r) }
  return r
}
