import { describe, expect, it } from "vitest";
import { connectorFixture } from "../lib/connector-test-fixtures";
import { sourceImportSavedMessage } from "./source-import-form";

describe("sourceImportSavedMessage", () => {
  it("distinguishes partial paginated saves from full candidate hits and empty queries", () => {
    const found = connectorFixture({ status: "ok" });
    found.lastHealth!.outcome = "found";
    expect(sourceImportSavedMessage(found, false)).toBe("家庭连接器 已添加 · 已查到候选");
    expect(sourceImportSavedMessage(found, true)).toBe("家庭连接器 已更新 · 已查到候选");

    const empty = connectorFixture({ status: "ok" });
    empty.lastHealth!.outcome = "empty";
    expect(sourceImportSavedMessage(empty, false)).toBe("家庭连接器 已添加 · 查询成功，未命中");

    const partial = connectorFixture({ status: "degraded" });
    partial.lastHealth!.outcome = "partial";
    expect(sourceImportSavedMessage(partial, false)).toBe("家庭连接器 已添加 · 已查到部分候选（查询不完整）");
    expect(sourceImportSavedMessage({ ...partial, enabled: false }, true))
      .toBe("家庭连接器 已更新 · 已查到部分候选（查询不完整） · 仍为停用状态");

    const degradedWithoutOutcome = connectorFixture({ status: "degraded" });
    expect(sourceImportSavedMessage(degradedWithoutOutcome, false))
      .toBe("家庭连接器 已添加 · 已查到部分候选（查询不完整）");
  });
});
