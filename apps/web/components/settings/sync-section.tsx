import { connection } from "next/server";
import { isDemoMode } from "../../lib/demo-mode";
import { resolveCurrentIsOwner } from "../../lib/settings-attention-server";
import { getSyncStatusSnapshot } from "../../lib/sync";
import { SyncPanel } from "./sync-panel";

export async function SyncSection() {
  await connection();
  if (isDemoMode() || !(await resolveCurrentIsOwner())) return null;

  const initialStatus = await getSyncStatusSnapshot(undefined, { probeRemote: false });
  return (
    <section id="mediary-sync" className="m2-card m2-form-col">
      <SyncPanel key={`${initialStatus.enabled}:${initialStatus.cinemaRole}:${initialStatus.vaultId ?? ""}:${initialStatus.serverUrl}`} initialStatus={initialStatus} />
    </section>
  );
}
