// Everything FTL reads from the environment. Secrets never leave this module
// except as connection parameters; log lines use `redact()`.

const env = (k: string): string | undefined => {
  const v = process.env[k]
  return v && v.trim() ? v.trim() : undefined
}
const on = (k: string): boolean => env(k) === '1'

const drpcKey = env('DRPC_KEY')
const holosolFleetToken = env('HOLOSOL_FLEET_TOKEN')
const solanaRpc = env('SOLANA_RPC_URL') ?? (holosolFleetToken ? 'https://rpc.holosol.xyz/' : drpcKey ? `https://lb.drpc.live/solana/${drpcKey}` : undefined)
const solanaWss = env('SOLANA_WSS_URL') ?? (holosolFleetToken ? 'wss://rpc.holosol.xyz/ws' : undefined)
const solanaStreamTransport = env('SOLANA_STREAM_TRANSPORT') ?? 'auto'
const solanaRpcFallback = env('SOLANA_RPC_FALLBACK_URL')
const solanaRpcSecondary = env('SOLANA_RPC_SECONDARY_URL') ?? (holosolFleetToken && isHolosolHost(solanaRpc) && !solanaRpc?.toLowerCase().includes('chi1.holosol.xyz') ? 'https://chi1.holosol.xyz/' : undefined)
const solanaDasFallback = env('SOLANA_DAS_FALLBACK_URL') ?? solanaRpcFallback
const yellowstoneGrpcUrl = env('YELLOWSTONE_GRPC_URL') ?? (holosolFleetToken ? 'https://grpc.holosol.xyz' : undefined)
function isHolosolHost(raw: string | undefined): boolean {
  if (!raw) return false
  try {
    const h = new URL(raw).hostname.toLowerCase()
    return h === 'holosol.xyz' || h.endsWith('.holosol.xyz')
  } catch { return false }
}
const yellowstoneXToken = env('YELLOWSTONE_X_TOKEN') ?? (isHolosolHost(yellowstoneGrpcUrl) ? holosolFleetToken : undefined)
const yellowstoneMaxMibPerHour = Number(env('YELLOWSTONE_MAX_MIB_PER_HOUR') ?? 0)
if (!Number.isSafeInteger(yellowstoneMaxMibPerHour) || yellowstoneMaxMibPerHour < 0 || yellowstoneMaxMibPerHour > 1024 * 1024)
  throw new Error('YELLOWSTONE_MAX_MIB_PER_HOUR must be a non-negative integer')
const laserstreamMaxMibPerHour = Number(env('HELIUS_LASERSTREAM_MAX_MIB_PER_HOUR') ?? 0)
if (!Number.isSafeInteger(laserstreamMaxMibPerHour) || laserstreamMaxMibPerHour < 0 || laserstreamMaxMibPerHour > 1024 * 1024)
  throw new Error('HELIUS_LASERSTREAM_MAX_MIB_PER_HOUR must be a non-negative integer')

/** lp-zap v4, 1 bp fee. The server's fee math (FEE_BPS = 1n) assumes this program. */
export const LP_ZAP_1BP_PROGRAM_ID = 'ETZVHjJsKTN6xdByfuEmaNmxmYDzpp8LmiTzpNqX4AnQ'
/** Older 10 bp deployment. Refused: building against it would quote a fee 10x off. */
export const LP_ZAP_10BP_PROGRAM_ID = '9D2CVzKrvB8MYXZhZzRS3a7BdDBbdzVKqFd82QnVVzjA'

export function lpZapProgramId(v: string | undefined): string {
  const id = (v ?? '').trim() || LP_ZAP_1BP_PROGRAM_ID
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id)) throw new Error('LP_ZAP_PROGRAM_ID must be a base58 program id')
  if (id === LP_ZAP_10BP_PROGRAM_ID)
    throw new Error(`LP_ZAP_PROGRAM_ID ${id} is the 10 bp program; this server only charges 1 bp. Use ${LP_ZAP_1BP_PROGRAM_ID}.`)
  return id
}

export const config = {
  port: Number(env('PORT') ?? 8080),
  dataDir: env('DATA_DIR') ?? './data',

  // Robinhood Chain (4663) over dRPC. The keyed load balancer is the default;
  // RH_WSS_URL overrides it (another dRPC key, a dedicated node, ...).
  rhWss: env('RH_WSS_URL') ?? (drpcKey ? `wss://lb.drpc.live/robinhood/${drpcKey}` : undefined),
  rhHttp: env('RH_HTTP_URL') ?? (drpcKey ? `https://lb.drpc.live/robinhood/${drpcKey}` : undefined),

  // The primary Yellowstone provider can be Holosol gRPC, Helius LaserStream,
  // FluxRPC, or any compatible service. Only explicitly enabled legacy lanes race it.
  yellowstoneGrpcUrl,
  yellowstoneXToken,
  holosolFleetToken,
  yellowstoneMaxPayloadBytesPerHour: yellowstoneMaxMibPerHour * 1024 * 1024,
  heliusParsedStream: on('HELIUS_PARSED_STREAM'),
  heliusTargetedStream: on('HELIUS_TARGETED_STREAM'),
  heliusLaserstreamUrl: env('HELIUS_LASERSTREAM_URL') ?? 'https://laserstream-mainnet-ewr.helius-rpc.com',
  heliusLaserstreamMaxPayloadBytesPerHour: laserstreamMaxMibPerHour * 1024 * 1024,
  drpcGeyser: on('DRPC_GEYSER'),
  tritonGrpcUrl: env('TRITON_GRPC_URL'),
  tritonXToken: env('TRITON_X_TOKEN'),
  tritonGeyser: on('TRITON_GEYSER'),
  tritonDeshred: on('TRITON_DESHRED'),
  tritonPreconfs: on('TRITON_PRECONFS'),
  preconfsUrl: env('TRITON_PRECONFS_URL') ?? 'https://preconfs.rpcpool.com',
  // Preconfs never inherits the Dragon's Mouth token or a region list.
  preconfsToken: env('TRITON_PRECONFS_TOKEN'),
  preconfsRegions: (env('TRITON_PRECONFS_REGIONS') ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  drpcGeyserUrl: env('DRPC_GEYSER_URL'),
  drpcKey,
  solanaRpc,
  solanaWss,
  solanaStreamTransport,
  solanaRpcSecondary,
  solanaRpcFallback,
  solanaDasFallback,
  // Quote/trade reads (direct router pool state, wrap/zap/holdings balance
  // reads) can use their own endpoint so feed and metadata traffic cannot
  // rate-limit quoting. Falls back to SOLANA_RPC_URL.
  solanaQuoteRpc: env('SOLANA_QUOTE_RPC_URL') ?? solanaRpc,
  // Direct Solana routing stays behind the server; never expose RPC credentials.
  solanaRouterUrl: env('SOLANA_ROUTER_URL'),
  solanaSelfRouter: env('SOLANA_SELF_ROUTER') === '1',
  // lp-zap composer program id. Optional: when unset the direct router never
  // discovers or builds composed (multi-hop) routes.
  lpZapProgramId: lpZapProgramId(env('LP_ZAP_PROGRAM_ID')),
  solanaDasRpc: env('SOLANA_DAS_URL') === 'off' ? undefined : (env('SOLANA_DAS_URL') ?? solanaRpc),

  // Observe every program in existing traffic, before venue classification.
  // Learning is serialized in a separate durable-index worker.
  programDiscovery: env('PROGRAM_DISCOVERY') !== '0',
  composerUrl: env('COMPOSER_URL') ?? `http://127.0.0.1:${Number(env('PORT') ?? 8080)}/api/composer`,
  programDiscoveryBackfill: env('PROGRAM_DISCOVERY_BACKFILL') === '1',

  // Liquidity moves on pools and tokens older than this are counted, not stored:
  // FTL follows young liquidity, not market makers rebalancing SOL/USDC.
  youngMs: Number(env('YOUNG_HOURS') ?? 72) * 3600_000,
  retainDays: Number(env('RETAIN_DAYS') ?? 14),
}

const urlSecrets = [config.solanaRpc, config.solanaWss, config.solanaRpcSecondary, config.solanaRpcFallback, config.solanaDasFallback, config.solanaQuoteRpc, config.solanaDasRpc, env('HELIUS_WAAS_SECURE_RPC_URL'), config.heliusLaserstreamUrl, config.yellowstoneGrpcUrl, config.tritonGrpcUrl, config.drpcGeyserUrl, config.rhWss, config.rhHttp]
  .flatMap(raw => {
    if (!raw) return []
    try {
      const u = new URL(raw)
      // Helius Secure RPC uses an unkeyed URL whose unique subdomain acts as
      // the credential. Treat that hostname like a query key in log output.
      const secureHeliusHost = u.hostname.endsWith('.helius-rpc.com') &&
        !['mainnet.helius-rpc.com', 'beta.helius-rpc.com'].includes(u.hostname) ? u.hostname : ''
      return [u.username, u.password, secureHeliusHost, ...u.searchParams.values()].filter(v => v.length >= 8)
    } catch { return [] }
  })
const secrets = [drpcKey, holosolFleetToken, env('HELIUS_API_KEY'), config.yellowstoneXToken, config.tritonXToken, config.preconfsToken, ...urlSecrets].filter(Boolean) as string[]
export function redact(s: string): string {
  let out = s
  for (const k of secrets) out = out.split(k).join('***')
  return out
}
