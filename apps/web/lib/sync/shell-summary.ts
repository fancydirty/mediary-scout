import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";
import { isDemoMode } from "../demo-mode";
import { tailnetPath } from "../tailnet-media";
import { deviceSummary } from "./device-summary";
import { managedFor } from "./v2-access";

/** Called only by request-time loaders, after authentication. No remote
 * probes, full library queries or registration on a standalone instance. */
export async function shellSummary(repo: WorkflowRepository, accountId: string, headers: Headers) {
  if (isDemoMode() || accountId !== DEFAULT_ACCOUNT_ID || tailnetPath(headers)) return null;
  const service = managedFor(repo);
  if (!service) return null;
  return deviceSummary(await service.summary());
}
