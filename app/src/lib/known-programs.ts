// Verified Solana program registry for FTL: core native programs, mainnet
// FTL lp-zap v4 atomic composer, and all 37 Solana LP DEX programs.
export const LP_ZAP_V4_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'

export const KNOWN_PROGRAMS: Record<string, string> = {
  // Core Solana programs
  '11111111111111111111111111111111': 'System',
  ComputeBudget111111111111111111111111111111: 'Compute Budget',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'SPL Token',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'Token-2022',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'SPL Memo',
  AddressLookupTab1e1111111111111111111111111: 'Address Lookup Table',

  // FTL atomic composer & routers
  [LP_ZAP_V4_PROGRAM_ID]: 'FTL lp-zap v4 (Atomic Composer · 1 bp)',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter v6',

  // 37 FTL / lping.fun Solana LP DEX programs
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca Whirlpool',
  '9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP': 'Orca Swap v2',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'Raydium CPMM',
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: 'Raydium LaunchLab',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium AMM v4',
  '5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h': 'Raydium Stable AMM',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: 'Meteora DAMM v1',
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: 'Meteora DAMM v2',
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: 'Meteora DBC',
  MERLuDFBMmsHnsBPZw2sDQZHvXFMwp8EdjudcU2HKky: 'Mercurial Stable',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'pump.fun',
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: 'PumpSwap',
  REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2: 'Byreal CLMM',
  HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq: 'PancakeSwap CLMM',
  H8W3ctz92svYg6mkn1UtGfu2aQr2fnUFHM1RhScEtQDt: 'Cropper CLMM',
  CTMAxxk34HjKWxQ3QLZK1HpaLXmBveao3ESePXbiyfzh: 'Cropper AMM',
  GAMMA7meSFWaBXF25oSUgmGRwaW6sCMFLmBNiMSdbHVT: 'GooseFX Gamma',
  SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ: 'Saber',
  SSwapUtytfBdBn1b9NUGG6foMVPtcWgpRU32HToDUZr: 'Saros AMM',
  '1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE': 'Saros DLMM',
  FLUXubRmkEi2q6K3Y9kBPg9248ggaZVsoSFhtJHSrm1X: 'FluxBeam',
  SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8: 'SPL Token Swap',
  Dooar9JkhdZ7J3LHN3A7YCuoGRUggXhQaG4kijfLGU2j: 'DOOAR',
  SSwpMgqNDsyV7mAgN9ady4bDVu5ySjmmXejXvy2vLt1: 'Step Swap',
  PSwapMdSai8tjrEXcxFeQth87xC4rRsa4VA5mhGhXkP: 'Penguin Swap',
  swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ: 'Stabble Stable',
  swapFpHZwjELNnjvThjajtiVmkz3yPQEHjLtka2fwHW: 'Stabble Weighted',
  '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c': 'Lifinity v2',
  CLMM9tUoggJu2wagPkkqs9eFG4BWhVBZWkP1qv3Sp7tR: 'Crema CLMM',
  HyaB3W9q6XdA5xwpU4XnSZV94htfmbmqJXZcEbRaJutt: 'Invariant',
  BSwp6bEBihVLdqJRKGgzjcGLHkcTuzmSo1TQkHepzH8p: 'BonkSwap',
  Gswppe6ERWKpUTXvRPfXdzHhiCyJvLadVvXGfdpBqcE1: 'GuacSwap',
  AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6: 'Aldrin v1',
  CURVGoZn8zycx6FXwwevgBTB2gVvdbGTEpvMJDbgs2t4: 'Aldrin v2',
  '6LtLpnUFNByNXLyCoK9wA2MykKAmQNZKBdY8s47dehDc': 'Kamino Liquidity',
}

export const programName = (address: string): string | null => KNOWN_PROGRAMS[address] ?? null
