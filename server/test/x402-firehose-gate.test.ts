import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Keypair } from '@solana/web3.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ftl-x402-firehose-gate-'))
process.env.DATA_DIR = tmp
const { db } = await import('../src/db.ts')
const { firehoseDownAndEmpty, solanaLanesConnected, FIREHOSE_DOWN_CODE } = await import('../src/x402/firehose-gate.ts')
const { handlePoolsHot } = await import('../src/x402/endpoints/pools-hot.ts')
const { gameCopyLpEndpoint, gameFeeSniperEndpoint } = await import('../src/x402/games.ts')
const { walletsTopLpsEndpoint } = await import('../src/x402/endpoints/wallets-top-lps.ts')

after(() => {
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const NOW = Date.now()
const down = { db, now: () => NOW, services: { db, now: () => NOW, lanesConnected: 0 } }
const downFn = { db, now: () => NOW, services: { db, now: () => NOW, solanaLanesConnected: () => 0 } }
const up = { db, now: () => NOW, services: { db, now: () => NOW, lanesConnected: 1 } }
const unknown = { db, now: () => NOW, services: { db, now: () => NOW } }

function code(res: { body: Record<string, unknown> }): unknown {
  return (res.body.error as Record<string, unknown> | undefined)?.code
}

test('solanaLanesConnected reads ctx, services number, services function, else null', () => {
  assert.equal(solanaLanesConnected({ lanesConnected: 2 } as never), 2)
  assert.equal(solanaLanesConnected({ services: { lanesConnected: 0 } }), 0)
  assert.equal(solanaLanesConnected({ services: { solanaLanesConnected: () => 3 } }), 3)
  assert.equal(solanaLanesConnected({ services: { solanaLanesConnected: () => { throw new Error('x') } } }), null)
  assert.equal(solanaLanesConnected({ services: {} }), null)
  assert.equal(solanaLanesConnected(undefined), null)
  assert.equal(firehoseDownAndEmpty({ services: { lanesConnected: 0 } }, 0), true)
  assert.equal(firehoseDownAndEmpty({ services: { lanesConnected: 0 } }, 5), false)
  assert.equal(firehoseDownAndEmpty({ services: { lanesConnected: 1 } }, 0), false)
  assert.equal(firehoseDownAndEmpty({ services: {} }, 0), false)
})

test('empty window with no connected lane returns unsettled 503 on all four paid reads', async () => {
  for (const ctx of [down, downFn]) {
    const hot = await handlePoolsHot({}, ctx)
    assert.equal(hot.status, 503)
    assert.equal(code(hot), FIREHOSE_DOWN_CODE)
    const copy = await gameCopyLpEndpoint.handler({}, ctx)
    assert.equal(copy.status, 503)
    assert.equal(code(copy), FIREHOSE_DOWN_CODE)
    const sniper = await gameFeeSniperEndpoint.handler({}, ctx)
    assert.equal(sniper.status, 503)
    assert.equal(code(sniper), FIREHOSE_DOWN_CODE)
    const top = await walletsTopLpsEndpoint.handler({}, ctx)
    assert.equal(top.status, 503)
    assert.equal(code(top), FIREHOSE_DOWN_CODE)
  }
})

test('empty window still returns 200 when a lane is connected or lane state is unknown', async () => {
  for (const ctx of [up, unknown]) {
    assert.equal((await handlePoolsHot({}, ctx)).status, 200)
    assert.equal((await gameCopyLpEndpoint.handler({}, ctx)).status, 200)
    assert.equal((await gameFeeSniperEndpoint.handler({}, ctx)).status, 200)
    assert.equal((await walletsTopLpsEndpoint.handler({}, ctx)).status, 200)
  }
})

test('stored events in the window are still served while lanes are down', async () => {
  const WALLET = Keypair.fromSeed(new Uint8Array(32).fill(41)).publicKey.toBase58()
  const POOL = Keypair.fromSeed(new Uint8Array(32).fill(42)).publicKey.toBase58()
  const TOKEN = Keypair.fromSeed(new Uint8Array(32).fill(43)).publicKey.toBase58()
  const SOL = 'So11111111111111111111111111111111111111112'
  db.prepare(`INSERT INTO tokens(chain,address,symbol,name,pools,funded_pools,lp_wallets,events,last_ts,score,flags) VALUES('solana',?,'GATE','Gate Token',1,1,1,1,?,50,'[]')`).run(TOKEN, NOW)
  db.prepare(`INSERT INTO pools(chain,address,venue,token,quote,fee_bps,created_ts,creator,init_tx,liq_events,funded) VALUES('solana',?,'meteora-dlmm',?,?,100,?,?,'sigInitGate',1,1)`).run(POOL, TOKEN, SOL, NOW - 60_000, WALLET)
  db.prepare(`INSERT INTO events(id,chain,kind,stage,lane,venue,ix,pool,token,quote,wallet,amounts,quote_ui,fee_bps,tx,slot,ts,flags) VALUES('gate1','solana','liq_add','confirmed','geyser-primary','meteora-dlmm','add_liquidity',?,?,?,?,'[]',5,100,'sigGate1',481049100,?,'[]')`).run(POOL, TOKEN, SOL, WALLET, NOW - 10_000)
  const hot = await handlePoolsHot({}, down)
  assert.equal(hot.status, 200)
  assert.ok(((hot.body.firehose as Record<string, number>).totalEventsInWindow) > 0)
})
