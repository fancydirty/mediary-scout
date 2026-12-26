import { connection } from "next/server";
import { isDemoMode } from "../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { managedFor } from "../../lib/sync/v2-access";
import { getWorkflowRepository } from "../../lib/workflow-runtime";
import { ActiveSettingsContent } from "../settings-tabs";
import { SyncPanel } from "./sync-panel";

export async function SyncSection() {
  await connection();
  if (isDemoMode() || !await resolveCurrentIsOwner()) return null;
  const service = managedFor(getWorkflowRepository());
  const initial = await service?.accountView().catch(() => null);
  return <section id="mediary-sync">
    <ActiveSettingsContent>{initial ? <SyncPanel initialStatus={initial} /> : <p role="status">设备状态暂不可用，请稍后再试。</p>}</ActiveSettingsContent>
  </section>;
}
