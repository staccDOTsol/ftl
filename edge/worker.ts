// Cloudflare edge for the FTL server (replaces the Fly app `ftl-firehose`).
//
// The Node server in ../server keeps long-lived gRPC streams (Yellowstone,
// LaserStream napi client), worker threads and a node:sqlite database, none of
// which run inside a Worker isolate. So the unchanged Dockerfile runs as one
// Cloudflare Container, owned by a single Durable Object, and this Worker is the
// only way in: it routes every request and websocket to that container.
//
// Disk inside a Container is ephemeral. DATA_DIR (/data) starts empty after a
// deploy or restart; BACKFILL_HOURS refills the recent feed, but accounts,
// follows and posts stored in ftl.db do not survive a restart.

import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const INSTANCE = "standard-4"; // 4 vCPU, 12 GiB, 20 GB disk (largest offered)
const KEEPALIVE_MS = 60_000;
const READY_ATTEMPTS = 300; // up to ~5 minutes for a cold start with backfill
const SINGLETON = "primary";

type Env = Record<string, unknown> & { FTL: DurableObjectNamespace<FtlServer> };

// Every string binding (wrangler vars and secrets) is passed to the container
// as an environment variable, exactly as Fly env + Fly secrets were.
function containerEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FtlServer extends DurableObject<Env> {
  private starting: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) this.watch();
  }

  private get container(): Container {
    const c = this.ctx.container;
    if (!c) throw new Error("no container configured for FtlServer");
    return c;
  }

  private watch() {
    this.ctx.waitUntil(
      this.container.monitor().then(
        () => console.log("ftl container exited cleanly"),
        (err) => console.error("ftl container exited", err?.exitCode ?? err),
      ),
    );
  }

  private async probe(): Promise<boolean> {
    try {
      const res = await this.container
        .getTcpPort(PORT)
        .fetch("http://container/health", { signal: AbortSignal.timeout(2_000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  ensureRunning(): Promise<void> {
    if (this.container.running && !this.starting) return Promise.resolve();
    if (!this.starting) {
      this.starting = (async () => {
        if (!this.container.running) {
          const image = this.container.images.base;
          this.container.start({
            image,
            instance: INSTANCE,
            enableInternet: true,
            env: containerEnv(this.env),
          });
          this.watch();
        }
        for (let i = 0; i < READY_ATTEMPTS; i++) {
          if (await this.probe()) return;
          await sleep(1_000);
        }
        throw new Error("ftl container did not pass /health in time");
      })().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  // The firehose ingests whether or not anyone is calling it, so an alarm keeps
  // the container up and restarts it if the process exits.
  private async arm() {
    const next = Date.now() + KEEPALIVE_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > next) await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    try {
      await this.ensureRunning();
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + KEEPALIVE_MS);
    }
  }

  async keepAlive(): Promise<void> {
    await this.arm();
    this.ctx.waitUntil(this.ensureRunning().catch((e) => console.error("keepAlive", e)));
  }

  async fetch(request: Request): Promise<Response> {
    await this.arm();
    try {
      await this.ensureRunning();
    } catch (err) {
      return new Response("ftl is starting, retry shortly", {
        status: 503,
        headers: { "retry-after": "10" },
      });
    }
    const url = new URL(request.url);
    const target = new URL(url.pathname + url.search, "http://container");
    const headers = new Headers(request.headers);
    headers.delete("host");
    return this.container.getTcpPort(PORT).fetch(new Request(target, { ...cloneInit(request), headers }));
  }
}

function cloneInit(request: Request): RequestInit {
  return {
    method: request.method,
    body: request.body,
    redirect: "manual",
    // @ts-expect-error duplex is required by the runtime for streamed bodies
    duplex: request.body ? "half" : undefined,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // The server trusts only `fly-client-ip` for per-IP limits (x402 trial
    // credits, quote/holdings rate limits). The container is reachable only
    // through this Worker, so overwrite it with Cloudflare's client IP; any
    // value a client sends is discarded.
    const headers = new Headers(request.headers);
    headers.set("fly-client-ip", request.headers.get("cf-connecting-ip") ?? "unknown");
    headers.set("x-forwarded-proto", "https");
    const forwarded = new Request(request, { headers });
    return env.FTL.getByName(SINGLETON).fetch(forwarded);
  },

  // Boots the container after a deploy even before the first request.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(env.FTL.getByName(SINGLETON).keepAlive());
  },
} satisfies ExportedHandler<Env>;
