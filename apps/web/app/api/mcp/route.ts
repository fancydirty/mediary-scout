import { connection, type NextRequest } from "next/server";
import { authenticateMcpRequest } from "../../../lib/mcp/auth";
import { resolveCanonicalMcpOrigin, validateMcpOriginHeader } from "../../../lib/mcp/origin";
import { handleMcpHttpPost, type McpServerHandlers } from "../../../lib/mcp/protocol";
import {
  getMcpPrompt,
  listMcpPrompts,
  listMcpResources,
  listMcpResourceTemplates,
  readMcpResource,
} from "../../../lib/mcp/resources";
import { createMcpToolsHandler } from "../../../lib/mcp/tools";

function corsHeadersForValidatedOrigin(request: NextRequest | Request): Record<string, string> {
  const rawOrigin = request.headers.get("origin")?.trim();
  if (!rawOrigin) {
    return {};
  }
  return {
    "Access-Control-Allow-Origin": rawOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "WWW-Authenticate",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function forbiddenOriginResponse(): Response {
  return new Response(JSON.stringify({ error: "forbidden_origin" }), {
    status: 403,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function methodNotAllowedResponse(request: NextRequest | Request): Response {
  return new Response(JSON.stringify({ error: "method_not_allowed" }), {
    status: 405,
    headers: {
      "Content-Type": "application/json",
      Allow: "POST, OPTIONS",
      "Cache-Control": "no-store",
      ...corsHeadersForValidatedOrigin(request),
    },
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  await connection();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);
  if (!validateMcpOriginHeader(request, canonicalOrigin)) {
    return forbiddenOriginResponse();
  }

  const corsHeaders = corsHeadersForValidatedOrigin(request);
  const auth = await authenticateMcpRequest(request, canonicalOrigin);
  if (!auth.ok) {
    return new Response(JSON.stringify({ error: auth.error }), {
      status: auth.status,
      headers: {
        "Content-Type": "application/json",
        ...auth.headers,
        ...corsHeaders,
      },
    });
  }

  const tools = createMcpToolsHandler(auth.accountId);
  const handlers: McpServerHandlers = {
    serverInfo: {
      name: "mediary-scout",
      version: "1.0.0",
    },
    instructions:
      "Mediary Scout personal media library & cloud acquisition MCP server. " +
      "Use search_media before acquire_media when ambiguous; use inspect_title to check episodes, files, messages, and subtitles.",
    listTools: tools.listTools,
    callTool: tools.callTool,
    listResources: () => listMcpResources(),
    listResourceTemplates: () => listMcpResourceTemplates(),
    readResource: (uri) => readMcpResource(uri, auth.accountId),
    listPrompts: () => listMcpPrompts(),
    getPrompt: (name, args) => getMcpPrompt(name, args),
  };

  return handleMcpHttpPost(request, handlers, corsHeaders);
}

export async function GET(request: NextRequest): Promise<Response> {
  await connection();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);
  if (!validateMcpOriginHeader(request, canonicalOrigin)) {
    return forbiddenOriginResponse();
  }
  return methodNotAllowedResponse(request);
}

export async function DELETE(request: NextRequest): Promise<Response> {
  await connection();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);
  if (!validateMcpOriginHeader(request, canonicalOrigin)) {
    return forbiddenOriginResponse();
  }
  return methodNotAllowedResponse(request);
}

export async function OPTIONS(request: NextRequest): Promise<Response> {
  await connection();
  const canonicalOrigin = await resolveCanonicalMcpOrigin(request);
  if (!validateMcpOriginHeader(request, canonicalOrigin)) {
    return forbiddenOriginResponse();
  }
  return new Response(null, {
    status: 204,
    headers: {
      Allow: "POST, OPTIONS",
      "Cache-Control": "no-store",
      ...corsHeadersForValidatedOrigin(request),
    },
  });
}
