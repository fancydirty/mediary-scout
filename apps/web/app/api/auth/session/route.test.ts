import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { bindTestMembership } from "../../../../lib/sync/test-membership";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async (load) => ({
  ...(await load<typeof import("next/server")>()),
  connection: async () => undefined,
}));
vi.mock("../../../../lib/demo-mode", () => ({ isDemoMode: () => false }));
vi.mock("../../../../lib/remote-identity", () => ({
  deviceKey: (id: string) => id.padEnd(43, "x").slice(0, 43),
  revokeRemoteBrowsers: vi.fn(async () => undefined),
}));
vi.mock("../../../../lib/workflow-runtime", async () => {
  const actual = await vi.importActual<typeof import("../../../../lib/workflow-runtime")>(
    "../../../../lib/workflow-runtime",
  );
  return {
    currentBrowser: vi.fn(async () => null),
    getWorkflowRepository: vi.fn(() => ({})),
    requireAuthenticatedAccountId: vi.fn(async () => "acct_default"),
    UnauthenticatedAccountError: actual.UnauthenticatedAccountError,
  };
});

import { DELETE } from "./route";
import * as runtime from "../../../../lib/workflow-runtime";
import { revokeRemoteBrowsers } from "../../../../lib/remote-identity";

function del(contentType: string, body: string): NextRequest {
  return new NextRequest("http://localhost:3000/api/auth/session", {
    method: "DELETE",
    headers: {
      "content-type": contentType,
      origin: "http://localhost:3000",
      host: "localhost:3000",
    },
    body,
  });
}

describe("DELETE /api/auth/session", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(runtime.getWorkflowRepository).mockReturnValue(new InMemoryWorkflowRepository());
  });

  it.each(["viewer", "standby", "quarantined"] as const)("prevents a former host from revoking browsers as %s", async role => {
    bindTestMembership(runtime.getWorkflowRepository(), role);
    expect((await DELETE(del("application/json", JSON.stringify({ key: "a".repeat(43) })))).status).toBe(403);
    expect(revokeRemoteBrowsers).not.toHaveBeenCalled();
  });

  it("accepts case-insensitive JSON content-type with parameters", async () => {
    const key = "a".repeat(43);
    const res = await DELETE(del("Application/JSON ; charset=utf-8", JSON.stringify({ key })));
    expect(res.status).toBe(200);
    expect(revokeRemoteBrowsers).toHaveBeenCalledWith(expect.anything(), { key });
  });

  it("maps oversized DELETE payloads to 413 instead of 400", async () => {
    const res = await DELETE(del("application/json", JSON.stringify({ key: "x".repeat(300) })));
    expect(res.status).toBe(413);
    expect(revokeRemoteBrowsers).not.toHaveBeenCalled();
  });

  it("keeps 400 for malformed JSON bodies", async () => {
    const res = await DELETE(del("application/json", "{not-json"));
    expect(res.status).toBe(400);
    expect(revokeRemoteBrowsers).not.toHaveBeenCalled();
  });
});
