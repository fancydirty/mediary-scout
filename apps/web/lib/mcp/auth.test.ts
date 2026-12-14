import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, type WorkflowRepository } from "@media-track/workflow";

process.env.MEDIA_TRACK_POSTGRES_URL =
  process.env.MEDIA_TRACK_POSTGRES_URL || "postgres://test:test@127.0.0.1:5432/test";

let activeRepo = new InMemoryWorkflowRepository();
const repoProxy = new Proxy({} as WorkflowRepository, {
  get(_target, prop) {
    const value = Reflect.get(activeRepo, prop, activeRepo);
    return typeof value === "function" ? value.bind(activeRepo) : value;
  },
});

const testState = {
  connectHostname: null as string | null,
};

vi.mock("../workflow-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workflow-runtime")>();
  return {
    ...actual,
    getWorkflowRepository: () => repoProxy,
  };
});

vi.mock("../remote-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../remote-access")>();
  return {
    ...actual,
    resolveInstanceConnectHostname: vi.fn(async () => testState.connectHostname),
  };
});

import { authenticateMcpRequest } from "./auth";
import { resolveCanonicalMcpOrigin, validateMcpOriginHeader } from "./origin";

describe("MCP Static Bearer auth & Origin validation", () => {
  const prevEnv = { ...process.env };

  beforeEach(async () => {
    activeRepo = new InMemoryWorkflowRepository();
    testState.connectHostname = null;
    delete process.env.MEDIA_TRACK_AGENT_TOKEN;
    delete process.env.MEDIA_TRACK_PUBLIC_BASE_URL;
    delete process.env.MEDIA_TRACK_TRUST_PROXY;
    delete process.env.MEDIA_TRACK_MCP_ALLOWED_ORIGINS;
    await activeRepo.createAccount({
      id: "acct_owner",
      username: "owner",
      passwordHash: "",
      groupId: null,
      isOwner: true,
      createdAt: "2026-12-01T00:00:00.000Z",
    });
  });

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  it("returns stealth 404 when no static token is configured", async () => {
    const req = new Request("https://scout.example.com/api/mcp", {
      method: "POST",
      headers: { authorization: "Bearer anything" },
    });
    const res = await authenticateMcpRequest(req, "https://scout.example.com");
    expect(res).toEqual({
      ok: false,
      status: 404,
      headers: { "Cache-Control": "no-store" },
      error: "not found",
    });
  });

  it("returns 401 when bearer is missing or wrong, and succeeds with valid static token", async () => {
    await activeRepo.setSetting("agent_api_token", "secret-token-123");

    const unauth = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp", { method: "POST" }),
      "https://scout.example.com",
    );
    expect(unauth).toEqual({
      ok: false,
      status: 401,
      headers: {
        "WWW-Authenticate": "Bearer",
        "Cache-Control": "no-store",
      },
      error: "unauthorized",
    });

    const wrong = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" },
      }),
      "https://scout.example.com",
    );
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.status).toBe(401);

    const valid = await authenticateMcpRequest(
      new Request("https://scout.example.com/api/mcp", {
        method: "POST",
        headers: { authorization: "Bearer secret-token-123" },
      }),
      "https://scout.example.com",
    );
    expect(valid).toEqual({
      ok: true,
      mode: "static_bearer",
      accountId: "acct_owner",
    });
  });

  it("resolves canonical origin from Connect hostname or forwarded headers and enforces Origin allowlist", async () => {
    testState.connectHostname = "mybox.mediaryconnect.app";
    const connectOrigin = await resolveCanonicalMcpOrigin(
      new Request("https://mybox.mediaryconnect.app/api/mcp", {
        method: "POST",
        headers: {
          "cf-ray": "9a1b2c3d4e5f-NRT",
          host: "mybox.mediaryconnect.app",
        },
      }),
    );
    expect(connectOrigin).toBe("https://mybox.mediaryconnect.app");

    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", {
          method: "POST",
          headers: { origin: "https://mybox.mediaryconnect.app" },
        }),
        connectOrigin,
      ),
    ).toBe(true);

    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", {
          method: "POST",
          headers: { origin: "https://attacker.example" },
        }),
        connectOrigin,
      ),
    ).toBe(false);

    process.env.MEDIA_TRACK_MCP_ALLOWED_ORIGINS = "https://claude.ai, https://agent.meta.ai";
    expect(
      validateMcpOriginHeader(
        new Request("http://127.0.0.1:3000/api/mcp", {
          method: "POST",
          headers: { origin: "https://claude.ai" },
        }),
        connectOrigin,
      ),
    ).toBe(true);
  });
});
