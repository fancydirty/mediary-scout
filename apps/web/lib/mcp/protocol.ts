export const MCP_MAX_BODY_BYTES = 128 * 1024; // 128 KiB

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;

export type McpProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text: string;
}

export interface McpPromptDefinition {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: { type: "text"; text: string };
}

export interface McpServerHandlers {
  serverInfo?: { name: string; version: string };
  instructions?: string;
  listTools: () => Promise<McpToolDefinition[]> | McpToolDefinition[];
  callTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<McpToolCallResult> | McpToolCallResult;
  listResources: () => Promise<McpResourceDefinition[]> | McpResourceDefinition[];
  listResourceTemplates: () =>
    | Promise<McpResourceTemplateDefinition[]>
    | McpResourceTemplateDefinition[];
  readResource: (
    uri: string,
  ) => Promise<{ contents: McpResourceContent[] }> | { contents: McpResourceContent[] };
  listPrompts: () => Promise<McpPromptDefinition[]> | McpPromptDefinition[];
  getPrompt: (
    name: string,
    args: Record<string, string>,
  ) =>
    | Promise<{ description?: string; messages: McpPromptMessage[] }>
    | { description?: string; messages: McpPromptMessage[] };
}

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method: string;
  params?: unknown;
}

interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export class McpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpRpcError";
    this.code = code;
    this.data = data;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function negotiateProtocolVersion(requested: unknown): McpProtocolVersion {
  if (
    typeof requested === "string" &&
    (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested as McpProtocolVersion;
  }
  return SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
}

function makeErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function isValidRequestId(id: unknown): id is string | number | null {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

/** Dispatch a single parsed JSON-RPC 2.0 request/notification. Returns null for notifications. */
export async function dispatchMcpJsonRpc(
  rawMsg: unknown,
  handlers: McpServerHandlers,
): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(rawMsg)) {
    return makeErrorResponse(null, -32600, "Invalid Request");
  }
  const hasId = Object.prototype.hasOwnProperty.call(rawMsg, "id");
  const id = hasId ? rawMsg.id : undefined;

  if (hasId && !isValidRequestId(id)) {
    return makeErrorResponse(null, -32600, "Invalid Request: bad id");
  }
  if (rawMsg.jsonrpc !== "2.0" || typeof rawMsg.method !== "string" || !rawMsg.method) {
    return hasId ? makeErrorResponse(id as string | number | null, -32600, "Invalid Request") : null;
  }

  const req = rawMsg as unknown as JsonRpcRequest;
  const method = req.method;

  // Notifications have no `id` and expect no JSON-RPC response (HTTP 202 on Streamable HTTP)
  if (!hasId) {
    return null;
  }

  const reqId = id as string | number | null;
  const params = isPlainObject(req.params) ? req.params : {};

  try {
    switch (method) {
      case "initialize": {
        const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
        return {
          jsonrpc: "2.0",
          id: reqId,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: handlers.serverInfo ?? {
              name: "mediary-scout",
              version: "1.0.0",
            },
            ...(handlers.instructions ? { instructions: handlers.instructions } : {}),
          },
        };
      }
      case "ping": {
        return { jsonrpc: "2.0", id: reqId, result: {} };
      }
      case "tools/list": {
        const tools = await handlers.listTools();
        return { jsonrpc: "2.0", id: reqId, result: { tools } };
      }
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string" || !name) {
          return makeErrorResponse(reqId, -32602, "Invalid params: tool name is required");
        }
        const args = isPlainObject(params.arguments) ? params.arguments : {};
        const result = await handlers.callTool(name, args);
        return { jsonrpc: "2.0", id: reqId, result };
      }
      case "resources/list": {
        const resources = await handlers.listResources();
        return { jsonrpc: "2.0", id: reqId, result: { resources } };
      }
      case "resources/templates/list": {
        const resourceTemplates = await handlers.listResourceTemplates();
        return { jsonrpc: "2.0", id: reqId, result: { resourceTemplates } };
      }
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || !uri) {
          return makeErrorResponse(reqId, -32602, "Invalid params: resource uri is required");
        }
        const result = await handlers.readResource(uri);
        return { jsonrpc: "2.0", id: reqId, result };
      }
      case "prompts/list": {
        const prompts = await handlers.listPrompts();
        return { jsonrpc: "2.0", id: reqId, result: { prompts } };
      }
      case "prompts/get": {
        const name = params.name;
        if (typeof name !== "string" || !name) {
          return makeErrorResponse(reqId, -32602, "Invalid params: prompt name is required");
        }
        const rawArgs = isPlainObject(params.arguments) ? params.arguments : {};
        const stringArgs: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawArgs)) {
          if (typeof v === "string") {
            stringArgs[k] = v;
          } else if (v !== undefined && v !== null) {
            stringArgs[k] = String(v);
          }
        }
        const result = await handlers.getPrompt(name, stringArgs);
        return { jsonrpc: "2.0", id: reqId, result };
      }
      default: {
        return makeErrorResponse(reqId, -32601, `Method not found: ${method}`);
      }
    }
  } catch (err) {
    if (err instanceof McpRpcError) {
      return makeErrorResponse(reqId, err.code, err.message, err.data);
    }
    const message = err instanceof Error ? err.message : String(err);
    return makeErrorResponse(reqId, -32603, message || "Internal error");
  }
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 413 | 400; message: string }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, message: `Request body exceeds ${maxBytes} bytes` };
    }
  }

  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, status: 413, message: `Request body exceeds ${maxBytes} bytes` };
    }
    return { ok: true, text };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, message: `Request body exceeds ${maxBytes} bytes` };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400, message: "Failed to read request body" };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(merged) };
}

/** Handle Streamable HTTP `POST /api/mcp` JSON-RPC 2.0 dispatch. */
export async function handleMcpHttpPost(
  request: Request,
  handlers: McpServerHandlers,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  };

  const bodyResult = await readBodyWithLimit(request, MCP_MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return new Response(
      JSON.stringify(
        makeErrorResponse(null, -32600, bodyResult.message),
      ),
      {
        status: bodyResult.status,
        headers: {
          "Content-Type": "application/json",
          ...baseHeaders,
        },
      },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyResult.text);
  } catch {
    return new Response(
      JSON.stringify(makeErrorResponse(null, -32700, "Parse error")),
      {
        status: 400,
        headers: {
          "Content-Type": "application/json",
          ...baseHeaders,
        },
      },
    );
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return new Response(
        JSON.stringify(makeErrorResponse(null, -32600, "Invalid Request: empty batch")),
        {
          status: 400,
          headers: {
            "Content-Type": "application/json",
            ...baseHeaders,
          },
        },
      );
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of parsed) {
      const res = await dispatchMcpJsonRpc(item, handlers);
      if (res !== null) {
        responses.push(res);
      }
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: baseHeaders });
    }
    return new Response(JSON.stringify(responses), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...baseHeaders,
      },
    });
  }

  const singleResponse = await dispatchMcpJsonRpc(parsed, handlers);
  if (singleResponse === null) {
    return new Response(null, { status: 202, headers: baseHeaders });
  }

  return new Response(JSON.stringify(singleResponse), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...baseHeaders,
    },
  });
}
