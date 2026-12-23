import { connection } from "next/server";
import { headers } from "next/headers";
import { isDemoMode } from "../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { managedFor } from "../../lib/sync/v2-access";
import { tailnetPath } from "../../lib/tailnet-media";
import { getWorkflowRepository } from "../../lib/workflow-runtime";
import { SyncPanel } from "./sync-panel";

export async function SyncSection() {
  await connection();
  if (isDemoMode() || !await resolveCurrentIsOwner() || tailnetPath(await headers())) return null;
  const service = managedFor(getWorkflowRepository());
  const initial = await service?.accountView().catch(() => null);
  return <section id="mediary-sync" className="m2-card m2-form-col">
    {initial ? <SyncPanel initialStatus={initial} /> : <p role="status">设备状态暂不可用，请稍后再试。</p>}
  </section>;
}
