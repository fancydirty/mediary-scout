import {
  handleTmdbProxy,
  runScheduledModelsRefresh,
  runScheduledRefresh,
  type EdgeCacheLike,
  type KvLike,
} from "./handler";

export interface Env {
  TMDB_CACHE: KvLike;
  TMDB_READ_TOKEN: string;
  /** Optional comma/newline-separated additional TMDB read tokens for rate-limit headroom. */
  TMDB_READ_TOKENS?: string;
}

function parseExtraTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getDefaultEdgeCache(): EdgeCacheLike | undefined {
  const cachesObj = (globalThis as { caches?: { default?: EdgeCacheLike } }).caches;
  return cachesObj?.default;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx?: { waitUntil(p: Promise<unknown>): void },
  ): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const isModelsRoute = pathname === "/models" || pathname === "/models/";
    if (!env.TMDB_READ_TOKEN && !isModelsRoute) {
      return new Response("Proxy misconfigured: missing TMDB_READ_TOKEN secret", { status: 500 });
    }
    const extraTokens = parseExtraTokens(env.TMDB_READ_TOKENS);
    const edgeCache = getDefaultEdgeCache();
    return handleTmdbProxy({
      request,
      kv: env.TMDB_CACHE,
      token: env.TMDB_READ_TOKEN ?? "",
      ...(extraTokens.length > 0 ? { extraTokens } : {}),
      ...(edgeCache ? { edgeCache } : {}),
      ...(ctx ? { waitUntil: (p) => ctx.waitUntil(p) } : {}),
    });
  },

  // Daily cron (wrangler triggers.crons): pre-warm the trending feeds into KV so
  // no user open ever triggers a TMDB request. waitUntil keeps the worker alive
  // until the refresh settles.
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    const tasks: Array<Promise<unknown>> = [runScheduledModelsRefresh({ kv: env.TMDB_CACHE })];
    if (env.TMDB_READ_TOKEN) {
      tasks.push(runScheduledRefresh({ kv: env.TMDB_CACHE, token: env.TMDB_READ_TOKEN }));
    }
    ctx.waitUntil(Promise.all(tasks));
  },
};
