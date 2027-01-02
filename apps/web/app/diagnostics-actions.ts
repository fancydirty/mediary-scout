"use server";

import { revalidatePath } from "next/cache";
import type { PulsePayloadV1 } from "../lib/diagnostics/pulse-schema";

export async function saveTelemetryOptInAction(
  enabled: boolean,
): Promise<{ ok: boolean; enabled: boolean; message: string }> {
  if (typeof enabled !== "boolean") {
    return { ok: false, enabled: false, message: "无效的诊断开关参数。" };
  }
  const { isDemoMode } = await import("../lib/demo-mode");
  if (isDemoMode()) {
    return { ok: false, enabled: false, message: "演示模式下不支持更改此项设置。" };
  }
  const { getWorkflowRepository, requireAuthenticatedAccountId, UnauthenticatedAccountError } =
    await import("../lib/workflow-runtime");
  const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
  try {
    await requireAuthenticatedAccountId();
  } catch (err) {
    if (err instanceof UnauthenticatedAccountError) {
      return { ok: false, enabled: false, message: err.message };
    }
    throw err;
  }
  if (!(await resolveCurrentIsOwner())) {
    return { ok: false, enabled: false, message: "仅站主可修改本机匿名诊断设置。" };
  }

  const { disableTelemetryOptIn, enableTelemetryOptIn } = await import(
    "../lib/diagnostics/pulse"
  );
  const repo = getWorkflowRepository();
  const result = enabled
    ? await enableTelemetryOptIn(repo)
    : await disableTelemetryOptIn(repo);
  revalidatePath("/settings");
  return {
    ok: result.ok,
    enabled: result.enabled,
    message: result.message,
  };
}

export async function previewPulsePayloadAction(): Promise<
  | {
      ok: true;
      endpoint: string;
      persistedInstallId: boolean;
      optIn: boolean;
      envDisabled: boolean;
      payload: PulsePayloadV1;
    }
  | { ok: false; message: string }
> {
  const { isDemoMode } = await import("../lib/demo-mode");
  if (isDemoMode()) {
    return { ok: false, message: "演示模式下不生成诊断预览。" };
  }
  const { getWorkflowRepository, requireAuthenticatedAccountId, UnauthenticatedAccountError } =
    await import("../lib/workflow-runtime");
  const { resolveCurrentIsOwner } = await import("../lib/settings-attention-server");
  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (err) {
    if (err instanceof UnauthenticatedAccountError) {
      return { ok: false, message: err.message };
    }
    throw err;
  }
  if (!(await resolveCurrentIsOwner())) {
    return { ok: false, message: "仅站主可查看本机诊断数据。" };
  }

  const { buildPulsePreview } = await import("../lib/diagnostics/pulse");
  const preview = await buildPulsePreview({
    repo: getWorkflowRepository(),
    accountId,
  });
  return {
    ok: true,
    ...preview,
  };
}
