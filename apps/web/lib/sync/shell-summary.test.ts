import { expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID, InMemoryWorkflowRepository } from "@media-track/workflow";
import { managedSession } from "./v2-access";
import { shellSummary } from "./shell-summary";

it("projects the same device and lock state for every authenticated default-account request", async () => {
  const summary = vi.fn(async () => ({ access: { view: "locked", cause: "expired" }, enabled: true, devices: [{ slot:"private-device" }] }));
  const repo = Object.assign(new InMemoryWorkflowRepository(), { [managedSession]: { summary } });
  expect(await shellSummary(repo, "acct_unauthenticated")).toBeNull();
  expect(summary).not.toHaveBeenCalled();
  expect(await shellSummary(repo, DEFAULT_ACCOUNT_ID)).toMatchObject({ access: {view:"locked"}, roster:[], used:0 });
  expect(summary).toHaveBeenCalledOnce();
});
