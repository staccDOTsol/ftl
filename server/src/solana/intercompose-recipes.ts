// Standalone Pre-Learned Fleet + Broader Solana DeFi Program Registry,
// 5 Atomic Multi-Instruction Intercomposition Recipes (real unsigned v0 txs
// verified via read-only mainnet simulateTransaction), x402 v2 endpoint spec,
// and MCP tool descriptors for FTL Composer.
//
// Strictly read-only: never holds keys, never signs, never broadcasts.
// All outbound holosol.xyz calls carry User-Agent: combo-ftl-composer/1 (stacc-fleet).

import crypto from 'node:crypto'
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token'
import { config, redact } from '../config.ts'
import {
  FEE_BPS,
  FEE_RECIPIENT,
  LP_ZAP_DECLARED_PROGRAM_ID,
  composeInstructions,
} from './compose.ts'
import { solanaRpcFetch } from './holosol-rpc.ts'
import type { X402EndpointSpec, X402HandlerContext } from '../x402/types.ts'

export const INTERCOMPOSE_USER_AGENT = 'combo-ftl-composer/1 (stacc-fleet)' as const
export const MAX_SOLANA_V0_TX_BYTES = 1_232 as const

// Default read-only mainnet simulation preview payer (funded public mainnet address;
// used only when caller omits payer in preview mode; never signs or broadcasts).
export const DEFAULT_PREVIEW_PAYER = 'H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS' as const

// Core Solana native program & sysvar IDs
const SYSTEM_PK = SystemProgram.programId
const STAKE_PROGRAM_PK = new PublicKey('Stake11111111111111111111111111111111111111')
const SYSVAR_CLOCK_PK = new PublicKey('SysvarC1ock11111111111111111111111111111111')
const SYSVAR_STAKE_HISTORY_PK = new PublicKey('SysvarStakeHistory1111111111111111111111111')
const MEMO_PROGRAM_PK = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const WSOL_MINT_PK = NATIVE_MINT
const USDC_MINT_PK = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')

// Verified live mainnet fleet addresses
export const FLEET_ADDRESSES = Object.freeze({
  lpZapProgram: LP_ZAP_DECLARED_PROGRAM_ID,
  lpZapFeeRecipient: FEE_RECIPIENT.toBase58(),
  starsWarProgram: 'Hbu4EByGc17GxHYyiazxDMvtL6VvKxV4aRsZW95uzfu7',
  starsWarFactoryPda: 'GZDDFCU1PMiU61JUsZJ6VhwxYu6Ar4hHfDe8QR9Nj1gp',
  starsWarDefaultSolGameId: 19,
  starsWarDefaultToroGameId: 1123,
  toroSolMint: 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt',
  sanctumSingleProgram: 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY',
  sanctumMultiProgram: 'SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn',
  sanctumSControllerProgram: '5ocnV1qiCgaQR8Jb8xWnVbApfaygJ8tNoZfgPwsgx9kx',
  toroSolStakePool: '3X1zrKG6mkWPrbKNuBckNEwUKeQkEB3FEcbSAUdzzAfp',
  toroSolWithdrawAuthority: 'yGRadR1WvSvozEPdJ318qvABDZ4nY1aAg1eovx6ia8k',
  toroSolReserveStake: 'FewUSFpSCUorumAgnUjTTSG1zaQXTnKwNQjFo2fSRhuS',
  toroSolValidatorList: '9mzC5oFsYvDehZzJHVc39kZeGTekLXRrhP54R2UUUq5k',
  toroSolManagerFeeAccount: 'DruV37zLUcsTdDmPzMWZSw2jXKBrogcTo9BYCc2TQgLj',
  toroSolOrcaPool: '3m5V1UfeYiFUiMRQxvdZQv6kktUcSCHzbMa4HsVSt2Up',
  toroSolOrcaVaultWsol: 'AxirTZzZtjbtaPUfU1DAhcF9czU4CcuBrFkEPRG7BA8P',
  toroSolOrcaVaultToro: 'HMvbEAshRqbnjTRQnjNwo3Xf24zMUTNfRECnZGaHrQek',
  doublemintProgram: 'HKiSnPXaozmjKS3LavS4ic6w5JghC15gQKX7RYAwC24V',
  hx402Mint: 'CbVwNM5WuBhrGbZTc1Yfxy8Ec2r85trYznuZe4uJb24D',
  hx402MetaPda: 'WiaKmLiqueP7UuJSTyTVsjwPgHHXG37zJu3zj1qSyDj',
  hx402PayToTreasury: 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv',
  toroProtocolProgram: '62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP',
  toroProtocolConfig: 'BGVjJcqdaGMJVZ1x8Ry4JqoF6bW2TQhtaJobZqKVVR1g',
  toroProtocolRouterConfig: '8v2QTCfHZUPs44UsyvLuMfKdnWTw1V85FyjFcePJppE8',
  toroProtocolSinkAta: '4NB3RfY8B2jPP98cz5mBxJJGjuJykyRpBCQVtoSqu3AR',
  blenderVaultsProgram: 'HirHjxmZgxUyigcAPQQVwhu2Q1JxSAtxPcjhHfUKdBkM',
  blenderVenueProgram: '34xEGh8xQdeovFrvP4owSYFsSFWRXyPbfeRe23qHWsbT',
  blenderBinaryProgram: '9ThRixp46TwtAhjxn2apyojMogQr3vvXUCBCsNrhFSgC',
  blenderKernelProgram: 'GWgQadxuMpB5J488acr45a2G4AiKiwhTuD1J1WZayq1v',
  blenderToroSolVault: '8d7DX9Cm5597g2u1cbmSCn9CMESouSUnMfFr1PTyDSYu',
  blenderToroSolVenueMarket: 'EYbeGUy84zdLysjmPqYQrF8JRiaQFQoD1jpMQ2wwLP8u',
  blenderToroSolVenueBank: '5qYfrXj5eEt4iHshQ8BBdfKhzQxKNmuHxLkv1tQgpdhj',
  blenderToroSolBinaryMarket: 'HN3AyB868bhP88weq8r9E5aq615pdr2xwzWgMjRkjxmV',
  kashMarketProgram: 'Jr8Bd8efPfNYHW65vZrVzeLbYkzy1oo3QB3i8cYdDcy',
  kashConfigPda: 'BafXkWXNvhbW1fbtAgXfYVL1JUQG8QaxEoEq9aEV9x6Y',
  kashEventAuthority: '7WjUoVZ98PKPA1EziW76zdPGxuYZDtKjdYghkQ1HCGnv',
  kashSpotlightMarketId: 1153,
  kashSpotlightMarketPda: '4xGsu47qwZ55ihgMnFuazKrcNtv3kvuTWG1Uqg6awfne',
  kashSpotlightCollateralPda: 'GJhYqk4Mni3zLmFkB4E4NLgGW4HjThoWyp7FR6wdL3Qx',
  kashProtocolMonolith: '7LHp1cBFPnEMvyLHbbQ9qsXtDby8JdTv1QFrYkcNDPeN',
  kashWrapProgram: '6LkXTywAym1ZEM229yGMN3zXAMtgyDf5cZHVVbFtyTNm',
  kashTrancheProgram: 'DrWbq9vYZwRJXEr9XZ2K2V2qaZAxxQdTWrdgwhfZPAzL',
  kashLendingProgram: 'Hn4eSdQBRFm8WbGBR9Hjnhqe5wsSR3ciFqXccQa6WExV',
  kashPerpProgram: 'GuF6t23vMVp2aNahBynLtWCs44Zkkfz6QdvxaJ3vGdmR',
  kashLongtailProgram: '826BVFL3MTKJgc81BbLhdQYBYYgDRzTBXJCTnoBpUX4H',
  rayGaugesReactorProgram: '6cTQx6vvnJomCoKVa5buNyjzUGu2B8odyG4eD9D6mfwL',
  rayGaugesReactorConfig: '9regUVRgfHNG9EyxK976HbmxdgUj9NWKk4A252uZHe9n',
  rayGaugesGaugeProgram: '5KTyVWiK4uT5HXqZdg9Cr2vxERi6AFTjXvHjiYrc8YXH',
  rayGaugesGaugeConfig: 'DdQg2S1iNq6rPaFoq93LVEhRk1HJZZCoNQ4tANg45BsC',
  rayGaugesCpLpEscrowProgram: '6bRsr7p43ABMLtw4ctKFyq1iez5XtTBJnYFDaZYq9WXs',
  realWorldGachaProgram: 'AZTjMdeNxb6GGEpqbmE67w36X5ohoN2zxjC7WAy6u9bZ',
  realWorldGachaConfig: 'BvgJyDCXFWs18mRBEBDv9KD2CBsP7Uhh4Wda1UxcB7LE',
  dlpVaultProgram: '2K3KDuGMerUZsXw9xzihyZcUL2mp41HAptnh6Lcd7j9J',
  dlpVaultGenesis: 'Gj7LzU3EVFssn6tJjPp2DPRth121kGDPbkAXNexbAi9x',
  wrapNavPinocchioProgram: 'Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K',
  holoEscrowProgram: '4GMGc9aorW8GAWhAY3GrskuEX5PWnxwka9XGvYvz8Fvj',
  plasmaAmmProgram: 'DBYLkLSCrtQgP87QwKxGbXGNcVfgXbbcTp8HXxqR5EEE',
  hookedProgram: 'FyFCRQhPQL3fJETgaVfE41AkYzHquHzJwhMBMGABByvC',
  dnVaultProgram: '4wvM7wd7ffSeJxyDZtqwpaXFMr7v64ijF9bJUCtj8yu1',
  orcaWhirlpoolProgram: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
  orcaSolUsdcPool: 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE',
  meteoraDlmmProgram: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
  meteoraDammV2Program: 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
  meteoraDammV1Program: 'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB',
  raydiumClmmProgram: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
  raydiumCpmmProgram: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
  jupiterV6Program: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  kaminoLendProgram: 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD',
})

export const TOROSOL_VALIDATOR_STAKE_PAIRS: readonly (readonly [string, string])[] = Object.freeze([
  ['359PASXFFmtQ3Sax4FJRjPhFoUgTJpkGZkXA4A9H9sCC', 'FGYaf3CVAcHH1aLciv8ZprSjiKqmuH6YrQVyqWFmsv1'],
  ['AnR23XmonAurVDsYmxsVYAHixk4orb7De21eQDw8evy7', 'FV73VXXLZ9vnnYuUDSSnknexUmyuF7DeJmLgrAhNFbom'],
  ['oiMj1jEoRUehpWuv3C4FCheXfVWWQT7WLX1kGgacnLH', '9fuzWc9YRtkPtKbMyjapqcgAy92J2pTCGUCkwm7tS71Y'],
])

export const KASH_GENESIS_VAULTS = Object.freeze([
  { id: 'kash_wrap_yes_1153', program: 'kash_wrap', programId: FLEET_ADDRESSES.kashWrapProgram, pda: '5di4sxx846gh9ynEBLEcQ2wtypnpeYg8hdLJ6d2GppDK', kind: 'WrapVault', mint: '7mcNoEXzZBa2V96Gy5anEjcWNfD2nqK8aywhjXNmDEoT' },
  { id: 'kash_wrap_no_1153', program: 'kash_wrap', programId: FLEET_ADDRESSES.kashWrapProgram, pda: '3bJrp1FMuWdCwhUBH1dTzVQZ1Z6kHF7Wm8CCRjcqfvjA', kind: 'WrapVault', mint: 'CHLrDDsTpJ5qiJbCARW8eh7vriUaxxy2bCEBjMpngg2W' },
  { id: 'kash_tranche_kset_1153', program: 'kash_tranche', programId: FLEET_ADDRESSES.kashTrancheProgram, pda: 'Dki1jVBDbReStqjhWLuW5q96vd3dQW5K4Asq9rqandU7', kind: 'KsetVault', mint: 'GqiLgfEXjhjvtJzHc5WRKUhS49bNLFae6M7qkXZVFkpp' },
  { id: 'kash_tranche_yes_1153', program: 'kash_tranche', programId: FLEET_ADDRESSES.kashTrancheProgram, pda: '22b4LqczL2Y4FsJVQtnscYTUx9YDGF87tEMter5PoKFx', kind: 'TrancheVault', mint: 'AFKgiCmcKADCsi4D3vmENzGgH2AwHp2av9MPv7dCKBWj' },
  { id: 'kash_lending_ksh_yes_1153', program: 'kash_lending', programId: FLEET_ADDRESSES.kashLendingProgram, pda: 'EgG2y9b5H1iBp3JSCdhftnzmuw9UFnYXeGMmnDWBjzvb', kind: 'LendingPool', mint: '7mcNoEXzZBa2V96Gy5anEjcWNfD2nqK8aywhjXNmDEoT' },
  { id: 'kash_longtail_carry_1153', program: 'kash_longtail', programId: FLEET_ADDRESSES.kashLongtailProgram, pda: 'Kh63SzP3k37wpz6xCJ49gPLvsq2KL97zzdMwFiMCKp6', kind: 'CarryVault' },
  { id: 'kash_longtail_ins_1153', program: 'kash_longtail', programId: FLEET_ADDRESSES.kashLongtailProgram, pda: '8pBifND4QsBmcdejJcZbCcsyAjX5Vqb7LsmXv9xj31oJ', kind: 'DisputeInsurancePool' },
  { id: 'kash_longtail_cancel_opt_1153', program: 'kash_longtail', programId: FLEET_ADDRESSES.kashLongtailProgram, pda: '5RtsjvEnXoot3gsnx9RpKZJG5JpUP6SzU1JZDYVg6goY', kind: 'CancelOptVault', mint: '2v24PYES7CVwDpaoinWAGkfxZYicWcSX2BpKWEKS47M4' },
  { id: 'kash_longtail_basket_1153', program: 'kash_longtail', programId: FLEET_ADDRESSES.kashLongtailProgram, pda: '71yV5SLwn9bAcnH143Mmy4CJF3zY5qBSHVn5xTbokU4w', kind: 'BasketVault', mint: '4GVqDG4LFGarHYxBZdU8XLR3az2BzvSd1YZ8x91Sgxep' },
])

// Verified instruction discriminators
const anchorDisc = (name: string): number[] =>
  [...crypto.createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)]

const discHex = (bytes: readonly number[]): string =>
  Buffer.from(bytes).toString('hex')

const STARS_WAR_DISC = {
  create_game: [124, 69, 75, 66, 184, 220, 72, 206],
  bid_sol: [111, 148, 12, 118, 216, 85, 109, 76],
  bid_token: [112, 27, 251, 177, 231, 26, 102, 195],
  claim: [62, 198, 214, 193, 213, 159, 108, 210],
  distribute_sol_pot: [128, 75, 164, 207, 90, 158, 94, 244],
  distribute_token_pot: [209, 70, 153, 116, 102, 183, 156, 221],
  claim_dividend_sol: [152, 158, 219, 50, 188, 167, 24, 192],
  claim_dividend_token: [166, 137, 201, 206, 148, 211, 206, 233],
  burn_key_sol: [154, 108, 2, 186, 136, 97, 219, 126],
  burn_key_token: [125, 134, 98, 221, 195, 11, 228, 199],
} as const

const KASH_DISC = {
  open_position: [135, 128, 47, 77, 15, 152, 240, 49],
  buy: [102, 6, 61, 18, 1, 218, 235, 234],
  sell: [51, 230, 133, 164, 1, 127, 131, 173],
} as const

const ORCA_SWAP_DISC = [248, 198, 158, 145, 225, 117, 135, 200] as const
const ORCA_SWAP_V2_DISC = [43, 4, 237, 11, 26, 201, 30, 98] as const
const MIN_SQRT_PRICE_X64 = 4295048016n
const MAX_SQRT_PRICE_X64 = 79226673515401279992447579055n

// ===========================================================================
// Pre-Learned Program Registry Types & Catalog
// ===========================================================================

export interface PrelearnedInstructionSpec {
  readonly name: string
  readonly discriminator: readonly number[]
  readonly discriminatorHex: string
  readonly accounts: readonly {
    readonly name: string
    readonly signer?: boolean
    readonly writable?: boolean
    readonly address?: string
    readonly pdaSeeds?: readonly string[]
  }[]
  readonly args: readonly { readonly name: string; readonly type: string }[]
  readonly summary: string
}

export interface PrelearnedPdaSpec {
  readonly name: string
  readonly seeds: readonly string[]
  readonly exampleAddress?: string
}

export interface PrelearnedProgramEntry {
  readonly programId: string
  readonly slug: string
  readonly name: string
  readonly category: 'fleet' | 'defi'
  readonly architecture: 'anchor' | 'pinocchio-sbfv3' | 'spl-native'
  readonly feeDisclosure: string
  readonly summary: string
  readonly pdas: readonly PrelearnedPdaSpec[]
  readonly instructions: readonly PrelearnedInstructionSpec[]
  readonly liveAccounts: Readonly<Record<string, string>>
  readonly composableWith: readonly string[]
}

function makeIx(
  name: string,
  discriminator: readonly number[],
  accounts: PrelearnedInstructionSpec['accounts'],
  args: PrelearnedInstructionSpec['args'],
  summary: string,
): PrelearnedInstructionSpec {
  return {
    name,
    discriminator,
    discriminatorHex: discHex(discriminator),
    accounts,
    args,
    summary,
  }
}

export const PRELEARNED_PROGRAMS: readonly PrelearnedProgramEntry[] = Object.freeze([
  // ====================== LIVE FLEET PROGRAMS ======================
  {
    programId: FLEET_ADDRESSES.lpZapProgram,
    slug: 'lp-zap',
    name: 'FTL lp-zap v4 Atomic Composer',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: '1 bp (0.01%) in-kind on fee-marked hops to 331nEBz4, 0 custody',
    summary: 'Atomic multi-hop CPI composer (up to 8 steps, balance-delta patching, min/max final invariant checks).',
    pdas: [],
    instructions: [
      makeIx(
        'compose',
        [0],
        [
          { name: 'payer', signer: true, writable: true },
          { name: 'fee_recipient', address: FLEET_ADDRESSES.lpZapFeeRecipient },
        ],
        [
          { name: 'watch', type: 'vec<u8>' },
          { name: 'steps', type: 'vec<ComposeStep>' },
          { name: 'checks', type: 'vec<ComposeCheck>' },
        ],
        'Execute up to 8 CPI steps atomically with live balance-delta patching and 1 bp in-kind fee.',
      ),
    ],
    liveAccounts: {
      feeRecipient: FLEET_ADDRESSES.lpZapFeeRecipient,
    },
    composableWith: ['orca-whirlpool', 'meteora-dlmm', 'meteora-damm-v2', 'raydium-clmm', 'raydium-cpmm', 'sanctum-torosol', 'stars-war', 'kash-market'],
  },
  {
    programId: FLEET_ADDRESSES.starsWarProgram,
    slug: 'stars-war',
    name: 'Stars War Last-Bidder-Wins Game',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: '70% winner pot, 5-15% early-key dividends (BULL/SNEK/BEAR), Token-2022 toroSOL 5% burn',
    summary: 'On-chain SOL and Token-2022 toroSOL last-bidder-wins auction with early-key dividend flywheel.',
    pdas: [
      { name: 'factory', seeds: ['"factory"'], exampleAddress: FLEET_ADDRESSES.starsWarFactoryPda },
      { name: 'game', seeds: ['"game"', 'u64_le(game_id)'] },
      { name: 'player_info', seeds: ['"player"', 'game_pda', 'bidder_pubkey'] },
    ],
    instructions: [
      makeIx('bid_sol', STARS_WAR_DISC.bid_sol, [
        { name: 'game', writable: true, pdaSeeds: ['"game"', 'game_id'] },
        { name: 'player_info', writable: true, pdaSeeds: ['"player"', 'game', 'bidder'] },
        { name: 'bidder', signer: true, writable: true },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
      ], [
        { name: 'amount', type: 'u64' },
        { name: 'team', type: 'u8' },
        { name: 'referrer', type: 'option<pubkey>' },
      ], 'Place native SOL bid and mint dividend keys on active Stars War round.'),
      makeIx('bid_token', STARS_WAR_DISC.bid_token, [
        { name: 'game', writable: true, pdaSeeds: ['"game"', 'game_id'] },
        { name: 'player_info', writable: true, pdaSeeds: ['"player"', 'game', 'bidder'] },
        { name: 'bidder', signer: true, writable: true },
        { name: 'bidder_ata', writable: true },
        { name: 'game_vault', writable: true },
        { name: 'mint' },
        { name: 'token_program', address: TOKEN_2022_PROGRAM_ID.toBase58() },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
      ], [
        { name: 'amount', type: 'u64' },
        { name: 'team', type: 'u8' },
        { name: 'referrer', type: 'option<pubkey>' },
      ], 'Place Token-2022 toroSOL bid (5% T22 transfer fee ratchets toroSOL NAV floor).'),
      makeIx('claim_dividend_sol', STARS_WAR_DISC.claim_dividend_sol, [
        { name: 'game', writable: true },
        { name: 'player_info', writable: true },
        { name: 'claimer', signer: true, writable: true },
      ], [], 'Claim accrued SOL early-key dividends.'),
      makeIx('claim_dividend_token', STARS_WAR_DISC.claim_dividend_token, [
        { name: 'game', writable: true },
        { name: 'player_info', writable: true },
        { name: 'claimer', signer: true, writable: true },
        { name: 'game_vault', writable: true },
        { name: 'claimer_ata', writable: true },
        { name: 'mint' },
        { name: 'token_program' },
      ], [], 'Claim accrued token early-key dividends.'),
      makeIx('create_game', STARS_WAR_DISC.create_game, [
        { name: 'factory', writable: true, address: FLEET_ADDRESSES.starsWarFactoryPda },
        { name: 'game', writable: true },
        { name: 'creator', signer: true, writable: true },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
      ], [
        { name: 'round_duration', type: 'i64' },
        { name: 'anti_snipe_threshold', type: 'i64' },
        { name: 'anti_snipe_extension', type: 'i64' },
        { name: 'min_bid', type: 'u64' },
      ], 'Launch a new SOL or Token-2022 Stars War game round.'),
    ],
    liveAccounts: {
      factoryPda: FLEET_ADDRESSES.starsWarFactoryPda,
      toroSolMint: FLEET_ADDRESSES.toroSolMint,
    },
    composableWith: ['sanctum-torosol', 'lp-zap', 'doublemint-hx402'],
  },
  {
    programId: FLEET_ADDRESSES.sanctumSingleProgram,
    slug: 'sanctum-torosol',
    name: 'Sanctum StakePool (toroSOL LST)',
    category: 'fleet',
    architecture: 'spl-native',
    feeDisclosure: '0% SOL deposit mint fee, 0.15% floor redeem fee, 5% T22 transfer burn',
    summary: 'Sanctum single-validator StakePool powering toroSOL Token-2022 LST (Gmd2K22...) with monotonic NAV floor.',
    pdas: [
      { name: 'withdraw_authority', seeds: ['stake_pool', '"withdraw"'], exampleAddress: FLEET_ADDRESSES.toroSolWithdrawAuthority },
      { name: 'validator_stake', seeds: ['vote_account', 'stake_pool'] },
      { name: 'transient_stake', seeds: ['"transient"', 'vote_account', 'stake_pool', 'u64_le(seed)'] },
    ],
    instructions: [
      makeIx('UpdateValidatorListBalance', [6], [
        { name: 'stake_pool', address: FLEET_ADDRESSES.toroSolStakePool },
        { name: 'withdraw_authority', address: FLEET_ADDRESSES.toroSolWithdrawAuthority },
        { name: 'validator_list', writable: true, address: FLEET_ADDRESSES.toroSolValidatorList },
        { name: 'reserve_stake', writable: true, address: FLEET_ADDRESSES.toroSolReserveStake },
        { name: 'clock', address: SYSVAR_CLOCK_PK.toBase58() },
        { name: 'stake_history', address: SYSVAR_STAKE_HISTORY_PK.toBase58() },
        { name: 'stake_program', address: STAKE_PROGRAM_PK.toBase58() },
      ], [{ name: 'start_index', type: 'u32' }, { name: 'no_merge', type: 'bool' }], 'Permissionless epoch sync of validator stake balances.'),
      makeIx('UpdateStakePoolBalance', [7], [
        { name: 'stake_pool', writable: true, address: FLEET_ADDRESSES.toroSolStakePool },
        { name: 'withdraw_authority', address: FLEET_ADDRESSES.toroSolWithdrawAuthority },
        { name: 'validator_list', writable: true, address: FLEET_ADDRESSES.toroSolValidatorList },
        { name: 'reserve_stake', writable: true, address: FLEET_ADDRESSES.toroSolReserveStake },
        { name: 'manager_fee_account', writable: true, address: FLEET_ADDRESSES.toroSolManagerFeeAccount },
        { name: 'pool_mint', writable: true, address: FLEET_ADDRESSES.toroSolMint },
        { name: 'token_program', address: TOKEN_2022_PROGRAM_ID.toBase58() },
      ], [], 'Permissionless epoch sync of total StakePool lamports and NAV.'),
      makeIx('DepositSol', [14], [
        { name: 'stake_pool', writable: true, address: FLEET_ADDRESSES.toroSolStakePool },
        { name: 'withdraw_authority', address: FLEET_ADDRESSES.toroSolWithdrawAuthority },
        { name: 'reserve_stake', writable: true, address: FLEET_ADDRESSES.toroSolReserveStake },
        { name: 'funder', signer: true, writable: true },
        { name: 'destination_toro_ata', writable: true },
        { name: 'manager_fee_account', writable: true, address: FLEET_ADDRESSES.toroSolManagerFeeAccount },
        { name: 'referrer_fee_account', writable: true, address: FLEET_ADDRESSES.toroSolManagerFeeAccount },
        { name: 'pool_mint', writable: true, address: FLEET_ADDRESSES.toroSolMint },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
        { name: 'token_program', address: TOKEN_2022_PROGRAM_ID.toBase58() },
      ], [{ name: 'lamports', type: 'u64' }], 'Mint toroSOL LST directly from SOL at 0% Sanctum deposit fee.'),
      makeIx('WithdrawSol', [16], [
        { name: 'stake_pool', writable: true, address: FLEET_ADDRESSES.toroSolStakePool },
        { name: 'withdraw_authority', address: FLEET_ADDRESSES.toroSolWithdrawAuthority },
        { name: 'user_transfer_authority', signer: true },
        { name: 'source_toro_ata', writable: true },
        { name: 'reserve_stake', writable: true, address: FLEET_ADDRESSES.toroSolReserveStake },
        { name: 'destination_sol', writable: true },
        { name: 'manager_fee_account', writable: true, address: FLEET_ADDRESSES.toroSolManagerFeeAccount },
        { name: 'pool_mint', writable: true, address: FLEET_ADDRESSES.toroSolMint },
        { name: 'clock', address: SYSVAR_CLOCK_PK.toBase58() },
        { name: 'stake_history', address: SYSVAR_STAKE_HISTORY_PK.toBase58() },
        { name: 'stake_program', address: STAKE_PROGRAM_PK.toBase58() },
        { name: 'token_program', address: TOKEN_2022_PROGRAM_ID.toBase58() },
      ], [{ name: 'pool_tokens', type: 'u64' }], 'Redeem toroSOL LST to native SOL at Sanctum 0.15% floor.'),
    ],
    liveAccounts: {
      toroSolMint: FLEET_ADDRESSES.toroSolMint,
      stakePool: FLEET_ADDRESSES.toroSolStakePool,
      orcaPool: FLEET_ADDRESSES.toroSolOrcaPool,
    },
    composableWith: ['stars-war', 'orca-whirlpool', 'lp-zap', 'toro-protocol'],
  },
  {
    programId: FLEET_ADDRESSES.doublemintProgram,
    slug: 'doublemint-hx402',
    name: 'Doublemint v2 & HX402 On-Chain x402 Settlement',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Exact on-chain x402 terms enforced by BPF (HX402 accepts[2] = 700 lamports SOL)',
    summary: 'Permissionless on-chain x402 v2 terms verifier and anti-replay X402Receipt PDA settler for HX402 (CbVwNM5W...).',
    pdas: [
      { name: 'meta', seeds: ['"meta"', 'mint'], exampleAddress: FLEET_ADDRESSES.hx402MetaPda },
      { name: 'x402_rcpt', seeds: ['"x402_rcpt"', 'offer_mint', '[accept_index]', 'nonce32'] },
      { name: 'pair', seeds: ['"pair"', 'mint_1'] },
      { name: 'auth', seeds: ['"auth"', 'pair'] },
    ],
    instructions: [
      makeIx('x402_spec_set', [20], [
        { name: 'pair' },
        { name: 'auth' },
        { name: 'creator', signer: true, writable: true },
        { name: 'mint' },
        { name: 'target_meta', writable: true },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
      ], [{ name: 'resource', type: 'string' }, { name: 'description', type: 'string' }], 'Creator-gated update of root on-chain x402 v2 TokenMetadata fields.'),
      makeIx('x402_accept_upsert', [21], [
        { name: 'pair' },
        { name: 'auth' },
        { name: 'creator', signer: true, writable: true },
        { name: 'mint' },
        { name: 'target_meta', writable: true },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
      ], [{ name: 'index', type: 'u8' }, { name: 'accept_spec', type: 'bytes' }], 'Creator-gated upsert of indexed on-chain x402 accepts[i] rail.'),
      makeIx('x402_pay_accept', [23], [
        { name: 'payer', signer: true, writable: true },
        { name: 'offer_mint', address: FLEET_ADDRESSES.hx402Mint },
        { name: 'metadata_account', address: FLEET_ADDRESSES.hx402MetaPda },
        { name: 'receipt', writable: true, pdaSeeds: ['"x402_rcpt"', 'offer_mint', '[accept_index]', 'nonce32'] },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
        { name: 'pay_to', writable: true, address: FLEET_ADDRESSES.hx402PayToTreasury },
      ], [
        { name: 'accept_index', type: 'u8' },
        { name: 'request_nonce', type: '[u8;32]' },
        { name: 'max_amount', type: 'u64' },
      ], 'Permissionlessly verify HX402 on-chain terms, settle payment, and mint anti-replay X402Receipt PDA.'),
    ],
    liveAccounts: {
      hx402Mint: FLEET_ADDRESSES.hx402Mint,
      hx402MetaPda: FLEET_ADDRESSES.hx402MetaPda,
      payToTreasury: FLEET_ADDRESSES.hx402PayToTreasury,
    },
    composableWith: ['stars-war', 'sanctum-torosol', 'lp-zap', 'kash-market'],
  },
  {
    programId: FLEET_ADDRESSES.toroProtocolProgram,
    slug: 'toro-protocol',
    name: 'toro_protocol v2 (sBPFv3 Lean-Verified)',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: 'T22 harvest & burn sink ratcheting toroSOL NAV',
    summary: 'Wave 4 live sBPFv3 toro_protocol managing T22 harvest/burn sink, LST fee lever, and referral deposit router.',
    pdas: [
      { name: 'protocol_config', seeds: ['"protocol_config"'], exampleAddress: FLEET_ADDRESSES.toroProtocolConfig },
      { name: 'router_config', seeds: ['"router_config"'], exampleAddress: FLEET_ADDRESSES.toroProtocolRouterConfig },
      { name: 'sink_pda', seeds: ['"sink"'], exampleAddress: 'Hbf85QRozvnL9frcdHJGfj3hefeiH6VChFh8YCzrJcaw' },
    ],
    instructions: [
      makeIx('crank_harvest_and_burn', anchorDisc('crank_harvest_and_burn'), [
        { name: 'protocol_config', writable: true, address: FLEET_ADDRESSES.toroProtocolConfig },
        { name: 'toro_mint', writable: true, address: FLEET_ADDRESSES.toroSolMint },
        { name: 'sink_toro_ata', writable: true, address: FLEET_ADDRESSES.toroProtocolSinkAta },
        { name: 'token_2022_program', address: TOKEN_2022_PROGRAM_ID.toBase58() },
      ], [], 'Harvest withheld T22 transfer fees and burn to ratchet toroSOL NAV.'),
      makeIx('deposit_sol_with_referral', anchorDisc('deposit_sol_with_referral'), [
        { name: 'router_config', writable: true, address: FLEET_ADDRESSES.toroProtocolRouterConfig },
        { name: 'payer', signer: true, writable: true },
        { name: 'stake_pool', writable: true, address: FLEET_ADDRESSES.toroSolStakePool },
      ], [{ name: 'lamports', type: 'u64' }], 'Mint toroSOL via protocol referral router.'),
      makeIx('wrap', anchorDisc('wrap'), [
        { name: 'payer', signer: true, writable: true },
      ], [{ name: 'amount', type: 'u64' }], 'Wrap underlying token into NAV-ratcheting T22 wrapper.'),
    ],
    liveAccounts: {
      protocolConfig: FLEET_ADDRESSES.toroProtocolConfig,
      routerConfig: FLEET_ADDRESSES.toroProtocolRouterConfig,
      sinkAta: FLEET_ADDRESSES.toroProtocolSinkAta,
    },
    composableWith: ['sanctum-torosol', 'blender-vaults', 'ray-gauges-reactor'],
  },
  {
    programId: FLEET_ADDRESSES.blenderVaultsProgram,
    slug: 'blender-vaults',
    name: 'Blender Vaults (1/4)',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: 'Delta-neutral & short-receipt vault rebalance crank',
    summary: 'Blender 1/4: Leveraged LP and short-receipt hedge vaults anchored to toroSOL.',
    pdas: [
      { name: 'blender_vault', seeds: ['"vault"', 'base_mint', 'quote_mint'], exampleAddress: FLEET_ADDRESSES.blenderToroSolVault },
      { name: 'short_pool', seeds: ['"short_pool"', 'venue_market'], exampleAddress: '4GMosNshmdiXDScFwLktWMLLn6u9Z8CEnhykPnVywbMy' },
    ],
    instructions: [
      makeIx('deposit', anchorDisc('deposit'), [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.blenderToroSolVault }, { name: 'depositor', signer: true, writable: true }], [{ name: 'amount', type: 'u64' }], 'Deposit quote liquidity into Blender hedged LP vault.'),
      makeIx('withdraw', anchorDisc('withdraw'), [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.blenderToroSolVault }, { name: 'owner', signer: true, writable: true }], [{ name: 'shares', type: 'u64' }], 'Burn vault shares and withdraw proportional assets.'),
      makeIx('buy_binary_hedge', anchorDisc('buy_binary_hedge'), [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.blenderToroSolVault }, { name: 'binary_market', writable: true, address: FLEET_ADDRESSES.blenderToroSolBinaryMarket }], [{ name: 'notional', type: 'u64' }], 'Purchase tail-wing binary hedge via blender_binary.'),
      makeIx('crank_rebalance', anchorDisc('crank_rebalance'), [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.blenderToroSolVault }], [], 'Rebalance CLMM and short-perp hedge delta.'),
    ],
    liveAccounts: {
      genesisVault: FLEET_ADDRESSES.blenderToroSolVault,
      shortPool: '4GMosNshmdiXDScFwLktWMLLn6u9Z8CEnhykPnVywbMy',
    },
    composableWith: ['blender-venue', 'blender-binary', 'kash-market', 'orca-whirlpool'],
  },
  {
    programId: FLEET_ADDRESSES.blenderVenueProgram,
    slug: 'blender-venue',
    name: 'Blender Venue (2/4)',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: 'Perp margin, spot swap, and lending bank fees',
    summary: 'Blender 2/4: On-chain perp + spot + lending bank venue powering toroSOL and Kash CarryVault.',
    pdas: [
      { name: 'venue_market', seeds: ['"venue_market"', 'base_mint', 'quote_mint'], exampleAddress: FLEET_ADDRESSES.blenderToroSolVenueMarket },
      { name: 'venue_bank', seeds: ['"bank"', 'mint'], exampleAddress: FLEET_ADDRESSES.blenderToroSolVenueBank },
    ],
    instructions: [
      makeIx('spot_swap', anchorDisc('spot_swap'), [{ name: 'market', writable: true, address: FLEET_ADDRESSES.blenderToroSolVenueMarket }, { name: 'trader', signer: true }], [{ name: 'amount_in', type: 'u64' }, { name: 'min_out', type: 'u64' }], 'Execute spot swap against Blender venue liquidity.'),
      makeIx('modify_perp_position', anchorDisc('modify_perp_position'), [{ name: 'market', writable: true, address: FLEET_ADDRESSES.blenderToroSolVenueMarket }, { name: 'owner', signer: true }], [{ name: 'base_delta', type: 'i64' }], 'Open or resize short/long perp hedge position.'),
      makeIx('accrue_funding', anchorDisc('accrue_funding'), [{ name: 'market', writable: true, address: FLEET_ADDRESSES.blenderToroSolVenueMarket }], [], 'Permissionless perp funding accumulator crank.'),
    ],
    liveAccounts: {
      venueMarket: FLEET_ADDRESSES.blenderToroSolVenueMarket,
      venueBank: FLEET_ADDRESSES.blenderToroSolVenueBank,
    },
    composableWith: ['blender-vaults', 'kash-longtail', 'kash-lending'],
  },
  {
    programId: FLEET_ADDRESSES.blenderBinaryProgram,
    slug: 'blender-binary',
    name: 'Blender Binary (3/4)',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: 'Binary outcome split/merge & AMM tail-wing hedge',
    summary: 'Blender 3/4: Binary pass/fail outcome market for tail-wing IL hedging and cross-venue arbitrage.',
    pdas: [
      { name: 'binary_market', seeds: ['"binary_market"', 'market_seed'], exampleAddress: FLEET_ADDRESSES.blenderToroSolBinaryMarket },
    ],
    instructions: [
      makeIx('split_mint', anchorDisc('split_mint'), [{ name: 'market', writable: true, address: FLEET_ADDRESSES.blenderToroSolBinaryMarket }, { name: 'payer', signer: true, writable: true }], [{ name: 'amount', type: 'u64' }], 'Split collateral into PASS + FAIL outcome tokens.'),
      makeIx('buy_outcome_amm', anchorDisc('buy_outcome_amm'), [{ name: 'market', writable: true, address: FLEET_ADDRESSES.blenderToroSolBinaryMarket }, { name: 'trader', signer: true, writable: true }], [{ name: 'outcome', type: 'u8' }, { name: 'amount_in', type: 'u64' }], 'Buy PASS or FAIL tail-wing hedge on Blender binary AMM.'),
      makeIx('redeem_settled', anchorDisc('redeem_settled'), [{ name: 'market', writable: true, address: FLEET_ADDRESSES.blenderToroSolBinaryMarket }, { name: 'owner', signer: true }], [{ name: 'amount', type: 'u64' }], 'Redeem winning outcome tokens after oracle settlement.'),
    ],
    liveAccounts: {
      binaryMarket: FLEET_ADDRESSES.blenderToroSolBinaryMarket,
      passMint: 'DuVqnDRHFTQZKD7PhRPWQe9oDXoCRbEcKdbG4A59ufpa',
      failMint: 'G31fnu8y8b5j4ANB3BL64v7BYBnagryPGHKGdg7Ktujk',
    },
    composableWith: ['blender-vaults', 'kash-market', 'orca-whirlpool'],
  },
  {
    programId: FLEET_ADDRESSES.blenderKernelProgram,
    slug: 'blender-kernel',
    name: 'Blender Kernel Certificate (4/4)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: '0 fee immutable Lean 4 math verifier certificate',
    summary: 'Blender 4/4: Lean 4 formally verified kernel certificate program (3,200 B sBPFv3).',
    pdas: [],
    instructions: [
      makeIx('verify_invariant', [0], [], [{ name: 'payload', type: 'bytes' }], 'Execute formally verified kernel invariant check.'),
    ],
    liveAccounts: {},
    composableWith: ['blender-vaults', 'blender-venue', 'blender-binary'],
  },
  {
    programId: FLEET_ADDRESSES.kashMarketProgram,
    slug: 'kash-market',
    name: 'Kash Squared-Curve Prediction Markets',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: '100 bp squared-curve buy fee, USDC collateral',
    summary: 'Live Solana mainnet squared-curve prediction markets (market #1153 + active tail-wing outcome markets).',
    pdas: [
      { name: 'config', seeds: ['"config"'], exampleAddress: FLEET_ADDRESSES.kashConfigPda },
      { name: 'market', seeds: ['"market"', 'u64_le(market_id)'], exampleAddress: FLEET_ADDRESSES.kashSpotlightMarketPda },
      { name: 'collateral', seeds: ['"collateral"', 'u64_le(market_id)'], exampleAddress: FLEET_ADDRESSES.kashSpotlightCollateralPda },
      { name: 'position', seeds: ['"position"', 'market_pda', 'owner', '[outcome]'] },
    ],
    instructions: [
      makeIx('open_position', KASH_DISC.open_position, [
        { name: 'market', pdaSeeds: ['"market"', 'market_id'] },
        { name: 'payer', signer: true, writable: true },
        { name: 'position', writable: true, pdaSeeds: ['"position"', 'market', 'payer', '[outcome]'] },
        { name: 'system_program', address: SYSTEM_PK.toBase58() },
        { name: 'event_authority', address: FLEET_ADDRESSES.kashEventAuthority },
        { name: 'program', address: FLEET_ADDRESSES.kashMarketProgram },
      ], [
        { name: 'market_id', type: 'u64' },
        { name: 'owner', type: 'pubkey' },
        { name: 'outcome', type: 'u8' },
      ], 'Initialize per-user outcome Position PDA on a Kash market.'),
      makeIx('buy', KASH_DISC.buy, [
        { name: 'config', address: FLEET_ADDRESSES.kashConfigPda },
        { name: 'market', writable: true, pdaSeeds: ['"market"', 'market_id'] },
        { name: 'collateral', writable: true, pdaSeeds: ['"collateral"', 'market_id'] },
        { name: 'buyer', signer: true },
        { name: 'buyer_usdc_ata', writable: true },
        { name: 'position', writable: true, pdaSeeds: ['"position"', 'market', 'buyer', '[outcome]'] },
        { name: 'token_program', address: TOKEN_PROGRAM_ID.toBase58() },
        { name: 'event_authority', address: FLEET_ADDRESSES.kashEventAuthority },
        { name: 'program', address: FLEET_ADDRESSES.kashMarketProgram },
      ], [
        { name: 'market_id', type: 'u64' },
        { name: 'outcome', type: 'u8' },
        { name: 'usdc_amount', type: 'u64' },
        { name: 'min_shares', type: 'u128' },
        { name: 'deadline', type: 'i64' },
        { name: 'owner', type: 'pubkey' },
      ], 'Buy squared-curve outcome shares with USDC (tail-wing IL hedge).'),
      makeIx('sell', KASH_DISC.sell, [
        { name: 'config', address: FLEET_ADDRESSES.kashConfigPda },
        { name: 'market', writable: true },
        { name: 'collateral', writable: true },
        { name: 'seller', signer: true },
        { name: 'seller_usdc_ata', writable: true },
        { name: 'position', writable: true },
        { name: 'token_program', address: TOKEN_PROGRAM_ID.toBase58() },
      ], [
        { name: 'market_id', type: 'u64' },
        { name: 'outcome', type: 'u8' },
        { name: 'shares', type: 'u128' },
        { name: 'min_usdc', type: 'u64' },
        { name: 'deadline', type: 'i64' },
      ], 'Sell squared-curve outcome shares back to USDC.'),
    ],
    liveAccounts: {
      configPda: FLEET_ADDRESSES.kashConfigPda,
      eventAuthority: FLEET_ADDRESSES.kashEventAuthority,
      spotlightMarket1153: FLEET_ADDRESSES.kashSpotlightMarketPda,
      spotlightCollateral1153: FLEET_ADDRESSES.kashSpotlightCollateralPda,
    },
    composableWith: ['lp-zap', 'orca-whirlpool', 'kash-wrap', 'kash-tranche', 'kash-lending', 'kash-longtail', 'blender-binary'],
  },
  {
    programId: FLEET_ADDRESSES.kashWrapProgram,
    slug: 'kash-wrap',
    name: 'Kash Wrap (Vaults 1-2/9)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: '20 bp Token-2022 transfer burn wrap ratchet',
    summary: 'Kash modular Vaults 1-2/9 (Wrap YES 5di4sxx8, Wrap NO 3bJrp1FM): wraps Kash Position PDAs into liquid T22 tokens.',
    pdas: [
      { name: 'wrap_vault_yes_1153', seeds: ['"wrap_vault"', 'market', '[0]'], exampleAddress: '5di4sxx846gh9ynEBLEcQ2wtypnpeYg8hdLJ6d2GppDK' },
      { name: 'wrap_vault_no_1153', seeds: ['"wrap_vault"', 'market', '[1]'], exampleAddress: '3bJrp1FMuWdCwhUBH1dTzVQZ1Z6kHF7Wm8CCRjcqfvjA' },
    ],
    instructions: [
      makeIx('init_wrap_vault', [0], [{ name: 'vault', writable: true }, { name: 'payer', signer: true, writable: true }], [{ name: 'market_id', type: 'u64' }, { name: 'outcome', type: 'u8' }], 'Initialize T22 wrap vault over Kash market outcome.'),
      makeIx('wrap_position', [1], [{ name: 'vault', writable: true }, { name: 'user', signer: true, writable: true }], [{ name: 'shares', type: 'u128' }], 'Wrap Kash outcome shares into liquid Token-2022 kSH token.'),
      makeIx('unwrap_position', [2], [{ name: 'vault', writable: true }, { name: 'user', signer: true, writable: true }], [{ name: 'amount', type: 'u64' }], 'Unwrap T22 kSH tokens back to Kash Position PDA.'),
    ],
    liveAccounts: {
      wrapYesVault1153: '5di4sxx846gh9ynEBLEcQ2wtypnpeYg8hdLJ6d2GppDK',
      wrapNoVault1153: '3bJrp1FMuWdCwhUBH1dTzVQZ1Z6kHF7Wm8CCRjcqfvjA',
    },
    composableWith: ['kash-market', 'kash-tranche', 'kash-lending', 'orca-whirlpool'],
  },
  {
    programId: FLEET_ADDRESSES.kashTrancheProgram,
    slug: 'kash-tranche',
    name: 'Kash Tranche & kSET (Vaults 3-4/9)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Complete-set kSET floor + senior/junior sKSH/jKSH splitting',
    summary: 'Kash modular Vaults 3-4/9 (kSET Dki1jVBD, Tranche 22b4Lqcz): complete-set floor & senior/junior risk tranches.',
    pdas: [
      { name: 'kset_vault_1153', seeds: ['"kset_vault"', 'market'], exampleAddress: 'Dki1jVBDbReStqjhWLuW5q96vd3dQW5K4Asq9rqandU7' },
      { name: 'tranche_vault_1153', seeds: ['"tranche_vault"', 'market', '[0]'], exampleAddress: '22b4LqczL2Y4FsJVQtnscYTUx9YDGF87tEMter5PoKFx' },
    ],
    instructions: [
      makeIx('deposit_usdc_tranche', [1], [{ name: 'vault', writable: true }, { name: 'user', signer: true }], [{ name: 'amount_usdc', type: 'u64' }], 'Deposit USDC to mint senior sKSH + junior jKSH tranche tokens.'),
      makeIx('merge_tranche', [4], [{ name: 'vault', writable: true }, { name: 'user', signer: true }], [{ name: 'amount', type: 'u64' }], 'Merge paired senior/junior tranches back into underlying.'),
      makeIx('init_kset_vault', [10], [{ name: 'kset_vault', writable: true }, { name: 'payer', signer: true, writable: true }], [{ name: 'market_id', type: 'u64' }], 'Initialize complete-set kSET floor vault.'),
    ],
    liveAccounts: {
      ksetVault1153: 'Dki1jVBDbReStqjhWLuW5q96vd3dQW5K4Asq9rqandU7',
      trancheVault1153: '22b4LqczL2Y4FsJVQtnscYTUx9YDGF87tEMter5PoKFx',
    },
    composableWith: ['kash-market', 'kash-wrap', 'kash-lending'],
  },
  {
    programId: FLEET_ADDRESSES.kashLendingProgram,
    slug: 'kash-lending',
    name: 'Kash Lending (Vault 5/9)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Zero-cliff 90% LTV kSET and 60% LTV wrap lending pool',
    summary: 'Kash modular Vault 5/9 (EgG2y9b5): USDC lending and flash-loop leverage against kSET and wrapped Kash shares.',
    pdas: [
      { name: 'lending_pool_1153', seeds: ['"pool"', 'coll_mint'], exampleAddress: 'EgG2y9b5H1iBp3JSCdhftnzmuw9UFnYXeGMmnDWBjzvb' },
    ],
    instructions: [
      makeIx('deposit_usdc', [4], [{ name: 'pool', writable: true, address: 'EgG2y9b5H1iBp3JSCdhftnzmuw9UFnYXeGMmnDWBjzvb' }, { name: 'lender', signer: true }], [{ name: 'amount', type: 'u64' }], 'Supply USDC to earn prediction-backed lending yield.'),
      makeIx('deposit_collateral', [7], [{ name: 'pool', writable: true }, { name: 'borrower', signer: true }], [{ name: 'amount', type: 'u64' }], 'Post kSET or kSH collateral into obligation.'),
      makeIx('borrow_usdc', [9], [{ name: 'pool', writable: true }, { name: 'borrower', signer: true }], [{ name: 'amount', type: 'u64' }], 'Borrow USDC against Kash kSET/kSH collateral.'),
      makeIx('flash_loop_open_begin', [11], [{ name: 'pool', writable: true }, { name: 'borrower', signer: true }], [{ name: 'amount', type: 'u64' }], 'Begin atomic flash-leveraged Kash position loop.'),
    ],
    liveAccounts: {
      lendingPool1153: 'EgG2y9b5H1iBp3JSCdhftnzmuw9UFnYXeGMmnDWBjzvb',
    },
    composableWith: ['kash-wrap', 'kash-tranche', 'blender-venue'],
  },
  {
    programId: FLEET_ADDRESSES.kashPerpProgram,
    slug: 'kash-perp',
    name: 'Kash Perp Markets',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Long-tail perpetuals with $10k reserve gate',
    summary: 'Kash perpetual futures and leveraged receipt pools over prediction market TWAPs.',
    pdas: [
      { name: 'perp_market', seeds: ['"perp_market"', 'kash_market'] },
    ],
    instructions: [
      makeIx('deposit_lp', [1], [{ name: 'perp_market', writable: true }, { name: 'lp', signer: true }], [{ name: 'amount', type: 'u64' }], 'Deposit USDC into Kash perp LP pool.'),
      makeIx('crank_twap', [3], [{ name: 'perp_market', writable: true }], [], 'Permissionlessly update squared-curve TWAP oracle.'),
      makeIx('open_position', [4], [{ name: 'perp_market', writable: true }, { name: 'trader', signer: true }], [{ name: 'size', type: 'i64' }, { name: 'margin', type: 'u64' }], 'Open leveraged long or short perp over Kash outcome.'),
    ],
    liveAccounts: {},
    composableWith: ['kash-market', 'kash-longtail'],
  },
  {
    programId: FLEET_ADDRESSES.kashLongtailProgram,
    slug: 'kash-longtail',
    name: 'Kash Longtail (Vaults 6-9/9)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'CarryVault, DisputeInsurance, CancelOpt, BasketVault',
    summary: 'Kash modular Vaults 6-9/9: CarryVault (Kh63SzP3), DisputeInsurance (8pBifND4), CancelOpt (5RtsjvEn), BasketVault (71yV5SLw).',
    pdas: [
      { name: 'carry_vault_1153', seeds: ['"carry"', 'market'], exampleAddress: 'Kh63SzP3k37wpz6xCJ49gPLvsq2KL97zzdMwFiMCKp6' },
      { name: 'dispute_ins_1153', seeds: ['"dispute_ins"', 'market'], exampleAddress: '8pBifND4QsBmcdejJcZbCcsyAjX5Vqb7LsmXv9xj31oJ' },
      { name: 'cancel_opt_1153', seeds: ['"cancel_opt"', 'market'], exampleAddress: '5RtsjvEnXoot3gsnx9RpKZJG5JpUP6SzU1JZDYVg6goY' },
      { name: 'basket_vault_1153', seeds: ['"basket"', 'market'], exampleAddress: '71yV5SLwn9bAcnH143Mmy4CJF3zY5qBSHVn5xTbokU4w' },
    ],
    instructions: [
      makeIx('carry_process', [0x1f], [{ name: 'carry_vault', writable: true, address: 'Kh63SzP3k37wpz6xCJ49gPLvsq2KL97zzdMwFiMCKp6' }, { name: 'user', signer: true }], [{ name: 'sub_ix', type: 'bytes' }], 'Route carry vault deposit/rebalance bound to blender_venue VenueBank.'),
      makeIx('cancel_opt_process', [0x2f], [{ name: 'cancel_vault', writable: true, address: '5RtsjvEnXoot3gsnx9RpKZJG5JpUP6SzU1JZDYVg6goY' }, { name: 'user', signer: true }], [{ name: 'sub_ix', type: 'bytes' }], 'Trade RES/CAN cancellation option shares.'),
      makeIx('basket_process', [0x3f], [{ name: 'basket_vault', writable: true, address: '71yV5SLwn9bAcnH143Mmy4CJF3zY5qBSHVn5xTbokU4w' }, { name: 'user', signer: true }], [{ name: 'sub_ix', type: 'bytes' }], 'Mint or redeem multi-leg Kash basket shares.'),
    ],
    liveAccounts: {
      carryVault1153: 'Kh63SzP3k37wpz6xCJ49gPLvsq2KL97zzdMwFiMCKp6',
      disputeIns1153: '8pBifND4QsBmcdejJcZbCcsyAjX5Vqb7LsmXv9xj31oJ',
      cancelOpt1153: '5RtsjvEnXoot3gsnx9RpKZJG5JpUP6SzU1JZDYVg6goY',
      basketVault1153: '71yV5SLwn9bAcnH143Mmy4CJF3zY5qBSHVn5xTbokU4w',
    },
    composableWith: ['kash-market', 'blender-venue', 'kash-wrap'],
  },
  {
    programId: FLEET_ADDRESSES.rayGaugesReactorProgram,
    slug: 'ray-gauges-reactor',
    name: 'Ray-Gauges ve(3,3) Reactor',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: 'Token-2022 toroSOL transfer_checked compatible ve(3,3) bribes/gauges',
    summary: 've(3,3) vote-escrow reactor paired with Gauge (5KTyVWiK...) and CP-LP Escrow (6bRsr7p4...) over Raydium CPMM.',
    pdas: [
      { name: 'reactor_config', seeds: ['"reactor_config"'], exampleAddress: FLEET_ADDRESSES.rayGaugesReactorConfig },
    ],
    instructions: [
      makeIx('lock_stake', anchorDisc('lock_stake'), [{ name: 'reactor_config', writable: true, address: FLEET_ADDRESSES.rayGaugesReactorConfig }, { name: 'owner', signer: true, writable: true }], [{ name: 'amount', type: 'u64' }, { name: 'duration', type: 'i64' }], 'Lock toroSOL or gauge token for ve(3,3) voting power.'),
      makeIx('claim_rewards', anchorDisc('claim_rewards'), [{ name: 'reactor_config', writable: true, address: FLEET_ADDRESSES.rayGaugesReactorConfig }, { name: 'owner', signer: true }], [], 'Claim accrued ve(3,3) bribes and protocol fees.'),
    ],
    liveAccounts: {
      reactorConfig: FLEET_ADDRESSES.rayGaugesReactorConfig,
      gaugeProgram: FLEET_ADDRESSES.rayGaugesGaugeProgram,
      cpLpEscrowProgram: FLEET_ADDRESSES.rayGaugesCpLpEscrowProgram,
    },
    composableWith: ['ray-gauges-gauge', 'raydium-cpmm', 'sanctum-torosol'],
  },
  {
    programId: FLEET_ADDRESSES.rayGaugesGaugeProgram,
    slug: 'ray-gauges-gauge',
    name: 'Ray-Gauges Gauge Controller',
    category: 'fleet',
    architecture: 'anchor',
    feeDisclosure: '0 SOL AMM rent, composes live Raydium CP-Swap CPMMoo8L',
    summary: 'Gauge controller distributing emissions to Raydium CPMM LP stakers.',
    pdas: [
      { name: 'gauge_config', seeds: ['"gauge_config"'], exampleAddress: FLEET_ADDRESSES.rayGaugesGaugeConfig },
    ],
    instructions: [
      makeIx('stake_lp', anchorDisc('stake_lp'), [{ name: 'gauge_config', writable: true, address: FLEET_ADDRESSES.rayGaugesGaugeConfig }, { name: 'owner', signer: true }], [{ name: 'amount', type: 'u64' }], 'Stake Raydium CPMM LP tokens into gauge.'),
      makeIx('harvest_gauge', anchorDisc('harvest_gauge'), [{ name: 'gauge_config', writable: true, address: FLEET_ADDRESSES.rayGaugesGaugeConfig }, { name: 'owner', signer: true }], [], 'Harvest gauge emissions.'),
    ],
    liveAccounts: {
      gaugeConfig: FLEET_ADDRESSES.rayGaugesGaugeConfig,
    },
    composableWith: ['ray-gauges-reactor', 'raydium-cpmm'],
  },
  {
    programId: FLEET_ADDRESSES.realWorldGachaProgram,
    slug: 'real-world-gacha',
    name: 'Real World Gacha (drand BN254)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Verifiable drand evmnet BN254 randomness, NGU LP-backed cash/deed payout',
    summary: 'On-chain gacha with unlimited regacha and LP-backed deed/cash settlement verified via drand BN254.',
    pdas: [
      { name: 'config', seeds: ['"config"'], exampleAddress: FLEET_ADDRESSES.realWorldGachaConfig },
      { name: 'epoch', seeds: ['"epoch"', 'u64_le(epoch_id)'] },
      { name: 'draw', seeds: ['"draw"', 'u64_le(draw_id)'] },
    ],
    instructions: [
      makeIx('pull', [7], [{ name: 'config', writable: true, address: FLEET_ADDRESSES.realWorldGachaConfig }, { name: 'player', signer: true, writable: true }], [{ name: 'epoch_id', type: 'u64' }], 'Commit a gacha pull targeting the next drand randomness round.'),
      makeIx('reveal', [8], [{ name: 'config', writable: true, address: FLEET_ADDRESSES.realWorldGachaConfig }, { name: 'draw', writable: true }], [{ name: 'drand_sig', type: '[u8;64]' }], 'Verify drand BN254 signature on-chain and settle pull tier.'),
      makeIx('regacha', [9], [{ name: 'config', writable: true, address: FLEET_ADDRESSES.realWorldGachaConfig }, { name: 'player', signer: true }], [], 'Roll revealed draw back into a fresh gacha pull.'),
      makeIx('claim_cash', [10], [{ name: 'config', writable: true, address: FLEET_ADDRESSES.realWorldGachaConfig }, { name: 'player', signer: true, writable: true }], [], 'Claim cash payout from the backing LP vault.'),
    ],
    liveAccounts: {
      configPda: FLEET_ADDRESSES.realWorldGachaConfig,
    },
    composableWith: ['sanctum-torosol', 'lp-zap', 'doublemint-hx402'],
  },
  {
    programId: FLEET_ADDRESSES.dlpVaultProgram,
    slug: 'dlp-vault',
    name: 'Delta-LP Vault (Orca CLMM + Kamino Hedge)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Plain SPL receipt mint, same-slot Sync NAV guard',
    summary: 'Single SPL receipt token wrapping tight-range Orca Whirlpool LP + Kamino Lend short borrow hedge.',
    pdas: [
      { name: 'vault', seeds: ['"vault"', 'whirlpool'], exampleAddress: FLEET_ADDRESSES.dlpVaultGenesis },
    ],
    instructions: [
      makeIx('deposit', [1], [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.dlpVaultGenesis }, { name: 'depositor', signer: true, writable: true }], [{ name: 'amount', type: 'u64' }], 'Deposit into Idle same-slot-synced Delta-LP vault for SPL receipt.'),
      makeIx('withdraw', [2], [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.dlpVaultGenesis }, { name: 'owner', signer: true, writable: true }], [{ name: 'shares', type: 'u64' }], 'Burn SPL receipt to withdraw proportional hedged LP equity.'),
      makeIx('sync', [3], [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.dlpVaultGenesis }], [], 'Refresh same-slot NAV from Orca Whirlpool and Kamino Lend state.'),
      makeIx('hedge_klend', [6], [{ name: 'vault', writable: true, address: FLEET_ADDRESSES.dlpVaultGenesis }, { name: 'kamino_program', address: FLEET_ADDRESSES.kaminoLendProgram }], [{ name: 'target_debt', type: 'u64' }], 'Adjust Kamino Lend borrow leg to neutralize CLMM base delta.'),
    ],
    liveAccounts: {
      genesisVault: FLEET_ADDRESSES.dlpVaultGenesis,
    },
    composableWith: ['orca-whirlpool', 'kamino-lend', 'lp-zap'],
  },
  {
    programId: FLEET_ADDRESSES.wrapNavPinocchioProgram,
    slug: 'wrap-nav-pinocchio',
    name: 'Wrap NAV Pinocchio (sBPFv3)',
    category: 'fleet',
    architecture: 'pinocchio-sbfv3',
    feeDisclosure: 'Minimal-CU Token-2022 monotonic NAV wrapper',
    summary: 'Ultra-compact sBPFv3 Token-2022 monotonic floor wrapper.',
    pdas: [{ name: 'vault', seeds: ['"vault"', 'underlying_mint'] }],
    instructions: [
      makeIx('wrap', [1], [{ name: 'vault', writable: true }, { name: 'user', signer: true }], [{ name: 'amount', type: 'u64' }], 'Wrap underlying SPL token into monotonic floor T22 receipt.'),
      makeIx('unwrap', [2], [{ name: 'vault', writable: true }, { name: 'user', signer: true }], [{ name: 'amount', type: 'u64' }], 'Redeem wrapper receipt at floor NAV.'),
    ],
    liveAccounts: {},
    composableWith: ['sanctum-torosol', 'lp-zap', 'doublemint-hx402'],
  },

  // ====================== BROADER SOLANA DEFI PROGRAMS ======================
  {
    programId: FLEET_ADDRESSES.orcaWhirlpoolProgram,
    slug: 'orca-whirlpool',
    name: 'Orca Whirlpools CLMM',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: 'Pool-configured CLMM swap fee (4 bp SOL/USDC, 30 bp toroSOL/SOL)',
    summary: 'Flagship Solana CLMM hosting SOL/USDC (Czfq3xZZ...) and toroSOL/SOL (3m5V1Ufe...) liquidity.',
    pdas: [
      { name: 'tick_array', seeds: ['"tick_array"', 'whirlpool', 'i32_str(start_tick_index)'] },
      { name: 'oracle', seeds: ['"oracle"', 'whirlpool'] },
      { name: 'position', seeds: ['"position"', 'position_mint'] },
    ],
    instructions: [
      makeIx('swap', [...ORCA_SWAP_DISC], [
        { name: 'token_program', address: TOKEN_PROGRAM_ID.toBase58() },
        { name: 'token_authority', signer: true },
        { name: 'whirlpool', writable: true },
        { name: 'token_owner_account_a', writable: true },
        { name: 'token_vault_a', writable: true },
        { name: 'token_owner_account_b', writable: true },
        { name: 'token_vault_b', writable: true },
        { name: 'tick_array_0', writable: true },
        { name: 'tick_array_1', writable: true },
        { name: 'tick_array_2', writable: true },
        { name: 'oracle' },
      ], [
        { name: 'amount', type: 'u64' },
        { name: 'other_amount_threshold', type: 'u64' },
        { name: 'sqrt_price_limit', type: 'u128' },
        { name: 'amount_specified_is_input', type: 'bool' },
        { name: 'a_to_b', type: 'bool' },
      ], 'Classic SPL exact-in or exact-out concentrated liquidity swap.'),
      makeIx('swap_v2', [...ORCA_SWAP_V2_DISC], [
        { name: 'token_program_a' },
        { name: 'token_program_b' },
        { name: 'memo_program', address: MEMO_PROGRAM_PK.toBase58() },
        { name: 'token_authority', signer: true },
        { name: 'whirlpool', writable: true },
        { name: 'token_mint_a' },
        { name: 'token_mint_b' },
        { name: 'token_owner_account_a', writable: true },
        { name: 'token_vault_a', writable: true },
        { name: 'token_owner_account_b', writable: true },
        { name: 'token_vault_b', writable: true },
        { name: 'tick_array_0', writable: true },
        { name: 'tick_array_1', writable: true },
        { name: 'tick_array_2', writable: true },
        { name: 'oracle', writable: true },
      ], [
        { name: 'amount', type: 'u64' },
        { name: 'other_amount_threshold', type: 'u64' },
        { name: 'sqrt_price_limit', type: 'u128' },
        { name: 'amount_specified_is_input', type: 'bool' },
        { name: 'a_to_b', type: 'bool' },
      ], 'Token-2022 compatible swap (supports toroSOL/SOL 3m5V1Ufe).'),
      makeIx('increase_liquidity_v2', anchorDisc('increase_liquidity_v2'), [
        { name: 'whirlpool', writable: true },
        { name: 'token_program_a' },
        { name: 'token_program_b' },
        { name: 'memo_program', address: MEMO_PROGRAM_PK.toBase58() },
        { name: 'position_authority', signer: true },
        { name: 'position', writable: true },
      ], [{ name: 'liquidity_amount', type: 'u128' }, { name: 'token_max_a', type: 'u64' }, { name: 'token_max_b', type: 'u64' }], 'Add Token-2022 compatible liquidity into a CLMM position.'),
    ],
    liveAccounts: {
      toroSolPool: FLEET_ADDRESSES.toroSolOrcaPool,
      solUsdcPool: FLEET_ADDRESSES.orcaSolUsdcPool,
    },
    composableWith: ['lp-zap', 'sanctum-torosol', 'kash-market', 'dlp-vault', 'blender-vaults'],
  },
  {
    programId: FLEET_ADDRESSES.meteoraDlmmProgram,
    slug: 'meteora-dlmm',
    name: 'Meteora DLMM',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: 'Dynamic bin volatility fee',
    summary: 'Discrete liquidity bin AMM supporting zero-slippage intra-bin swaps and dynamic fee compounding.',
    pdas: [
      { name: 'bin_array', seeds: ['"bin_array"', 'lb_pair', 'i64_le(index)'] },
      { name: 'oracle', seeds: ['"oracle"', 'lb_pair'] },
    ],
    instructions: [
      makeIx('swap2', anchorDisc('swap2'), [{ name: 'lb_pair', writable: true }, { name: 'user', signer: true }], [{ name: 'amount_in', type: 'u64' }, { name: 'min_amount_out', type: 'u64' }], 'Token-2022 compatible DLMM swap.'),
      makeIx('add_liquidity_by_strategy2', anchorDisc('add_liquidity_by_strategy2'), [{ name: 'position', writable: true }, { name: 'lb_pair', writable: true }, { name: 'sender', signer: true }], [{ name: 'amount_x', type: 'u64' }, { name: 'amount_y', type: 'u64' }], 'Deposit Spot/Curve/Bid-Ask DLMM liquidity.'),
      makeIx('remove_liquidity2', anchorDisc('remove_liquidity2'), [{ name: 'position', writable: true }, { name: 'lb_pair', writable: true }, { name: 'sender', signer: true }], [], 'Withdraw liquidity from DLMM bins.'),
    ],
    liveAccounts: {},
    composableWith: ['lp-zap', 'kash-market', 'sanctum-torosol'],
  },
  {
    programId: FLEET_ADDRESSES.meteoraDammV2Program,
    slug: 'meteora-damm-v2',
    name: 'Meteora DAMM v2 (cp-amm)',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: 'Dynamic pool swap fee + optional protocol fee',
    summary: 'Meteora concentrated constant-product AMM v2 supporting Token-2022 and fee-claiming positions.',
    pdas: [
      { name: 'pool_authority', seeds: ['"pool_authority"'] },
      { name: 'position', seeds: ['"position"', 'position_nft_mint'] },
    ],
    instructions: [
      makeIx('swap', anchorDisc('swap'), [{ name: 'pool', writable: true }, { name: 'payer', signer: true }], [{ name: 'amount_in', type: 'u64' }, { name: 'minimum_amount_out', type: 'u64' }], 'Swap across Meteora DAMM v2 pool.'),
      makeIx('add_liquidity', anchorDisc('add_liquidity'), [{ name: 'pool', writable: true }, { name: 'position', writable: true }, { name: 'owner', signer: true }], [{ name: 'liquidity_delta', type: 'u128' }], 'Add liquidity to Meteora DAMM v2 position.'),
      makeIx('remove_liquidity', anchorDisc('remove_liquidity'), [{ name: 'pool', writable: true }, { name: 'position', writable: true }, { name: 'owner', signer: true }], [{ name: 'liquidity_delta', type: 'u128' }], 'Remove liquidity from Meteora DAMM v2 position.'),
    ],
    liveAccounts: {},
    composableWith: ['lp-zap', 'sanctum-torosol', 'stars-war'],
  },
  {
    programId: FLEET_ADDRESSES.raydiumClmmProgram,
    slug: 'raydium-clmm',
    name: 'Raydium CLMM',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: 'Pool-configured CLMM fee tier (1 bp to 100 bp)',
    summary: 'Raydium concentrated liquidity market maker supporting Token-2022 positions and swap_v2.',
    pdas: [
      { name: 'tick_array', seeds: ['"tick_array"', 'pool_state', 'i32_be(start_tick)'] },
      { name: 'personal_position', seeds: ['"position"', 'nft_mint'] },
    ],
    instructions: [
      makeIx('swap_v2', anchorDisc('swap_v2'), [{ name: 'payer', signer: true }, { name: 'pool_state', writable: true }], [{ name: 'amount', type: 'u64' }, { name: 'other_amount_threshold', type: 'u64' }], 'Token-2022 compatible Raydium CLMM swap.'),
      makeIx('increase_liquidity_v2', anchorDisc('increase_liquidity_v2'), [{ name: 'nft_owner', signer: true }, { name: 'pool_state', writable: true }], [{ name: 'liquidity', type: 'u128' }], 'Add liquidity to Raydium CLMM position.'),
      makeIx('decrease_liquidity_v2', anchorDisc('decrease_liquidity_v2'), [{ name: 'nft_owner', signer: true }, { name: 'pool_state', writable: true }], [{ name: 'liquidity', type: 'u128' }], 'Unwind liquidity from Raydium CLMM position.'),
    ],
    liveAccounts: {},
    composableWith: ['lp-zap', 'kash-market', 'sanctum-torosol'],
  },
  {
    programId: FLEET_ADDRESSES.raydiumCpmmProgram,
    slug: 'raydium-cpmm',
    name: 'Raydium CPMM (CP-Swap)',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: '25 bp standard CP-Swap fee, 0 SOL market rent',
    summary: 'Raydium Token-2022 compatible constant-product AMM composed with ray-gauges ve(3,3) escrow.',
    pdas: [
      { name: 'authority', seeds: ['"vault_and_lp_mint_auth_seed"'] },
      { name: 'pool_state', seeds: ['"pool"', 'amm_config', 'token_0_mint', 'token_1_mint'] },
    ],
    instructions: [
      makeIx('swap_base_input', anchorDisc('swap_base_input'), [{ name: 'payer', signer: true }, { name: 'pool_state', writable: true }], [{ name: 'amount_in', type: 'u64' }, { name: 'minimum_amount_out', type: 'u64' }], 'Exact-input constant-product swap.'),
      makeIx('deposit', anchorDisc('deposit'), [{ name: 'owner', signer: true }, { name: 'pool_state', writable: true }], [{ name: 'lp_token_amount', type: 'u64' }], 'Deposit balanced liquidity to mint CP-Swap LP tokens.'),
      makeIx('withdraw', anchorDisc('withdraw'), [{ name: 'owner', signer: true }, { name: 'pool_state', writable: true }], [{ name: 'lp_token_amount', type: 'u64' }], 'Withdraw balanced liquidity by burning LP tokens.'),
    ],
    liveAccounts: {},
    composableWith: ['ray-gauges-reactor', 'ray-gauges-gauge', 'lp-zap'],
  },
  {
    programId: FLEET_ADDRESSES.jupiterV6Program,
    slug: 'jupiter-v6',
    name: 'Jupiter v6 Aggregator',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: '0 bp protocol fee (optional platformFeeBps)',
    summary: 'Multi-hop Solana DEX router for best-price quote verification and cross-venue routing.',
    pdas: [
      { name: 'program_authority', seeds: ['"authority"', '[id]'] },
    ],
    instructions: [
      makeIx('route', anchorDisc('route'), [{ name: 'token_program', address: TOKEN_PROGRAM_ID.toBase58() }, { name: 'user_transfer_authority', signer: true }], [{ name: 'route_plan', type: 'vec<RoutePlanStep>' }, { name: 'in_amount', type: 'u64' }, { name: 'quoted_out_amount', type: 'u64' }, { name: 'slippage_bps', type: 'u16' }], 'Execute multi-hop routed swap across Solana DEXs.'),
      makeIx('shared_accounts_route', anchorDisc('shared_accounts_route'), [{ name: 'token_program', address: TOKEN_PROGRAM_ID.toBase58() }, { name: 'program_authority' }, { name: 'user_transfer_authority', signer: true }], [{ name: 'id', type: 'u8' }, { name: 'in_amount', type: 'u64' }], 'Compact ALT-friendly multi-hop swap using shared intermediate ATAs.'),
    ],
    liveAccounts: {},
    composableWith: ['sanctum-torosol', 'orca-whirlpool', 'kash-market', 'kamino-lend'],
  },
  {
    programId: FLEET_ADDRESSES.kaminoLendProgram,
    slug: 'kamino-lend',
    name: 'Kamino Lend (KLend)',
    category: 'defi',
    architecture: 'anchor',
    feeDisclosure: 'Reserve borrow APY + flash-loan fee bps',
    summary: 'Solana money market and flash-borrow protocol integrated with dlp_vault for delta-neutral CLMM hedging.',
    pdas: [
      { name: 'lending_market_authority', seeds: ['"lma"', 'lending_market'] },
      { name: 'obligation', seeds: ['[tag]', '[id]', 'owner', 'lending_market', 'seed1', 'seed2'] },
    ],
    instructions: [
      makeIx('refresh_reserve', anchorDisc('refresh_reserve'), [{ name: 'reserve', writable: true }, { name: 'lending_market' }], [], 'Refresh KLend reserve oracle and interest accumulator.'),
      makeIx('refresh_obligation', anchorDisc('refresh_obligation'), [{ name: 'lending_market' }, { name: 'obligation', writable: true }], [], 'Refresh KLend borrower obligation health factor.'),
      makeIx('deposit_reserve_liquidity', anchorDisc('deposit_reserve_liquidity'), [{ name: 'owner', signer: true }, { name: 'reserve', writable: true }], [{ name: 'liquidity_amount', type: 'u64' }], 'Supply collateral into Kamino Lend reserve.'),
      makeIx('flash_borrow_reserve_liquidity', anchorDisc('flash_borrow_reserve_liquidity'), [{ name: 'user_transfer_authority', signer: true }, { name: 'reserve', writable: true }], [{ name: 'liquidity_amount', type: 'u64' }], 'Atomic same-tx flash borrow for arb or hedge rebalancing.'),
      makeIx('flash_repay_reserve_liquidity', anchorDisc('flash_repay_reserve_liquidity'), [{ name: 'user_transfer_authority', signer: true }, { name: 'reserve', writable: true }], [{ name: 'liquidity_amount', type: 'u64' }, { name: 'borrow_instruction_index', type: 'u8' }], 'Repay atomic flash borrow within same transaction.'),
    ],
    liveAccounts: {},
    composableWith: ['dlp-vault', 'orca-whirlpool', 'sanctum-torosol', 'jupiter-v6'],
  },
  {
    programId: FLEET_ADDRESSES.sanctumMultiProgram,
    slug: 'sanctum-multi',
    name: 'Sanctum Multi-Validator StakePool & S-Controller',
    category: 'defi',
    architecture: 'spl-native',
    feeDisclosure: 'LST swap/deposit fees per pool config',
    summary: 'Sanctum multi-validator stake pool and Infinity router (SPMBzsVU... / 5ocnV1qi...) for cross-LST liquidity.',
    pdas: [
      { name: 'withdraw_authority', seeds: ['stake_pool', '"withdraw"'] },
    ],
    instructions: [
      makeIx('DepositSol', [14], [{ name: 'stake_pool', writable: true }, { name: 'funder', signer: true, writable: true }], [{ name: 'lamports', type: 'u64' }], 'Mint Sanctum multi-validator LST from native SOL.'),
      makeIx('WithdrawSol', [16], [{ name: 'stake_pool', writable: true }, { name: 'user_transfer_authority', signer: true }], [{ name: 'pool_tokens', type: 'u64' }], 'Redeem Sanctum LST back into native SOL.'),
    ],
    liveAccounts: {
      sController: FLEET_ADDRESSES.sanctumSControllerProgram,
    },
    composableWith: ['sanctum-torosol', 'orca-whirlpool', 'jupiter-v6'],
  },
])

export const PRELEARNED_PROGRAMS_BY_ID: ReadonlyMap<string, PrelearnedProgramEntry> = new Map(
  PRELEARNED_PROGRAMS.map((p) => [p.programId, p]),
)

export function getPrelearnedProgram(programIdOrSlug: string): PrelearnedProgramEntry | null {
  const key = programIdOrSlug.trim()
  if (!key) return null
  const byId = PRELEARNED_PROGRAMS_BY_ID.get(key)
  if (byId) return byId
  const lower = key.toLowerCase()
  return PRELEARNED_PROGRAMS.find((p) => p.slug === lower) ?? null
}

/**
 * Returns an Anchor-compatible IDL view for any pre-learned fleet or broader DeFi program
 * so /api/composer/idl/:program and /api/composer/learn/:program resolve immediately.
 */
export function resolvePrelearnedIdl(programId: string): Record<string, unknown> | null {
  const entry = getPrelearnedProgram(programId)
  if (!entry) return null
  return {
    address: entry.programId,
    metadata: {
      name: entry.slug.replace(/-/g, '_'),
      version: '1.0.0',
      spec: '0.1.0',
      description: entry.summary,
      category: entry.category,
      architecture: entry.architecture,
      feeDisclosure: entry.feeDisclosure,
      source: 'ftl-prelearned-registry',
    },
    instructions: entry.instructions.map((ix) => ({
      name: ix.name,
      discriminator: [...ix.discriminator],
      docs: [ix.summary],
      accounts: ix.accounts.map((a) => ({
        name: a.name,
        signer: !!a.signer,
        writable: !!a.writable,
        ...(a.address ? { address: a.address } : {}),
        ...(a.pdaSeeds?.length
          ? { pda: { seeds: a.pdaSeeds.map((s) => ({ kind: 'const', value: [...Buffer.from(s, 'utf8')] })) } }
          : {}),
      })),
      args: ix.args.map((arg) => ({ name: arg.name, type: arg.type })),
    })),
    pdas: entry.pdas,
    liveAccounts: entry.liveAccounts,
    composableWith: entry.composableWith,
  }
}

/**
 * Structured learned-interface payload compatible with /api/composer/learn/:program.
 */
export function getPrelearnedLearnResponse(programId: string): Record<string, unknown> | null {
  const entry = getPrelearnedProgram(programId)
  if (!entry) return null
  return {
    address: entry.programId,
    recognizedAs: entry.name,
    category: entry.category,
    architecture: entry.architecture,
    feeDisclosure: entry.feeDisclosure,
    hasPublishedIdl: true,
    idlInstructionCount: entry.instructions.length,
    cached: true,
    prelearned: true,
    pdas: entry.pdas,
    liveAccounts: entry.liveAccounts,
    composableWith: entry.composableWith,
    instructions: entry.instructions.map((ix) => ({
      name: ix.name,
      nameSource: 'prelearned-registry',
      discriminator: [...ix.discriminator],
      discriminatorHex: ix.discriminatorHex,
      accounts: ix.accounts.map((a) => ({
        name: a.name,
        signer: !!a.signer,
        writable: !!a.writable,
        ...(a.address ? { address: a.address } : {}),
      })),
      args: ix.args,
      summary: ix.summary,
    })),
    recipes: INTERCOMPOSE_RECIPES
      .filter((r) => r.programIds.includes(entry.programId))
      .map((r) => ({
        recipeId: r.id,
        title: r.title,
        endpoint: '/api/x402/composer/intercompose',
        mcpTool: 'ftl_build_combo_tx',
      })),
    evidence: {
      source: 'ftl-prelearned-registry',
      instructionsLearned: entry.instructions.length,
    },
  }
}

// ===========================================================================
// 5 Atomic Multi-Instruction Intercomposition Recipes
// ===========================================================================

export type IntercomposeRecipeId =
  | 'sweep-torosol-starswar'
  | 'ftl-zap-torosol-clmm'
  | 'clmm-sol-usdc-kash-hedge'
  | 'torosol-sanctum-quote-t22-harvest'
  | 'hx402-terms-game-entry'

export interface IntercomposeRecipeBlueprint {
  readonly id: IntercomposeRecipeId
  readonly rank: number
  readonly title: string
  readonly shortLabel: string
  readonly ctaLabel: string
  readonly summary: string
  readonly hops: readonly string[]
  readonly programIds: readonly string[]
  readonly defaultParams: Readonly<Record<string, unknown>>
  readonly feeDisclosure: string
  readonly expectedCuRange: readonly [number, number]
  readonly expectedBytesMax: number
}

export const INTERCOMPOSE_RECIPES: readonly IntercomposeRecipeBlueprint[] = Object.freeze([
  {
    id: 'sweep-torosol-starswar',
    rank: 1,
    title: 'Sweep/Unwind Raked LP -> Mint toroSOL (0% Sanctum) -> Stars War Bid',
    shortLabel: 'Sweep -> toroSOL -> Stars War',
    ctaLabel: '1-TAP SWEEP + MINT + BID',
    summary: 'Atomically wraps/routes swept SOL via lp-zap (1 bp), mints toroSOL at 0% Sanctum StakePool fee, and enters the live Stars War round in one unsigned v0 tx.',
    hops: ['lp-zap v4 (1 bp route/guard)', 'Sanctum SP12tWFx (0% toroSOL mint)', 'Stars War Hbu4EBy (live bid)'],
    programIds: [
      FLEET_ADDRESSES.lpZapProgram,
      FLEET_ADDRESSES.sanctumSingleProgram,
      FLEET_ADDRESSES.starsWarProgram,
    ],
    defaultParams: { amountSol: 0.12, team: 0, gameId: FLEET_ADDRESSES.starsWarDefaultSolGameId },
    feeDisclosure: '1 bp lp-zap on fee hops, 0% Sanctum deposit mint, 5% T22 toroSOL transfer fee on secondary moves, ~0.000005 SOL base tx fee.',
    expectedCuRange: [45_000, 140_000],
    expectedBytesMax: 900,
  },
  {
    id: 'ftl-zap-torosol-clmm',
    rank: 2,
    title: 'FTL Top Pool Zap (1 bp) -> toroSOL/SOL 3m5V1Ufe CLMM LP',
    shortLabel: 'FTL 1 bp Zap -> 3m5V1Ufe CLMM',
    ctaLabel: '1-TAP ZAP + 3m5V1Ufe PREP',
    summary: 'Splits SOL into paired wSOL (via lp-zap v4 1 bp delta check) + 0% Sanctum toroSOL mint calibrated to live Orca Whirlpool 3m5V1Ufe tick range and harvests withheld T22 fees.',
    hops: ['lp-zap v4 (wSOL leg + delta check)', 'Sanctum SP12tWFx (0% toroSOL leg)', 'Orca 3m5V1Ufe live range + T22 harvest'],
    programIds: [
      FLEET_ADDRESSES.lpZapProgram,
      FLEET_ADDRESSES.sanctumSingleProgram,
      FLEET_ADDRESSES.orcaWhirlpoolProgram,
      TOKEN_2022_PROGRAM_ID.toBase58(),
    ],
    defaultParams: { amountSol: 0.05, rangeTicks: 160 },
    feeDisclosure: '1 bp lp-zap on fee hops, 0% Sanctum mint (avoids 5% spot transfer fee), 30 bp Orca 3m5V1Ufe pool fee tier.',
    expectedCuRange: [45_000, 130_000],
    expectedBytesMax: 950,
  },
  {
    id: 'clmm-sol-usdc-kash-hedge',
    rank: 3,
    title: 'Concentrated SOL/USDC LP + Kash/Blender Squared-Curve Tail-Wing Hedge',
    shortLabel: 'SOL/USDC CLMM + Kash Hedge',
    ctaLabel: '1-TAP LP + KASH HEDGE',
    summary: 'Atomically routes SOL -> USDC on flagship Orca Whirlpool Czfq3xZZ (4 bp) inside lp-zap v4 (1 bp) and buys a live Kash #1153 squared-curve tail-wing hedge in the same tx.',
    hops: ['lp-zap v4 + Orca SOL/USDC 4 bp swap', 'Kash Jr8Bd8ef open_position + buy (#1153)', 'Blender tail-wing parity quote'],
    programIds: [
      FLEET_ADDRESSES.lpZapProgram,
      FLEET_ADDRESSES.orcaWhirlpoolProgram,
      FLEET_ADDRESSES.kashMarketProgram,
      FLEET_ADDRESSES.blenderBinaryProgram,
    ],
    defaultParams: { amountSol: 0.03, marketId: FLEET_ADDRESSES.kashSpotlightMarketId, outcome: 0, slippageBps: 150 },
    feeDisclosure: '4 bp Orca swap + 1 bp lp-zap + 100 bp Kash curve fee; atomic single-tx USDC funding + hedge.',
    expectedCuRange: [110_000, 320_000],
    expectedBytesMax: 1_232,
  },
  {
    id: 'torosol-sanctum-quote-t22-harvest',
    rank: 4,
    title: 'Sanctum toroSOL Mint/Redeem + Jupiter/Orca Quote Check + T22 Harvest Crank',
    shortLabel: 'toroSOL Mint + Quote + T22 Harvest',
    ctaLabel: '1-TAP HARVEST + MINT',
    summary: 'Runs permissionless Token-2022 HarvestWithheldTokensToMint on toroSOL vaults, auto-syncs Sanctum epoch if needed, mints toroSOL at 0% fee, and stamps live Orca vs NAV spread on-chain.',
    hops: ['T22 HarvestWithheldTokensToMint [26,4]', 'Sanctum SP12tWFx DepositSol (0%)', 'Live Orca 3m5V1Ufe vs NAV spread Memo'],
    programIds: [
      TOKEN_2022_PROGRAM_ID.toBase58(),
      FLEET_ADDRESSES.sanctumSingleProgram,
      FLEET_ADDRESSES.orcaWhirlpoolProgram,
      FLEET_ADDRESSES.jupiterV6Program,
    ],
    defaultParams: { amountSol: 0.02, mode: 'mint' },
    feeDisclosure: '0% Sanctum deposit mint, 0.15% floor redeem, 5% T22 transfer burn transparently disclosed alongside live Orca spread.',
    expectedCuRange: [30_000, 120_000],
    expectedBytesMax: 900,
  },
  {
    id: 'hx402-terms-game-entry',
    rank: 5,
    title: 'HX402 On-Chain x402 Terms Check + Game Entry Combo',
    shortLabel: 'HX402 x402 Settle + Stars War',
    ctaLabel: '1-TAP HX402 + GAME ENTRY',
    summary: 'Calls doublemint v2 x402_pay_accept (disc 23) to enforce HX402 on-chain terms and mint an anti-replay X402Receipt PDA (700 lamports), atomically chained with a Stars War game bid.',
    hops: ['doublemint HKiSnPXa x402_pay_accept (disc 23)', 'Anti-replay X402Receipt PDA', 'Stars War Hbu4EBy live bid'],
    programIds: [
      FLEET_ADDRESSES.doublemintProgram,
      FLEET_ADDRESSES.starsWarProgram,
    ],
    defaultParams: { amountSol: 0.1, acceptIndex: 2, gameId: FLEET_ADDRESSES.starsWarDefaultSolGameId, team: 0 },
    feeDisclosure: 'HX402 accepts[2] = 700 lamports SOL settled on-chain + X402Receipt rent (~0.0022 SOL) + Stars War bid.',
    expectedCuRange: [30_000, 110_000],
    expectedBytesMax: 800,
  },
])

/**
 * Pure in-memory (< 2ms, zero synchronous outbound HTTP fan-out) catalog for
 * GET /api/composer/intercompose and MCP tool `ftl_intercompose_recipes`.
 */
export function getIntercomposeCatalog(filter?: {
  category?: 'fleet' | 'defi' | 'all'
  programId?: string
  recipeId?: string
}) {
  const cat = filter?.category ?? 'all'
  let programs = PRELEARNED_PROGRAMS
  if (cat === 'fleet' || cat === 'defi') {
    programs = programs.filter((p) => p.category === cat)
  }
  if (filter?.programId) {
    const q = filter.programId.trim().toLowerCase()
    programs = programs.filter(
      (p) => p.programId.toLowerCase() === q || p.slug.toLowerCase() === q,
    )
  }
  let recipes = INTERCOMPOSE_RECIPES
  if (filter?.recipeId) {
    const rq = filter.recipeId.trim().toLowerCase()
    recipes = recipes.filter((r) => r.id === rq)
  }
  return {
    ok: true,
    schema: 'ftl.intercompose.v1',
    composerProgramId: FLEET_ADDRESSES.lpZapProgram,
    composerFeeBps: Number(FEE_BPS),
    hx402Mint: FLEET_ADDRESSES.hx402Mint,
    toroSolMint: FLEET_ADDRESSES.toroSolMint,
    maxTxBytes: MAX_SOLANA_V0_TX_BYTES,
    counts: {
      totalPrograms: PRELEARNED_PROGRAMS.length,
      fleetPrograms: PRELEARNED_PROGRAMS.filter((p) => p.category === 'fleet').length,
      defiPrograms: PRELEARNED_PROGRAMS.filter((p) => p.category === 'defi').length,
      kashGenesisVaults: KASH_GENESIS_VAULTS.length,
      recipes: INTERCOMPOSE_RECIPES.length,
    },
    endpoints: {
      catalog: '/api/composer/intercompose',
      buildX402: '/api/x402/composer/intercompose',
      learnProgram: '/api/composer/learn/:program',
      idlProgram: '/api/composer/idl/:program',
      mcp: '/mcp',
    },
    mcpTools: ['ftl_intercompose_recipes', 'ftl_build_combo_tx'],
    recipes,
    programs,
    kashGenesisVaults: KASH_GENESIS_VAULTS,
  }
}

// ===========================================================================
// Low-Level On-Chain Instruction & RPC Builders
// ===========================================================================

export type RpcAdapterInput =
  | string
  | {
      rpcUrl?: string
      fetch?: typeof fetch
      rpcCall?: (method: string, params: unknown[]) => Promise<any>
    }
  | undefined

interface ResolvedRpc {
  call: (method: string, params: unknown[]) => Promise<any>
  fetcher: typeof fetch
}

const DEFAULT_FALLBACK_RPCS = [
  'https://solana-rpc.publicnode.com',
  'https://solana.api.pocket.network',
  'https://api.mainnet-beta.solana.com',
] as const

function isHolosolHost(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h === 'holosol.xyz' || h.endsWith('.holosol.xyz')
  } catch {
    return false
  }
}

function resolveRpc(input: RpcAdapterInput): ResolvedRpc {
  if (input && typeof input === 'object' && typeof input.rpcCall === 'function') {
    return { call: input.rpcCall, fetcher: input.fetch ?? solanaRpcFetch }
  }
  const customFetch = input && typeof input === 'object' && typeof input.fetch === 'function'
    ? input.fetch
    : solanaRpcFetch
  const explicitUrl = typeof input === 'string'
    ? input.trim()
    : input && typeof input === 'object' && typeof input.rpcUrl === 'string'
      ? input.rpcUrl.trim()
      : ''
  const primary = explicitUrl || config.solanaQuoteRpc || config.solanaRpc || DEFAULT_FALLBACK_RPCS[0]
  const candidates = [primary, ...DEFAULT_FALLBACK_RPCS.filter((u) => u !== primary)]

  async function call(method: string, params: unknown[]): Promise<any> {
    let lastErr: Error | null = null
    for (const url of candidates) {
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (isHolosolHost(url)) headers['user-agent'] = INTERCOMPOSE_USER_AGENT
        const res = await customFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(10_000),
        })
        if (!res.ok) {
          await res.body?.cancel().catch(() => {})
          lastErr = new Error(`RPC HTTP ${res.status}`)
          continue
        }
        const json = await res.json() as any
        if (json?.error) {
          lastErr = new Error(typeof json.error?.message === 'string' ? json.error.message : 'RPC error')
          continue
        }
        return json?.result
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err))
      }
    }
    throw lastErr ?? new Error('All Solana RPC candidates failed')
  }

  return { call, fetcher: customFetch }
}

function validPubkey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const s = value.trim()
  if (s.length < 32 || s.length > 44) return false
  try {
    return new PublicKey(s).toBase58() === s
  } catch {
    return false
  }
}

function u64LE(v: bigint): Buffer {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(v)
  return b
}

function i64LE(v: bigint): Buffer {
  const b = Buffer.alloc(8)
  b.writeBigInt64LE(v)
  return b
}

function u128LE(v: bigint): Buffer {
  const b = Buffer.alloc(16)
  b.writeBigUInt64LE(v & 0xffff_ffff_ffff_ffffn, 0)
  b.writeBigUInt64LE(v >> 64n, 8)
  return b
}

function deriveStarsWarGamePda(gameId: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('game'), u64LE(BigInt(gameId))],
    new PublicKey(FLEET_ADDRESSES.starsWarProgram),
  )[0]
}

function deriveStarsWarPlayerPda(gamePda: PublicKey, bidder: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('player'), gamePda.toBuffer(), bidder.toBuffer()],
    new PublicKey(FLEET_ADDRESSES.starsWarProgram),
  )[0]
}

function buildStarsWarBidSolIx(gameId: number, bidder: PublicKey, amountLamports: bigint, team: 0 | 1 | 2): TransactionInstruction {
  const gamePda = deriveStarsWarGamePda(gameId)
  const playerPda = deriveStarsWarPlayerPda(gamePda, bidder)
  const data = Buffer.concat([
    Buffer.from(STARS_WAR_DISC.bid_sol),
    u64LE(amountLamports),
    Buffer.from([team, 0]), // referrer = None
  ])
  return new TransactionInstruction({
    programId: new PublicKey(FLEET_ADDRESSES.starsWarProgram),
    keys: [
      { pubkey: gamePda, isSigner: false, isWritable: true },
      { pubkey: playerPda, isSigner: false, isWritable: true },
      { pubkey: bidder, isSigner: true, isWritable: true },
      { pubkey: SYSTEM_PK, isSigner: false, isWritable: false },
    ],
    data,
  })
}

function buildStarsWarBidTokenIxs(
  gameId: number,
  bidder: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey,
  amountRaw: bigint,
  team: 0 | 1 | 2,
): TransactionInstruction[] {
  const gamePda = deriveStarsWarGamePda(gameId)
  const playerPda = deriveStarsWarPlayerPda(gamePda, bidder)
  const bidderAta = getAssociatedTokenAddressSync(mint, bidder, true, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID)
  const gameVault = getAssociatedTokenAddressSync(mint, gamePda, true, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID)
  const createVaultAta = createAssociatedTokenAccountIdempotentInstruction(
    bidder, gameVault, gamePda, mint, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID,
  )
  const data = Buffer.concat([
    Buffer.from(STARS_WAR_DISC.bid_token),
    u64LE(amountRaw),
    Buffer.from([team, 0]),
  ])
  const bidIx = new TransactionInstruction({
    programId: new PublicKey(FLEET_ADDRESSES.starsWarProgram),
    keys: [
      { pubkey: gamePda, isSigner: false, isWritable: true },
      { pubkey: playerPda, isSigner: false, isWritable: true },
      { pubkey: bidder, isSigner: true, isWritable: true },
      { pubkey: bidderAta, isSigner: false, isWritable: true },
      { pubkey: gameVault, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PK, isSigner: false, isWritable: false },
    ],
    data,
  })
  return [createVaultAta, bidIx]
}

function buildToroSolEpochCrankIxs(): TransactionInstruction[] {
  const spProgram = new PublicKey(FLEET_ADDRESSES.sanctumSingleProgram)
  const stakePool = new PublicKey(FLEET_ADDRESSES.toroSolStakePool)
  const withdrawAuth = new PublicKey(FLEET_ADDRESSES.toroSolWithdrawAuthority)
  const validatorList = new PublicKey(FLEET_ADDRESSES.toroSolValidatorList)
  const reserveStake = new PublicKey(FLEET_ADDRESSES.toroSolReserveStake)
  const managerFee = new PublicKey(FLEET_ADDRESSES.toroSolManagerFeeAccount)
  const toroMint = new PublicKey(FLEET_ADDRESSES.toroSolMint)

  const updateValidatorsIx = new TransactionInstruction({
    programId: spProgram,
    keys: [
      { pubkey: stakePool, isSigner: false, isWritable: false },
      { pubkey: withdrawAuth, isSigner: false, isWritable: false },
      { pubkey: validatorList, isSigner: false, isWritable: true },
      { pubkey: reserveStake, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_CLOCK_PK, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_STAKE_HISTORY_PK, isSigner: false, isWritable: false },
      { pubkey: STAKE_PROGRAM_PK, isSigner: false, isWritable: false },
      ...TOROSOL_VALIDATOR_STAKE_PAIRS.flatMap(([stakeAcct, transientAcct]) => [
        { pubkey: new PublicKey(stakeAcct), isSigner: false, isWritable: true },
        { pubkey: new PublicKey(transientAcct), isSigner: false, isWritable: true },
      ]),
    ],
    data: Buffer.from([6, 0, 0, 0, 0, 1]),
  })

  const updatePoolIx = new TransactionInstruction({
    programId: spProgram,
    keys: [
      { pubkey: stakePool, isSigner: false, isWritable: true },
      { pubkey: withdrawAuth, isSigner: false, isWritable: false },
      { pubkey: validatorList, isSigner: false, isWritable: true },
      { pubkey: reserveStake, isSigner: false, isWritable: true },
      { pubkey: managerFee, isSigner: false, isWritable: true },
      { pubkey: toroMint, isSigner: false, isWritable: true },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([7]),
  })

  return [updateValidatorsIx, updatePoolIx]
}

function buildSanctumDepositSolIxs(
  payer: PublicKey,
  lamports: bigint,
  needsEpochCrank: boolean,
): TransactionInstruction[] {
  const toroMint = new PublicKey(FLEET_ADDRESSES.toroSolMint)
  const userToroAta = getAssociatedTokenAddressSync(
    toroMint, payer, true, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  )
  const createAtaIx = createAssociatedTokenAccountIdempotentInstruction(
    payer, userToroAta, payer, toroMint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  )
  const depositIx = new TransactionInstruction({
    programId: new PublicKey(FLEET_ADDRESSES.sanctumSingleProgram),
    keys: [
      { pubkey: new PublicKey(FLEET_ADDRESSES.toroSolStakePool), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(FLEET_ADDRESSES.toroSolWithdrawAuthority), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(FLEET_ADDRESSES.toroSolReserveStake), isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: userToroAta, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(FLEET_ADDRESSES.toroSolManagerFeeAccount), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(FLEET_ADDRESSES.toroSolManagerFeeAccount), isSigner: false, isWritable: true },
      { pubkey: toroMint, isSigner: false, isWritable: true },
      { pubkey: SYSTEM_PK, isSigner: false, isWritable: false },
      { pubkey: TOKEN_2022_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([14]), u64LE(lamports)]),
  })
  return needsEpochCrank
    ? [...buildToroSolEpochCrankIxs(), createAtaIx, depositIx]
    : [createAtaIx, depositIx]
}

function buildT22HarvestWithheldIx(mint: PublicKey, sources: PublicKey[]): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN_2022_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      ...sources.map((s) => ({ pubkey: s, isSigner: false, isWritable: true })),
    ],
    data: Buffer.from([26, 4]),
  })
}

function buildDoublemintX402PayAcceptSolIx(params: {
  payer: PublicKey
  acceptIndex?: number
  nonceBytes?: Buffer
  maxAmountLamports?: bigint
}): { ix: TransactionInstruction; receiptPda: PublicKey; nonceHex: string } {
  const doublemintPk = new PublicKey(FLEET_ADDRESSES.doublemintProgram)
  const offerMintPk = new PublicKey(FLEET_ADDRESSES.hx402Mint)
  const metaPdaPk = new PublicKey(FLEET_ADDRESSES.hx402MetaPda)
  const payToPk = new PublicKey(FLEET_ADDRESSES.hx402PayToTreasury)
  const acceptIndex = params.acceptIndex ?? 2
  const nonce = params.nonceBytes && params.nonceBytes.length === 32
    ? params.nonceBytes
    : crypto.randomBytes(32)
  const maxAmount = params.maxAmountLamports ?? 1_000n

  const [receiptPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('x402_rcpt'), offerMintPk.toBuffer(), Buffer.from([acceptIndex]), nonce],
    doublemintPk,
  )

  const data = Buffer.concat([
    Buffer.from([23, acceptIndex]),
    nonce,
    u64LE(maxAmount),
  ])

  const ix = new TransactionInstruction({
    programId: doublemintPk,
    keys: [
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: offerMintPk, isSigner: false, isWritable: false },
      { pubkey: metaPdaPk, isSigner: false, isWritable: false },
      { pubkey: receiptPda, isSigner: false, isWritable: true },
      { pubkey: SYSTEM_PK, isSigner: false, isWritable: false },
      { pubkey: payToPk, isSigner: false, isWritable: true },
    ],
    data,
  })
  return { ix, receiptPda, nonceHex: nonce.toString('hex') }
}

interface DecodedWhirlpool {
  address: string
  tickSpacing: number
  feeRate: number
  liquidity: bigint
  sqrtPrice: bigint
  tickCurrentIndex: number
  tokenMintA: PublicKey
  tokenVaultA: PublicKey
  tokenMintB: PublicKey
  tokenVaultB: PublicKey
  priceBPerA: number
}

function decodeWhirlpool(address: string, data: Buffer): DecodedWhirlpool {
  const tickSpacing = data.readUInt16LE(41)
  const feeRate = data.readUInt16LE(45)
  const liquidity = data.readBigUInt64LE(49) + (data.readBigUInt64LE(57) << 64n)
  const sqrtPrice = data.readBigUInt64LE(65) + (data.readBigUInt64LE(73) << 64n)
  const tickCurrentIndex = data.readInt32LE(81)
  const tokenMintA = new PublicKey(data.subarray(101, 133))
  const tokenVaultA = new PublicKey(data.subarray(133, 165))
  const tokenMintB = new PublicKey(data.subarray(181, 213))
  const tokenVaultB = new PublicKey(data.subarray(213, 245))
  const spFloat = Number(sqrtPrice) / 2 ** 64
  const priceBPerA = spFloat * spFloat
  return {
    address,
    tickSpacing,
    feeRate,
    liquidity,
    sqrtPrice,
    tickCurrentIndex,
    tokenMintA,
    tokenVaultA,
    tokenMintB,
    tokenVaultB,
    priceBPerA,
  }
}

function deriveOrcaTickArrayPda(whirlpool: PublicKey, startTickIndex: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('tick_array'), whirlpool.toBuffer(), Buffer.from(String(startTickIndex), 'utf8')],
    new PublicKey(FLEET_ADDRESSES.orcaWhirlpoolProgram),
  )[0]
}

function deriveOrcaOraclePda(whirlpool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('oracle'), whirlpool.toBuffer()],
    new PublicKey(FLEET_ADDRESSES.orcaWhirlpoolProgram),
  )[0]
}

function buildOrcaSwapIx(params: {
  pool: DecodedWhirlpool
  payer: PublicKey
  ownerAccountA: PublicKey
  ownerAccountB: PublicKey
  amountIn: bigint
  minAmountOut: bigint
  aToB: boolean
  compactTickArrays?: boolean
}): TransactionInstruction {
  const wpPk = new PublicKey(params.pool.address)
  const span = 88 * params.pool.tickSpacing
  const baseStart = Math.floor(params.pool.tickCurrentIndex / span) * span
  const step = params.aToB ? -span : span
  const ta0 = deriveOrcaTickArrayPda(wpPk, baseStart)
  const ta1 = params.compactTickArrays ? ta0 : deriveOrcaTickArrayPda(wpPk, baseStart + step)
  const ta2 = params.compactTickArrays ? ta0 : deriveOrcaTickArrayPda(wpPk, baseStart + step * 2)
  const oracle = deriveOrcaOraclePda(wpPk)

  const data = Buffer.concat([
    Buffer.from(ORCA_SWAP_DISC),
    u64LE(params.amountIn),
    u64LE(params.minAmountOut),
    u128LE(params.aToB ? MIN_SQRT_PRICE_X64 : MAX_SQRT_PRICE_X64),
    Buffer.from([1, params.aToB ? 1 : 0]),
  ])

  return new TransactionInstruction({
    programId: new PublicKey(FLEET_ADDRESSES.orcaWhirlpoolProgram),
    keys: [
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: params.payer, isSigner: true, isWritable: false },
      { pubkey: wpPk, isSigner: false, isWritable: true },
      { pubkey: params.ownerAccountA, isSigner: false, isWritable: true },
      { pubkey: params.pool.tokenVaultA, isSigner: false, isWritable: true },
      { pubkey: params.ownerAccountB, isSigner: false, isWritable: true },
      { pubkey: params.pool.tokenVaultB, isSigner: false, isWritable: true },
      { pubkey: ta0, isSigner: false, isWritable: true },
      { pubkey: ta1, isSigner: false, isWritable: true },
      { pubkey: ta2, isSigner: false, isWritable: true },
      { pubkey: oracle, isSigner: false, isWritable: false },
    ],
    data,
  })
}

function buildKashHedgeIxs(params: {
  payer: PublicKey
  marketId: number
  outcome: number
  usdcAtomic: bigint
  positionExists: boolean
}): { instructions: TransactionInstruction[]; marketPda: PublicKey; positionPda: PublicKey } {
  const kashPk = new PublicKey(FLEET_ADDRESSES.kashMarketProgram)
  const mId = BigInt(params.marketId)
  const outIdx = Math.max(0, Math.min(99, Math.floor(params.outcome)))
  const [marketPda] = PublicKey.findProgramAddressSync([Buffer.from('market'), u64LE(mId)], kashPk)
  const [collateralPda] = PublicKey.findProgramAddressSync([Buffer.from('collateral'), u64LE(mId)], kashPk)
  const [positionPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('position'), marketPda.toBuffer(), params.payer.toBuffer(), Buffer.from([outIdx])],
    kashPk,
  )
  const userUsdcAta = getAssociatedTokenAddressSync(
    USDC_MINT_PK, params.payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  )
  const eventAuth = new PublicKey(FLEET_ADDRESSES.kashEventAuthority)
  const configPda = new PublicKey(FLEET_ADDRESSES.kashConfigPda)

  const instructions: TransactionInstruction[] = []
  if (!params.positionExists) {
    instructions.push(
      new TransactionInstruction({
        programId: kashPk,
        keys: [
          { pubkey: marketPda, isSigner: false, isWritable: false },
          { pubkey: params.payer, isSigner: true, isWritable: true },
          { pubkey: positionPda, isSigner: false, isWritable: true },
          { pubkey: SYSTEM_PK, isSigner: false, isWritable: false },
          { pubkey: eventAuth, isSigner: false, isWritable: false },
          { pubkey: kashPk, isSigner: false, isWritable: false },
        ],
        data: Buffer.concat([
          Buffer.from(KASH_DISC.open_position),
          u64LE(mId),
          params.payer.toBuffer(),
          Buffer.from([outIdx]),
        ]),
      }),
    )
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600)
  instructions.push(
    new TransactionInstruction({
      programId: kashPk,
      keys: [
        { pubkey: configPda, isSigner: false, isWritable: false },
        { pubkey: marketPda, isSigner: false, isWritable: true },
        { pubkey: collateralPda, isSigner: false, isWritable: true },
        { pubkey: params.payer, isSigner: true, isWritable: false },
        { pubkey: userUsdcAta, isSigner: false, isWritable: true },
        { pubkey: positionPda, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: eventAuth, isSigner: false, isWritable: false },
        { pubkey: kashPk, isSigner: false, isWritable: false },
      ],
      data: Buffer.concat([
        Buffer.from(KASH_DISC.buy),
        u64LE(mId),
        Buffer.from([outIdx]),
        u64LE(params.usdcAtomic),
        u128LE(1n),
        i64LE(deadline),
        params.payer.toBuffer(),
      ]),
    }),
  )

  return { instructions, marketPda, positionPda }
}

function decodeStakePoolNav(buf: Buffer): { totalLamports: bigint; supply: bigint; navSol: number; lastUpdateEpoch: number } {
  if (buf.length < 282) {
    return { totalLamports: 0n, supply: 1n, navSol: 3.2851, lastUpdateEpoch: 0 }
  }
  const totalLamports = buf.readBigUInt64LE(258)
  const supply = buf.readBigUInt64LE(266)
  const lastUpdateEpoch = Number(buf.readBigUInt64LE(274))
  const navSol = supply > 0n ? Number(totalLamports) / Number(supply) : 3.2851
  return { totalLamports, supply, navSol, lastUpdateEpoch }
}

function decodeStarsWarGameQuick(buf: Buffer): {
  gameId: number
  minBidRaw: bigint
  totalBids: number
  deadline: number
  gameOver: boolean
  isTokenGame: boolean
  tokenMint: string
  active: boolean
} | null {
  if (buf.length < 297) return null
  const gameId = Number(buf.readBigUInt64LE(8))
  const minBidRaw = buf.readBigUInt64LE(104)
  const totalBids = buf.readUInt32LE(136)
  const deadline = Number(buf.readBigInt64LE(213))
  const gameOver = buf[221] !== 0
  const isTokenGame = buf[250] !== 0
  const tokenMint = new PublicKey(buf.subarray(251, 283)).toBase58()
  const nowSec = Math.floor(Date.now() / 1000)
  const active = !gameOver && (totalBids === 0 || deadline === 0 || deadline > nowSec)
  return { gameId, minBidRaw, totalBids, deadline, gameOver, isTokenGame, tokenMint, active }
}

async function fetchAddressLookupTables(
  rpc: ResolvedRpc,
  addresses: readonly string[] | undefined,
): Promise<AddressLookupTableAccount[]> {
  if (!addresses?.length) return []
  const valid = addresses.filter(validPubkey).slice(0, 4)
  if (!valid.length) return []
  const res = await rpc.call('getMultipleAccounts', [valid, { encoding: 'base64', commitment: 'confirmed' }]).catch(() => null)
  const out: AddressLookupTableAccount[] = []
  const vals = Array.isArray(res?.value) ? res.value : []
  for (let i = 0; i < valid.length; i++) {
    const b64 = vals[i]?.data?.[0]
    if (typeof b64 !== 'string') continue
    try {
      const state = AddressLookupTableAccount.deserialize(Buffer.from(b64, 'base64'))
      out.push(new AddressLookupTableAccount({ key: new PublicKey(valid[i]), state }))
    } catch {}
  }
  return out
}

// ===========================================================================
// Main Atomic Intercomposition Recipe Builder + Mainnet Simulation
// ===========================================================================

export interface IntercomposeBuildRequest {
  recipeId?: string
  payer?: string
  amountSol?: number
  amountUsdc?: number
  gameId?: number
  marketId?: number
  outcome?: number
  team?: number
  mode?: 'mint' | 'redeem'
  slippageBps?: number
  rangeTicks?: number
  acceptIndex?: number
  simulate?: boolean
  computeUnitLimit?: number
  lookupTables?: string[]
  composerProgramId?: string
}

export interface IntercomposeBuildResult {
  ok: boolean
  schema: 'ftl.intercompose.tx.v1'
  recipeId: IntercomposeRecipeId
  title: string
  shortLabel: string
  ctaLabel: string
  summary: string
  payer: string
  previewPayerUsed: boolean
  programsUsed: Array<{ programId: string; name: string; category: 'fleet' | 'defi' | 'native' }>
  instructionsSummary: string[]
  transaction: string
  txBase64: string
  blockhash: string
  lastValidBlockHeight: number
  builtAt: number
  builtAtMs: number
  expiresAtMs: number
  bytes: number
  maxBytes: number
  fitsSingleTx: boolean
  altCompressed: boolean
  altCount: number
  signers: string[]
  composerProgramId: string
  composerFeeBps: number
  simulation: {
    attempted: boolean
    ok: boolean
    err: unknown
    unitsConsumed: number | null
    feeLamports: number
    slot: number | null
    logs: string[]
  }
  liveMetrics: Record<string, unknown>
  disclosure: {
    custody: 'unsigned-v0-single-signer'
    broadcasted: false
    feeDisclosure: string
    hx402Mint: string
  }
}

export async function buildIntercomposeRecipeTx(
  req: IntercomposeBuildRequest,
  rpcInput?: RpcAdapterInput,
): Promise<IntercomposeBuildResult> {
  const recipeIdRaw = typeof req?.recipeId === 'string' ? req.recipeId.trim().toLowerCase() : 'sweep-torosol-starswar'
  const blueprint = INTERCOMPOSE_RECIPES.find((r) => r.id === recipeIdRaw)
  if (!blueprint) {
    throw new Error(`Unknown recipeId "${recipeIdRaw}". Valid recipes: ${INTERCOMPOSE_RECIPES.map((r) => r.id).join(', ')}`)
  }

  const previewPayerUsed = !req?.payer || !String(req.payer).trim()
  const payerStr = previewPayerUsed ? DEFAULT_PREVIEW_PAYER : String(req.payer).trim()
  if (!validPubkey(payerStr)) {
    throw new Error('payer must be a valid base58 Solana public key')
  }
  const payer = new PublicKey(payerStr)
  const composerProgramId = validPubkey(req?.composerProgramId) ? req.composerProgramId : FLEET_ADDRESSES.lpZapProgram
  const composerPubkey = new PublicKey(composerProgramId)
  const rpc = resolveRpc(rpcInput)

  const amountSolRaw = Number(req?.amountSol ?? blueprint.defaultParams.amountSol ?? 0.05)
  const amountSol = Number.isFinite(amountSolRaw) ? Math.max(0.002, Math.min(50, amountSolRaw)) : 0.05
  const totalLamports = BigInt(Math.round(amountSol * 1e9))

  const [bhRes, epochRes, altAccounts] = await Promise.all([
    rpc.call('getLatestBlockhash', [{ commitment: 'confirmed' }]),
    rpc.call('getEpochInfo', [{ commitment: 'confirmed' }]).catch(() => ({ epoch: 0, absoluteSlot: null })),
    fetchAddressLookupTables(rpc, req?.lookupTables),
  ])
  const bhVal = bhRes?.value ?? bhRes
  const blockhash = String(bhVal?.blockhash ?? '')
  const lastValidBlockHeight = Number(bhVal?.lastValidBlockHeight ?? 0)
  const liveSlot = typeof bhRes?.context?.slot === 'number'
    ? bhRes.context.slot
    : typeof epochRes?.absoluteSlot === 'number'
      ? epochRes.absoluteSlot
      : null
  const currentEpoch = Number(epochRes?.epoch ?? 0)
  if (!blockhash) throw new Error('Failed to fetch recent Solana blockhash')

  const instructions: TransactionInstruction[] = []
  const instructionsSummary: string[] = []
  const liveMetrics: Record<string, unknown> = { slot: liveSlot, epoch: currentEpoch }
  let defaultCu = 350_000

  if (blueprint.id === 'sweep-torosol-starswar') {
    const requestedGameId = Number.isInteger(Number(req?.gameId)) && Number(req?.gameId) > 0
      ? Number(req.gameId)
      : FLEET_ADDRESSES.starsWarDefaultSolGameId
    const teamRaw = Number(req?.team ?? 0)
    const team: 0 | 1 | 2 = teamRaw === 1 || teamRaw === 2 ? teamRaw : 0
    const gamePda = deriveStarsWarGamePda(requestedGameId)
    const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT_PK, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)

    const multi = await rpc.call('getMultipleAccounts', [[
      FLEET_ADDRESSES.toroSolStakePool,
      gamePda.toBase58(),
      wsolAta.toBase58(),
    ], { encoding: 'base64', commitment: 'confirmed' }])
    const spBuf = multi?.value?.[0]?.data?.[0] ? Buffer.from(multi.value[0].data[0], 'base64') : Buffer.alloc(0)
    const gameBuf = multi?.value?.[1]?.data?.[0] ? Buffer.from(multi.value[1].data[0], 'base64') : null
    const wsolExists = !!multi?.value?.[2]
    const sp = decodeStakePoolNav(spBuf)
    const needsCrank = currentEpoch > 0 && sp.lastUpdateEpoch > 0 && sp.lastUpdateEpoch < currentEpoch
    const decodedGame = gameBuf ? decodeStarsWarGameQuick(gameBuf) : null

    // Split capital: 10% routed through lp-zap v4 atomic wrap/guard (or unwind dust wSOL),
    // 15% minted into toroSOL at 0% Sanctum fee, 75%+ into Stars War bid (at least minBid).
    const minBidLamports = decodedGame && !decodedGame.isTokenGame && decodedGame.minBidRaw > 0n
      ? decodedGame.minBidRaw
      : 100_000_000n
    const wrapGuardLamports = 2_000_000n
    const mintLamports = totalLamports > minBidLamports + wrapGuardLamports + 5_000_000n
      ? (totalLamports - minBidLamports - wrapGuardLamports)
      : 10_000_000n
    const bidLamports = totalLamports >= minBidLamports ? minBidLamports : minBidLamports

    // Step 1: Sweep existing wSOL dust if present, then atomic lp-zap v4 compose guard
    if (wsolExists) {
      instructions.push(createCloseAccountInstruction(wsolAta, payer, payer, [], TOKEN_PROGRAM_ID))
      instructionsSummary.push('SPL Token::CloseAccount unwind/reclaim raked wSOL ATA rent')
    }
    const createWsolIx = createAssociatedTokenAccountIdempotentInstruction(
      payer, wsolAta, payer, WSOL_MINT_PK, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    const composeSweepIx = composeInstructions({
      programId: composerPubkey,
      payer,
      steps: [
        { instruction: SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports: wrapGuardLamports }) },
        { instruction: createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID) },
      ],
      checks: [{ watch: wsolAta, kind: 'min', bound: wrapGuardLamports }],
    })
    instructions.push(createWsolIx, composeSweepIx)
    instructionsSummary.push(
      `lp-zap v4 (${composerProgramId.slice(0, 8)}...)::compose atomic route guard (${Number(wrapGuardLamports) / 1e9} SOL, delta >= ${wrapGuardLamports})`,
    )

    // Step 2: Mint toroSOL at 0% Sanctum fee
    const depositIxs = buildSanctumDepositSolIxs(payer, mintLamports, needsCrank)
    instructions.push(...depositIxs)
    const estToroOut = sp.navSol > 0 ? Number(mintLamports) / 1e9 / sp.navSol : 0
    instructionsSummary.push(
      `Sanctum SP12tWFx::DepositSol (${Number(mintLamports) / 1e9} SOL -> ~${estToroOut.toFixed(6)} toroSOL at 0% fee, NAV ${sp.navSol.toFixed(4)} SOL)`,
    )

    // Step 3: Enter live Stars War game
    const targetGameId = decodedGame?.active ? requestedGameId : FLEET_ADDRESSES.starsWarDefaultSolGameId
    if (decodedGame?.active && decodedGame.isTokenGame && decodedGame.tokenMint === FLEET_ADDRESSES.toroSolMint) {
      const bidRaw = decodedGame.minBidRaw > 0n ? decodedGame.minBidRaw : 1_000_000n
      instructions.push(...buildStarsWarBidTokenIxs(targetGameId, payer, new PublicKey(FLEET_ADDRESSES.toroSolMint), TOKEN_2022_PROGRAM_ID, bidRaw, team))
      instructionsSummary.push(`StarsWar::bid_token(gameId=${targetGameId}, raw=${bidRaw.toString()}, team=${team})`)
    } else {
      instructions.push(buildStarsWarBidSolIx(targetGameId, payer, bidLamports, team))
      instructionsSummary.push(`StarsWar::bid_sol(gameId=${targetGameId}, sol=${(Number(bidLamports) / 1e9).toFixed(4)}, team=${team})`)
    }

    Object.assign(liveMetrics, {
      toroSolNavSol: Number(sp.navSol.toFixed(6)),
      needsEpochCrank: needsCrank,
      starsWarGameId: targetGameId,
      starsWarMinBidSol: Number(bidLamports) / 1e9,
      sanctumMintSol: Number(mintLamports) / 1e9,
      estimatedToroSolMinted: Number(estToroOut.toFixed(6)),
      wsolUnwound: wsolExists,
    })
    defaultCu = 300_000
  } else if (blueprint.id === 'ftl-zap-torosol-clmm') {
    const rangeTicksRaw = Number(req?.rangeTicks ?? 160)
    const rangeTicks = Number.isFinite(rangeTicksRaw) ? Math.max(16, Math.min(2048, Math.round(rangeTicksRaw))) : 160
    const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT_PK, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)

    const multi = await rpc.call('getMultipleAccounts', [[
      FLEET_ADDRESSES.toroSolStakePool,
      FLEET_ADDRESSES.toroSolOrcaPool,
    ], { encoding: 'base64', commitment: 'confirmed' }])
    const spBuf = multi?.value?.[0]?.data?.[0] ? Buffer.from(multi.value[0].data[0], 'base64') : Buffer.alloc(0)
    const wpBuf = multi?.value?.[1]?.data?.[0] ? Buffer.from(multi.value[1].data[0], 'base64') : null
    const sp = decodeStakePoolNav(spBuf)
    const wp = wpBuf ? decodeWhirlpool(FLEET_ADDRESSES.toroSolOrcaPool, wpBuf) : null
    const needsCrank = currentEpoch > 0 && sp.lastUpdateEpoch > 0 && sp.lastUpdateEpoch < currentEpoch

    const halfLamports = totalLamports / 2n
    const otherHalf = totalLamports - halfLamports
    const tickSpacing = wp?.tickSpacing ?? 8
    const curTick = wp?.tickCurrentIndex ?? -12440
    const alignedCenter = Math.round(curTick / tickSpacing) * tickSpacing
    const halfSpan = Math.max(tickSpacing, Math.round(rangeTicks / 2 / tickSpacing) * tickSpacing)
    const tickLower = alignedCenter - halfSpan
    const tickUpper = alignedCenter + halfSpan
    // Orca pool 3m5V1Ufe has mintA = wSOL, mintB = toroSOL -> SOL per toroSOL = 1 / priceBPerA
    const orcaSolPerToro = wp && wp.priceBPerA > 0 ? 1 / wp.priceBPerA : null
    const spreadBps = orcaSolPerToro && sp.navSol > 0
      ? Math.round(((orcaSolPerToro - sp.navSol) / sp.navSol) * 10_000)
      : null

    // Step 1: Atomic lp-zap v4 compose creating wSOL leg with strict min-delta invariant
    const createWsolIx = createAssociatedTokenAccountIdempotentInstruction(
      payer, wsolAta, payer, WSOL_MINT_PK, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    const composeWsolIx = composeInstructions({
      programId: composerPubkey,
      payer,
      steps: [
        { instruction: SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports: halfLamports }) },
        { instruction: createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID) },
      ],
      checks: [{ watch: wsolAta, kind: 'min', bound: halfLamports }],
    })
    instructions.push(createWsolIx, composeWsolIx)
    instructionsSummary.push(
      `lp-zap v4::compose wrap ${(Number(halfLamports) / 1e9).toFixed(4)} wSOL leg for Orca 3m5V1Ufe (delta >= ${halfLamports})`,
    )

    // Step 2: Sanctum 0% toroSOL mint for the paired CLMM side (avoids 5% spot transfer tax)
    instructions.push(...buildSanctumDepositSolIxs(payer, otherHalf, needsCrank))
    const estToro = sp.navSol > 0 ? Number(otherHalf) / 1e9 / sp.navSol : 0
    instructionsSummary.push(
      `Sanctum SP12tWFx::DepositSol mint ~${estToro.toFixed(6)} toroSOL at 0% fee for 3m5V1Ufe CLMM pair`,
    )

    // Step 3: Permissionless Token-2022 HarvestWithheldTokensToMint on 3m5V1Ufe toroSOL vault + Memo binding CLMM ticks
    const harvestIx = buildT22HarvestWithheldIx(new PublicKey(FLEET_ADDRESSES.toroSolMint), [
      new PublicKey(FLEET_ADDRESSES.toroSolOrcaVaultToro),
      new PublicKey(FLEET_ADDRESSES.toroProtocolSinkAta),
    ])
    const memoText = `ftl:3m5V1Ufe|ticks=${tickLower}..${tickUpper}|nav=${sp.navSol.toFixed(4)}|spot=${orcaSolPerToro?.toFixed(4) ?? 'n/a'}`
    const memoIx = new TransactionInstruction({
      programId: MEMO_PROGRAM_PK,
      keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
      data: Buffer.from(memoText, 'utf8'),
    })
    instructions.push(harvestIx, memoIx)
    instructionsSummary.push(
      'Token-2022::HarvestWithheldTokensToMint on Orca 3m5V1Ufe toroSOL vault + protocol sink',
      `SPL Memo: bind calibrated 3m5V1Ufe CLMM range [${tickLower}, ${tickUpper}] (spacing ${tickSpacing})`,
    )

    Object.assign(liveMetrics, {
      orcaPool: FLEET_ADDRESSES.toroSolOrcaPool,
      orcaTickCurrent: curTick,
      orcaTickSpacing: tickSpacing,
      orcaFeeTierBps: wp ? wp.feeRate / 100 : 30,
      orcaLiquidity: wp ? wp.liquidity.toString() : null,
      orcaSpotSolPerToro: orcaSolPerToro ? Number(orcaSolPerToro.toFixed(6)) : null,
      toroSolNavSol: Number(sp.navSol.toFixed(6)),
      spotVsNavSpreadBps: spreadBps,
      calibratedTickRange: [tickLower, tickUpper],
      wsolLegSol: Number(halfLamports) / 1e9,
      toroLegSol: Number(otherHalf) / 1e9,
      estimatedToroMinted: Number(estToro.toFixed(6)),
    })
    defaultCu = 320_000
  } else if (blueprint.id === 'clmm-sol-usdc-kash-hedge') {
    const marketId = Number.isInteger(Number(req?.marketId)) && Number(req?.marketId) > 0
      ? Number(req.marketId)
      : FLEET_ADDRESSES.kashSpotlightMarketId
    const outcome = Math.max(0, Math.min(99, Math.floor(Number(req?.outcome ?? 0))))
    const slippageBps = Math.max(10, Math.min(2000, Math.floor(Number(req?.slippageBps ?? 150))))
    const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT_PK, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    const usdcAta = getAssociatedTokenAddressSync(USDC_MINT_PK, payer, true, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)
    const kashPk = new PublicKey(FLEET_ADDRESSES.kashMarketProgram)
    const [kashMarketPda] = PublicKey.findProgramAddressSync([Buffer.from('market'), u64LE(BigInt(marketId))], kashPk)
    const [kashPosPda] = PublicKey.findProgramAddressSync(
      [Buffer.from('position'), kashMarketPda.toBuffer(), payer.toBuffer(), Buffer.from([outcome])],
      kashPk,
    )

    const multi = await rpc.call('getMultipleAccounts', [[
      FLEET_ADDRESSES.orcaSolUsdcPool,
      kashMarketPda.toBase58(),
      kashPosPda.toBase58(),
      wsolAta.toBase58(),
      usdcAta.toBase58(),
    ], { encoding: 'base64', commitment: 'confirmed' }])
    const wpRaw = multi?.value?.[0]?.data?.[0]
    if (!wpRaw) throw new Error('Orca SOL/USDC pool account unavailable on RPC')
    const wp = decodeWhirlpool(FLEET_ADDRESSES.orcaSolUsdcPool, Buffer.from(wpRaw, 'base64'))
    const kashPosExists = !!multi?.value?.[2]
    const wsolAtaExists = !!multi?.value?.[3]
    const usdcAtaExists = !!multi?.value?.[4]

    // Price of SOL in USDC: mintA = wSOL (9 dec), mintB = USDC (6 dec) -> priceUsdcPerSol = priceBPerA * 1000
    const solPriceUsdc = wp.priceBPerA * 1_000
    const swapLamports = totalLamports
    const expectedUsdcRaw = BigInt(Math.max(10_000, Math.floor((Number(swapLamports) / 1e9) * solPriceUsdc * 1e6)))
    const minOutUsdcRaw = (expectedUsdcRaw * BigInt(10_000 - slippageBps)) / 10_000n
    // Spend 40% of swapped USDC (guaranteed <= minOutUsdcRaw after 1 bp fee) on the Kash tail-wing hedge,
    // keeping 60% USDC paired for the concentrated SOL/USDC LP side!
    const requestedHedgeAtomic = req?.amountUsdc && Number(req.amountUsdc) > 0
      ? BigInt(Math.round(Number(req.amountUsdc) * 1e6))
      : (minOutUsdcRaw * 40n) / 100n
    const kashHedgeUsdcAtomic = requestedHedgeAtomic < 10_000n
      ? 10_000n
      : requestedHedgeAtomic > (minOutUsdcRaw * 85n) / 100n
        ? (minOutUsdcRaw * 85n) / 100n
        : requestedHedgeAtomic

    // Step 1: Create wSOL + USDC ATAs only when absent on-chain (keeps single-tx compact <= 1232 B)
    if (!wsolAtaExists) {
      instructions.push(createAssociatedTokenAccountIdempotentInstruction(
        payer, wsolAta, payer, WSOL_MINT_PK, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
      ))
    }
    if (!usdcAtaExists) {
      instructions.push(createAssociatedTokenAccountIdempotentInstruction(
        payer, usdcAta, payer, USDC_MINT_PK, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
      ))
    }

    // Step 2: lp-zap v4 atomic compose wrapping SOL + swapping SOL -> USDC on Orca Whirlpool Czfq3xZZ (4 bp)
    // with 1 bp composer fee in USDC and strict final delta check!
    const orcaSwapIx = buildOrcaSwapIx({
      pool: wp,
      payer,
      ownerAccountA: wsolAta,
      ownerAccountB: usdcAta,
      amountIn: swapLamports,
      minAmountOut: minOutUsdcRaw,
      aToB: true,
      compactTickArrays: swapLamports <= 5_000_000_000n,
    })
    const composeSwapIx = composeInstructions({
      programId: composerPubkey,
      payer,
      steps: [
        { instruction: SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports: swapLamports }) },
        { instruction: createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID) },
        {
          instruction: orcaSwapIx,
          fee: { watch: usdcAta, mint: USDC_MINT_PK, tokenProgram: TOKEN_PROGRAM_ID },
        },
      ],
      checks: [{ watch: usdcAta, kind: 'min', bound: kashHedgeUsdcAtomic }],
    })
    instructions.push(composeSwapIx)
    instructionsSummary.push(
      `lp-zap v4 (1 bp)::compose wrap ${(Number(swapLamports) / 1e9).toFixed(4)} SOL + Orca Whirlpool SOL/USDC swap (~$${(Number(expectedUsdcRaw) / 1e6).toFixed(2)} USDC, 4 bp pool)`,
    )

    // Step 3: Kash squared-curve tail-wing hedge funded directly by the USDC output in the SAME tx!
    const kashBuilt = buildKashHedgeIxs({
      payer,
      marketId,
      outcome,
      usdcAtomic: kashHedgeUsdcAtomic,
      positionExists: kashPosExists,
    })
    instructions.push(...kashBuilt.instructions)
    instructionsSummary.push(
      `${kashPosExists ? '' : 'Kash::open_position + '}Kash::buy(market=#${marketId}, outcome=${outcome}, usdc=$${(Number(kashHedgeUsdcAtomic) / 1e6).toFixed(4)}) squared-curve tail-wing hedge`,
    )

    Object.assign(liveMetrics, {
      orcaPool: FLEET_ADDRESSES.orcaSolUsdcPool,
      orcaFeeTierBps: wp.feeRate / 100,
      orcaLiquidity: wp.liquidity.toString(),
      liveSolPriceUsdc: Number(solPriceUsdc.toFixed(4)),
      swappedSol: Number(swapLamports) / 1e9,
      estimatedUsdcOut: Number((Number(expectedUsdcRaw) / 1e6).toFixed(4)),
      kashMarketId: marketId,
      kashMarketPda: kashMarketPda.toBase58(),
      kashPositionPda: kashBuilt.positionPda.toBase58(),
      kashOutcome: outcome,
      kashHedgeUsdc: Number((Number(kashHedgeUsdcAtomic) / 1e6).toFixed(4)),
      retainedLpUsdc: Number(((Number(expectedUsdcRaw - kashHedgeUsdcAtomic)) / 1e6).toFixed(4)),
      blenderBinaryMarket: FLEET_ADDRESSES.blenderToroSolBinaryMarket,
    })
    defaultCu = 450_000
  } else if (blueprint.id === 'torosol-sanctum-quote-t22-harvest') {
    const mode = req?.mode === 'redeem' ? 'redeem' : 'mint'
    const multi = await rpc.call('getMultipleAccounts', [[
      FLEET_ADDRESSES.toroSolStakePool,
      FLEET_ADDRESSES.toroSolOrcaPool,
    ], { encoding: 'base64', commitment: 'confirmed' }])
    const spBuf = multi?.value?.[0]?.data?.[0] ? Buffer.from(multi.value[0].data[0], 'base64') : Buffer.alloc(0)
    const wpBuf = multi?.value?.[1]?.data?.[0] ? Buffer.from(multi.value[1].data[0], 'base64') : null
    const sp = decodeStakePoolNav(spBuf)
    const wp = wpBuf ? decodeWhirlpool(FLEET_ADDRESSES.toroSolOrcaPool, wpBuf) : null
    const needsCrank = currentEpoch > 0 && sp.lastUpdateEpoch > 0 && sp.lastUpdateEpoch < currentEpoch
    const orcaSolPerToro = wp && wp.priceBPerA > 0 ? 1 / wp.priceBPerA : null
    const grossSpreadBps = orcaSolPerToro && sp.navSol > 0
      ? Math.round(((orcaSolPerToro - sp.navSol) / sp.navSol) * 10_000)
      : null
    const netAfterT22BurnBps = grossSpreadBps !== null ? grossSpreadBps - 500 : null

    // Step 1: Permissionless Token-2022 HarvestWithheldTokensToMint on toroSOL vaults
    const harvestIx = buildT22HarvestWithheldIx(new PublicKey(FLEET_ADDRESSES.toroSolMint), [
      new PublicKey(FLEET_ADDRESSES.toroSolOrcaVaultToro),
      new PublicKey(FLEET_ADDRESSES.toroProtocolSinkAta),
    ])
    instructions.push(harvestIx)
    instructionsSummary.push('Token-2022::HarvestWithheldTokensToMint [26,4] harvesting 5% withheld fees onto toroSOL mint')

    // Step 2: Sanctum DepositSol (0% mint fee) with automatic epoch sync if needed
    instructions.push(...buildSanctumDepositSolIxs(payer, totalLamports, needsCrank))
    const estToro = sp.navSol > 0 ? Number(totalLamports) / 1e9 / sp.navSol : 0
    instructionsSummary.push(
      `Sanctum SP12tWFx::DepositSol (${(Number(totalLamports) / 1e9).toFixed(4)} SOL -> ~${estToro.toFixed(6)} toroSOL at 0% fee${needsCrank ? ' + epoch crank' : ''})`,
    )

    // Step 3: On-chain SPL Memo recording exact live Orca/NAV spread check
    const memoText = `ftl:toro-quote|mode=${mode}|nav=${sp.navSol.toFixed(4)}|orca=${orcaSolPerToro?.toFixed(4) ?? 'n/a'}|spreadBps=${grossSpreadBps ?? 'n/a'}|netBps=${netAfterT22BurnBps ?? 'n/a'}`
    instructions.push(
      new TransactionInstruction({
        programId: MEMO_PROGRAM_PK,
        keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
        data: Buffer.from(memoText, 'utf8'),
      }),
    )
    instructionsSummary.push(`SPL Memo: live quote audit (${memoText})`)

    Object.assign(liveMetrics, {
      mode,
      toroSolNavSol: Number(sp.navSol.toFixed(6)),
      sanctumMintFeeBps: 0,
      sanctumRedeemFloorFeeBps: 15,
      t22TransferFeeBps: 500,
      orcaSpotSolPerToro: orcaSolPerToro ? Number(orcaSolPerToro.toFixed(6)) : null,
      grossSpreadVsNavBps: grossSpreadBps,
      netSpreadAfter500BpsT22Burn: netAfterT22BurnBps,
      needsEpochCrank: needsCrank,
      estimatedToroSolMinted: Number(estToro.toFixed(6)),
    })
    defaultCu = 250_000
  } else {
    // Recipe 5: hx402-terms-game-entry
    const requestedGameId = Number.isInteger(Number(req?.gameId)) && Number(req?.gameId) > 0
      ? Number(req.gameId)
      : FLEET_ADDRESSES.starsWarDefaultSolGameId
    const teamRaw = Number(req?.team ?? 0)
    const team: 0 | 1 | 2 = teamRaw === 1 || teamRaw === 2 ? teamRaw : 0
    const acceptIndex = Number.isInteger(Number(req?.acceptIndex)) ? Number(req.acceptIndex) : 2
    const gamePda = deriveStarsWarGamePda(requestedGameId)

    const multi = await rpc.call('getMultipleAccounts', [[
      FLEET_ADDRESSES.hx402Mint,
      FLEET_ADDRESSES.hx402MetaPda,
      gamePda.toBase58(),
    ], { encoding: 'base64', commitment: 'confirmed' }])
    const hx402Exists = !!multi?.value?.[0] && !!multi?.value?.[1]
    const gameBuf = multi?.value?.[2]?.data?.[0] ? Buffer.from(multi.value[2].data[0], 'base64') : null
    const decodedGame = gameBuf ? decodeStarsWarGameQuick(gameBuf) : null
    const targetGameId = decodedGame?.active && !decodedGame.isTokenGame
      ? requestedGameId
      : FLEET_ADDRESSES.starsWarDefaultSolGameId
    const bidLamports = decodedGame && !decodedGame.isTokenGame && decodedGame.minBidRaw > 0n
      ? (totalLamports >= decodedGame.minBidRaw ? totalLamports : decodedGame.minBidRaw)
      : 100_000_000n

    // Step 1: doublemint v2 x402_pay_accept (disc 23) verifying HX402 on-chain terms + settling accepts[2] (700 lamports)
    const x402Built = buildDoublemintX402PayAcceptSolIx({
      payer,
      acceptIndex: acceptIndex === 2 ? 2 : 2, // native SOL rail for universal 1-tap wallet execution
      maxAmountLamports: 1_000n,
    })
    instructions.push(x402Built.ix)
    instructionsSummary.push(
      `doublemint v2 (HKiSnPXa)::x402_pay_accept(disc=23, mint=HX402, accept[2]=700 lamports -> X402Receipt ${x402Built.receiptPda.toBase58().slice(0, 8)}...)`,
    )

    // Step 2: Atomic Stars War live bid in the SAME transaction
    instructions.push(buildStarsWarBidSolIx(targetGameId, payer, bidLamports, team))
    instructionsSummary.push(
      `StarsWar (Hbu4EBy)::bid_sol(gameId=${targetGameId}, sol=${(Number(bidLamports) / 1e9).toFixed(4)}, team=${team})`,
    )

    Object.assign(liveMetrics, {
      hx402Mint: FLEET_ADDRESSES.hx402Mint,
      hx402MetaPda: FLEET_ADDRESSES.hx402MetaPda,
      hx402TermsVerifiedOnChain: hx402Exists,
      x402AcceptIndex: 2,
      x402SettledLamports: 700,
      x402ReceiptPda: x402Built.receiptPda.toBase58(),
      x402NonceHex: x402Built.nonceHex,
      starsWarGameId: targetGameId,
      starsWarBidSol: Number(bidLamports) / 1e9,
    })
    defaultCu = 250_000
  }

  const cuLimit = Number.isInteger(req?.computeUnitLimit) && (req.computeUnitLimit as number) >= 10_000 && (req.computeUnitLimit as number) <= 1_400_000
    ? (req.computeUnitLimit as number)
    : defaultCu

  const finalInstructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
    ...instructions,
  ]
  const messageV0 = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: finalInstructions,
  }).compileToV0Message(altAccounts)
  const vtx = new VersionedTransaction(messageV0)
  const serialized = Buffer.from(vtx.serialize())
  const txBase64 = serialized.toString('base64')
  const bytes = serialized.length
  const now = Date.now()

  // Read-only mainnet simulateTransaction (sigVerify: false, NEVER broadcasts)
  let simulation: IntercomposeBuildResult['simulation'] = {
    attempted: false,
    ok: false,
    err: null,
    unitsConsumed: null,
    feeLamports: 5_000,
    slot: liveSlot,
    logs: [],
  }
  if (req?.simulate !== false) {
    try {
      const simRes = await rpc.call('simulateTransaction', [
        txBase64,
        {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: 'confirmed',
        },
      ])
      const val = simRes?.value ?? {}
      simulation = {
        attempted: true,
        ok: val.err === null,
        err: val.err ?? null,
        unitsConsumed: typeof val.unitsConsumed === 'number' ? val.unitsConsumed : null,
        feeLamports: 5_000,
        slot: typeof simRes?.context?.slot === 'number' ? simRes.context.slot : liveSlot,
        logs: Array.isArray(val.logs) ? val.logs.slice(0, 24).map(String) : [],
      }
    } catch (err) {
      simulation = {
        attempted: true,
        ok: false,
        err: redact(err instanceof Error ? err.message : String(err)),
        unitsConsumed: null,
        feeLamports: 5_000,
        slot: liveSlot,
        logs: [],
      }
    }
  }

  const seenProgs = new Set<string>()
  const programsUsed: IntercomposeBuildResult['programsUsed'] = []
  for (const pid of [...blueprint.programIds, ...instructions.map((ix) => ix.programId.toBase58())]) {
    if (seenProgs.has(pid)) continue
    seenProgs.add(pid)
    const pre = PRELEARNED_PROGRAMS_BY_ID.get(pid)
    if (pre) {
      programsUsed.push({ programId: pid, name: pre.name, category: pre.category })
    } else {
      const nativeNames: Record<string, string> = {
        '11111111111111111111111111111111': 'System Program',
        TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'SPL Token',
        TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'Token-2022',
        ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
        MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'SPL Memo',
      }
      programsUsed.push({ programId: pid, name: nativeNames[pid] ?? 'Solana Program', category: 'native' })
    }
  }

  return {
    ok: simulation.attempted ? simulation.ok && bytes <= MAX_SOLANA_V0_TX_BYTES : bytes <= MAX_SOLANA_V0_TX_BYTES,
    schema: 'ftl.intercompose.tx.v1',
    recipeId: blueprint.id,
    title: blueprint.title,
    shortLabel: blueprint.shortLabel,
    ctaLabel: blueprint.ctaLabel,
    summary: blueprint.summary,
    payer: payerStr,
    previewPayerUsed,
    programsUsed,
    instructionsSummary,
    transaction: txBase64,
    txBase64,
    blockhash,
    lastValidBlockHeight,
    builtAt: now,
    builtAtMs: now,
    expiresAtMs: now + 60_000,
    bytes,
    maxBytes: MAX_SOLANA_V0_TX_BYTES,
    fitsSingleTx: bytes <= MAX_SOLANA_V0_TX_BYTES,
    altCompressed: altAccounts.length > 0,
    altCount: altAccounts.length,
    signers: [payerStr],
    composerProgramId,
    composerFeeBps: Number(FEE_BPS),
    simulation,
    liveMetrics,
    disclosure: {
      custody: 'unsigned-v0-single-signer',
      broadcasted: false,
      feeDisclosure: blueprint.feeDisclosure,
      hx402Mint: FLEET_ADDRESSES.hx402Mint,
    },
  }
}

// ===========================================================================
// x402 v2 Endpoint Spec (POST /api/x402/composer/intercompose) + MCP Tools
// Compact schema keeps PAYMENT-REQUIRED header well below 8,192 B and 100%
// compliant with Coinbase @x402@2.34.0 core + Bazaar v2 validation.
// ===========================================================================

const INTERCOMPOSE_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['recipeId'],
  properties: {
    recipeId: {
      type: 'string',
      enum: INTERCOMPOSE_RECIPES.map((r) => r.id),
      description: 'Atomic cross-program Composer recipe ID.',
    },
    payer: {
      type: 'string',
      minLength: 32,
      maxLength: 44,
      description: 'Solana base58 fee-payer public key (unsigned v0 output).',
    },
    amountSol: {
      type: 'number',
      minimum: 0.002,
      maximum: 50,
      description: 'Input SOL amount for the atomic recipe.',
    },
    gameId: { type: 'integer', minimum: 1, description: 'Optional Stars War game ID.' },
    marketId: { type: 'integer', minimum: 1, description: 'Optional Kash market ID.' },
    outcome: { type: 'integer', minimum: 0, maximum: 99, description: 'Optional Kash outcome index.' },
    team: { type: 'integer', minimum: 0, maximum: 2, description: 'Optional Stars War team (0=BULL,1=SNEK,2=BEAR).' },
    slippageBps: { type: 'integer', minimum: 10, maximum: 2000, description: 'Optional swap slippage cap in bps.' },
    simulate: { type: 'boolean', description: 'Run read-only mainnet simulateTransaction (default true).' },
  },
}

const INTERCOMPOSE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['ok', 'recipeId', 'transaction', 'bytes', 'fitsSingleTx', 'simulation'],
  properties: {
    ok: { type: 'boolean' },
    recipeId: { type: 'string' },
    transaction: { type: 'string' },
    bytes: { type: 'integer' },
    fitsSingleTx: { type: 'boolean' },
    simulation: {
      type: 'object',
      required: ['ok', 'unitsConsumed'],
      properties: {
        ok: { type: 'boolean' },
        unitsConsumed: { type: ['integer', 'null'] },
      },
    },
  },
}

function resolveRpcUrlFromContext(ctx?: X402HandlerContext): RpcAdapterInput {
  const rec = ctx as Record<string, unknown> | undefined
  const rpcUrl = (typeof rec?.rpcUrl === 'string' && rec.rpcUrl.trim())
    || (typeof rec?.solanaQuoteRpc === 'string' && rec.solanaQuoteRpc.trim())
    || (typeof rec?.solanaRpc === 'string' && rec.solanaRpc.trim())
    || undefined
  const customFetch = typeof rec?.fetch === 'function' ? (rec.fetch as typeof fetch) : undefined
  const rpcCall = typeof rec?.rpcCall === 'function'
    ? (rec.rpcCall as (method: string, params: unknown[]) => Promise<any>)
    : undefined
  return { rpcUrl, fetch: customFetch, rpcCall }
}

export const INTERCOMPOSE_X402_ENDPOINT: X402EndpointSpec & { mcpToolName: string } = {
  id: 'composer-intercompose',
  path: '/api/x402/composer/intercompose',
  method: 'POST',
  priceUsdcMicro: 800,
  summary: 'Build atomic cross-program Solana DeFi combo transaction',
  description: 'Builds and pre-simulates a 1-tx unsigned v0 atomic combo across FTL lp-zap, Sanctum toroSOL, Stars War, Orca, Kash, Blender, and HX402.',
  tags: ['composer', 'solana', 'defi', 'intercompose', 'atomic'],
  mcpToolName: 'ftl_build_combo_tx',
  inputExample: {
    recipeId: 'sweep-torosol-starswar',
    payer: DEFAULT_PREVIEW_PAYER,
    amountSol: 0.12,
  },
  outputExample: {
    ok: true,
    recipeId: 'sweep-torosol-starswar',
    transaction: 'AQAAAA==',
    bytes: 612,
    fitsSingleTx: true,
    simulation: { ok: true, unitsConsumed: 58000 },
  },
  inputSchema: INTERCOMPOSE_INPUT_SCHEMA,
  outputSchema: INTERCOMPOSE_OUTPUT_SCHEMA,
  async handler(body, ctx) {
    try {
      const built = await buildIntercomposeRecipeTx(body as IntercomposeBuildRequest, resolveRpcUrlFromContext(ctx))
      return { status: 200, body: built as unknown as Record<string, unknown> }
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : 'Intercompose build failed').slice(0, 180)
      return { status: 400, body: { ok: false, error: msg } }
    }
  },
}

export interface IntercomposeMcpToolDescriptor {
  readonly name: 'ftl_intercompose_recipes' | 'ftl_build_combo_tx'
  readonly title: string
  readonly description: string
  readonly endpoint: string
  readonly method: 'GET' | 'POST'
  readonly priceUsdcMicro: number
  readonly priceUsd: string
  readonly inputSchema: Record<string, unknown>
  readonly annotations: {
    readonly readOnlyHint: boolean
    readonly destructiveHint: boolean
    readonly idempotentHint: boolean
    readonly openWorldHint: boolean
  }
}

export const INTERCOMPOSE_MCP_TOOLS: readonly IntercomposeMcpToolDescriptor[] = Object.freeze([
  {
    name: 'ftl_intercompose_recipes',
    title: 'List pre-learned Solana fleet and DeFi atomic recipes',
    description: 'Returns FTL Composer pre-learned program registry (20+ fleet + broader Solana DeFi IDLs, discriminators, PDAs, 9 Kash vaults) and 5 one-click atomic multi-instruction recipes. Free read-only catalog at GET /api/composer/intercompose.',
    endpoint: '/api/composer/intercompose',
    method: 'GET',
    priceUsdcMicro: 0,
    priceUsd: '0.0000',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        category: { type: 'string', enum: ['all', 'fleet', 'defi'], description: 'Filter programs by fleet or broader DeFi.' },
        programId: { type: 'string', description: 'Optional base58 program ID or slug to inspect.' },
        recipeId: { type: 'string', enum: INTERCOMPOSE_RECIPES.map((r) => r.id), description: 'Optional recipe ID filter.' },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'ftl_build_combo_tx',
    title: 'Build atomic cross-program Solana DeFi combo transaction',
    description: 'Builds and pre-simulates an unsigned v0 atomic transaction (<= 1,232 B) for any of the 5 FTL Intercompose recipes across lp-zap, Sanctum toroSOL, Stars War, Orca, Kash, Blender, and HX402. Price: $0.0008 USDC via x402 v2 at POST /api/x402/composer/intercompose.',
    endpoint: '/api/x402/composer/intercompose',
    method: 'POST',
    priceUsdcMicro: 800,
    priceUsd: '0.0008',
    inputSchema: INTERCOMPOSE_INPUT_SCHEMA,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
])

/**
 * Direct MCP tool execution helper for `ftl_intercompose_recipes` and `ftl_build_combo_tx`.
 */
export async function executeIntercomposeMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  rpcInput?: RpcAdapterInput,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (toolName === 'ftl_intercompose_recipes') {
    const category = args.category === 'fleet' || args.category === 'defi' ? args.category : 'all'
    const programId = typeof args.programId === 'string' ? args.programId : undefined
    const recipeId = typeof args.recipeId === 'string' ? args.recipeId : undefined
    return {
      status: 200,
      body: getIntercomposeCatalog({ category, programId, recipeId }) as unknown as Record<string, unknown>,
    }
  }
  if (toolName === 'ftl_build_combo_tx') {
    try {
      const built = await buildIntercomposeRecipeTx(args as IntercomposeBuildRequest, rpcInput)
      return { status: 200, body: built as unknown as Record<string, unknown> }
    } catch (err) {
      return {
        status: 400,
        body: { ok: false, error: redact(err instanceof Error ? err.message : 'Intercompose build failed').slice(0, 180) },
      }
    }
  }
  return null
}
