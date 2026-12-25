import { managedFor, mediaDenial } from "../../../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  isAllowedTmdbImageSize,
  isSafeTmdbImageFileName,
  mapSizeForTmdbProxy,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  DEFAULT_TMDB_PROXY_BASE_URL,
  getLocalTmdbImageCache, getWorkflowRepository,
} from "../../../../../lib/workflow-runtime";

async function handle(
  request: NextRequest,
  context: { params: Promise<{ size: string; file: string }> },
): Promise<Response> {
  await connection();
  const { size, file } = await context.params;
  if (!isAllowedTmdbImageSize(size) || !isSafeTmdbImageFileName(file)) {
    return new Response("Not Found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }

  // Read-only Vercel demo site has ephemeral serverless FS — redirect straight to
  // the author's CF Worker image proxy (works in mainland China without burning
  // Vercel function bandwidth).
  if (isDemoMode()) {
    const proxyBase = (process.env.TMDB_PROXY_BASE_URL?.trim() || DEFAULT_TMDB_PROXY_BASE_URL).replace(/\/+$/, "");
    const mapped = mapSizeForTmdbProxy(size);
    return NextResponse.redirect(`${proxyBase}/img/t/p/${mapped}/${file}`, {
      status: 302,
      headers: { "Cache-Control": "public, max-age=86400" },
    });
  }

  const repo = getWorkflowRepository();
  const denied = await mediaDenial(repo);
  if (denied) return denied;
  const managed = managedFor(repo);
  const signal = managed?.signal;
  const scope = managed?.mediaScope;
  const requested = request.nextUrl.searchParams.get("v");
  const changed = () => new Response(null, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  if (requested !== null && requested !== scope) return changed();
  const cacheControl = managed?.attached ? "private, no-store" : "public, max-age=31536000, immutable";
  const cache = getLocalTmdbImageCache();
  const isHead = request.method.toUpperCase() === "HEAD";
  if (isHead) {
    const head = await cache.headMeta(size, file);
    const lost = await mediaDenial(repo);
    if (lost || signal?.aborted || managed?.mediaScope !== scope) return lost ?? changed();
    if (head.kind === "invalid" || head.kind === "not_found") {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    if (head.kind === "upstream_error") {
      return new Response(null, { status: 502, headers: { "Cache-Control": "no-store" } });
    }
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": head.contentType,
        ...(head.contentLength !== null ? { "Content-Length": String(head.contentLength) } : {}),
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
        "X-Image-Cache": head.source === "disk" ? "DISK-HIT" : `${head.source.toUpperCase()}-HEAD`,
      },
    });
  }

  const result = await cache.getOrFetch(size, file);
  const lost = await mediaDenial(repo);
  if (lost || signal?.aborted || managed?.mediaScope !== scope) return lost ?? changed();
  if (result.kind === "invalid" || result.kind === "not_found") {
    return new Response("Not Found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (result.kind === "upstream_error") {
    return new Response("Image upstream unavailable", {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    });
  }

  return new Response(new Uint8Array(result.data), {
    status: 200,
    headers: {
      "Content-Type": result.contentType,
      "Content-Length": String(result.data.byteLength),
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "X-Image-Cache": result.source === "disk" ? "DISK-HIT" : `${result.source.toUpperCase()}-MISS`,
    },
  });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ size: string; file: string }> },
) {
  return handle(request, context);
}

export async function HEAD(
  request: NextRequest,
  context: { params: Promise<{ size: string; file: string }> },
) {
  return handle(request, context);
}
