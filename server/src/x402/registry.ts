// Registry of FTL's specialized x402 v2 micro-API endpoints.
import type { X402EndpointSpec } from './types.ts'
import { lpZapInEndpoint } from './endpoints/lp-zap-in.ts'
import { lpZapOutEndpoint } from './endpoints/lp-zap-out.ts'
import { lpRebalanceEndpoint } from './endpoints/lp-rebalance.ts'
import { lpMigrateEndpoint } from './endpoints/lp-migrate.ts'
import { composerIntentEndpoint } from './endpoints/composer-intent.ts'
import { composerBatchEndpoint } from './endpoints/composer-batch.ts'
import { composerLearnEndpoint } from './endpoints/composer-learn.ts'
import { composerDiagnoseEndpoint } from './endpoints/composer-diagnose.ts'
import { swapAtomicEndpoint } from './endpoints/swap-atomic.ts'
import { poolsHotEndpoint } from './endpoints/pools-hot.ts'
import { walletsTopLpsEndpoint } from './endpoints/wallets-top-lps.ts'
import { holdingsXrayEndpoint } from './endpoints/holdings-xray.ts'
import { tokenSafetyEndpoint } from './endpoints/token-safety.ts'
import { idlDecodeEndpoint } from './endpoints/idl-decode.ts'
import { FTL_GAME_ENDPOINTS } from './games.ts'
import { INTERCOMPOSE_X402_ENDPOINT } from '../solana/intercompose-recipes.ts'

export const FTL_X402_ENDPOINTS: readonly X402EndpointSpec[] = Object.freeze([
  lpZapInEndpoint,
  lpZapOutEndpoint,
  lpRebalanceEndpoint,
  lpMigrateEndpoint,
  composerIntentEndpoint,
  composerBatchEndpoint,
  composerLearnEndpoint,
  composerDiagnoseEndpoint,
  INTERCOMPOSE_X402_ENDPOINT,
  swapAtomicEndpoint,
  poolsHotEndpoint,
  walletsTopLpsEndpoint,
  holdingsXrayEndpoint,
  tokenSafetyEndpoint,
  idlDecodeEndpoint,
  ...FTL_GAME_ENDPOINTS,
])
