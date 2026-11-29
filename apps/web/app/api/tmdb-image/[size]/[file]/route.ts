import { NextResponse, type NextRequest } from "next/server";
import {
  isAllowedTmdbImageSize,
  isSafeTmdbImageFileName,
  mapSizeForTmdbProxy,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../../lib/demo-mode";
import {
  DEFAULT_TMDB_PROXY_BASE_URL,
  getLocalTmdbImageCache,
} from "../../../../../lib/workflow-runtime";

async function handle(
  request: NextRequest,
  context: { params: Promise<{ size: string; file: string }> },
): Promise<Response> {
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

  const cache = getLocalTmdbImageCache();
  const result = await cache.getOrFetch(size, file);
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

  const isHead = request.method.toUpperCase() === "HEAD";
  return new Response(isHead ? null : new Uint8Array(result.data), {
    status: 200,
    headers: {
      "Content-Type": result.contentType,
      "Content-Length": String(result.data.byteLength),
      "Cache-Control": "public, max-age=31536000, immutable",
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
