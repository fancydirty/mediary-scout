import { ShieldCheck } from "lucide-react";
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
      <div className="mb-5">
        <h2 className="m2-card-title">
          <ShieldCheck size={17} aria-hidden className="shrink-0 text-[var(--m2-ink-2)]" />
          <span>多端零知识同步</span>
        </h2>
        <p className="m2-card-note">片库、观影进度、本地字幕与 Cue 记忆经本机端到端加密后多端自动合并，云端仅存密文</p>
      </div>
      <SyncPanel key={`${initialStatus.enabled}:${initialStatus.vaultId ?? ""}:${initialStatus.serverUrl}`} initialStatus={initialStatus} />
    </section>
  );
}
