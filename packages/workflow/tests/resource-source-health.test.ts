import { describe, expect, it } from "vitest";
import {
  classifySourceFailure,
  mergeSourceHealth,
  isSourceUsable,
  SourceProtocolError,
  hasRecognisedUnreachableCode,
} from "../src/resource-source-health.js";

describe("classifySourceFailure", () => {
  it("classifies connection refused as unreachable", () => {
    const e = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8899"), {
      code: "ECONNREFUSED",
    });
    expect(classifySourceFailure(e)).toBe("unreachable");
  });

  it("classifies DNS failure as unreachable", () => {
    const e = Object.assign(new Error("getaddrinfo ENOTFOUND example.invalid"), {
      code: "ENOTFOUND",
    });
    expect(classifySourceFailure(e)).toBe("unreachable");
  });

  it("classifies a timeout as unreachable", () => {
    expect(classifySourceFailure(new Error("Request timed out after 8000ms"))).toBe("unreachable");
  });

  it("classifies a incompatible JSON shape as protocol_error", () => {
    expect(classifySourceFailure(new Error("SOURCE_BAD_RESPONSE: not a source payload"))).toBe(
      "protocol_error",
    );
  });

  it("classifies SourceProtocolError by instanceof, not by message text", () => {
    // instanceof is the type-safe path; the string prefix is only a cross-process
    // fallback. Renaming the message must not downgrade protocol_error.
    expect(classifySourceFailure(new SourceProtocolError("whatever wording"))).toBe(
      "protocol_error",
    );
  });

  it("unwraps error.cause to find the socket code (undici wraps it)", () => {
    // Node fetch surfaces a flat "fetch failed" and hides ECONNREFUSED on .cause.
    // Without unwrapping, UNREACHABLE_CODES would never match in production.
    const wrapped = Object.assign(new Error("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8899"), {
        code: "ECONNREFUSED",
      }),
    });
    expect(classifySourceFailure(wrapped)).toBe("unreachable");
    // Assert the MECHANISM, not just the outcome: the fallback also returns
    // "unreachable", so without this the cause-unwrap could be deleted and the
    // test would stay green (verified by mutation).
    expect(hasRecognisedUnreachableCode(wrapped)).toBe(true);
  });

  it("falls back to unreachable for an unrecognised error rather than pretending success", () => {
    expect(classifySourceFailure(new Error("something weird"))).toBe("unreachable");
  });
});

describe("isSourceUsable", () => {
  it("treats healthy as usable", () => {
    expect(isSourceUsable({ status: "healthy", source: "connector" })).toBe(true);
  });

  it("treats unreachable and protocol_error as unusable", () => {
    expect(isSourceUsable({ status: "unreachable", source: "connector" })).toBe(false);
    expect(isSourceUsable({ status: "protocol_error", source: "connector" })).toBe(false);
  });
});

describe("mergeSourceHealth", () => {
  it("is healthy when every source answered", () => {
    const merged = mergeSourceHealth([
      { status: "healthy", source: "connector" },
      { status: "healthy", source: "prowlarr" },
    ]);
    expect(merged.status).toBe("healthy");
    expect(merged.unhealthySources).toEqual([]);
  });

  it("is degraded when some sources answered and some did not", () => {
    const merged = mergeSourceHealth([
      { status: "healthy", source: "connector" },
      { status: "unreachable", source: "prowlarr" },
    ]);
    expect(merged.status).toBe("degraded");
    expect(merged.unhealthySources).toEqual(["prowlarr"]);
  });

  it("is unreachable when no source answered", () => {
    const merged = mergeSourceHealth([
      { status: "unreachable", source: "connector" },
      { status: "protocol_error", source: "prowlarr" },
    ]);
    expect(merged.status).toBe("unreachable");
    expect(merged.unhealthySources).toEqual(["connector", "prowlarr"]);
  });

  it("preserves protocol_error when it is the single cause of a total failure", () => {
    // 「地址填错了」与「源挂了」的处置动作不同,压平成 unreachable 会把用户
    // 引向错误的排查方向 —— 这两个状态存在的全部理由就是区分它们。
    const merged = mergeSourceHealth([{ status: "protocol_error", source: "connector" }]);
    expect(merged.status).toBe("protocol_error");
    expect(merged.unhealthySources).toEqual(["connector"]);
  });

  it("falls back to unreachable when a total failure has mixed causes", () => {
    // No single actionable remedy to offer, so do not imply one.
    const merged = mergeSourceHealth([
      { status: "protocol_error", source: "connector" },
      { status: "unreachable", source: "prowlarr" },
    ]);
    expect(merged.status).toBe("unreachable");
  });

  it("names a degraded source in unhealthySources so the UI can say WHO", () => {
    // 全 degraded(没有任何源完全挂掉)时必须仍能点名是哪个源证据不完整,
    // 否则 unhealthySources: [] → 上层告警只能显示「未知」(Copilot 评审)。
    const merged = mergeSourceHealth([{ status: "degraded", source: "自建搜索源" }]);

    expect(merged.status).toBe("degraded");
    expect(merged.unhealthySources).toEqual(["自建搜索源"]);
  });

  it("is degraded (not protocol_error) when another source still answers", () => {
    const merged = mergeSourceHealth([
      { status: "healthy", source: "prowlarr" },
      { status: "protocol_error", source: "connector" },
    ]);
    expect(merged.status).toBe("degraded");
  });

  it("distinguishes zero configured sources from a successful empty search", () => {
    expect(mergeSourceHealth([])).toMatchObject({ status: "unhealthy", errorCode: "NO_SEARCH_SOURCE" });
  });
});
