import { connection, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import {
  SELECTION_PREFERENCE_MAX_LENGTH,
  cleanSelectionPreferenceForPrompt,
  normalizeSelectionPreference,
  resolveRuntimeSelectionPreference,
} from "@media-track/workflow";
import { isDemoMode } from "../../../../lib/demo-mode";
import { isSameOriginMutation } from "../../../../lib/subtitle-api-auth";
import {
  PREFERRED_LANGUAGE_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  SELECTION_PREFERENCE_SETTING_KEY,
  UnauthenticatedAccountError,
  getAccountScopedSettings,
  getWorkflowRepository,
  readRawSelectionPreference,
  requireAuthenticatedAccountId,
} from "../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

const PREFERRED_LANGUAGE_VALUES = ["中文", "English", "日本語", "한국어", "any"] as const;

const SavePreferencesSchema = z
  .object({
    preferredLanguage: z.enum(PREFERRED_LANGUAGE_VALUES).optional(),
    selectionPreference: z.string().optional(),
    qualityWatchMode: z.enum(["4k", "1080p", "any"]).optional(),
  })
  .refine(
    (data) =>
      data.preferredLanguage !== undefined ||
      data.selectionPreference !== undefined ||
      data.qualityWatchMode !== undefined,
    { message: "请至少提供一项需要保存的偏好" },
  );

export interface MusePreferencesResponse {
  preferredLanguage: string;
  selectionPreference: string;
  qualityPreference: "high" | "medium" | "any";
  isCustomSelection: boolean;
  isNeverSaved: boolean;
}

async function readPreferencesPayload(accountId: string): Promise<MusePreferencesResponse> {
  const repository = getWorkflowRepository();
  const scoped = getAccountScopedSettings(accountId, repository);
  const [rawLang, savedSelection, rawQuality] = await Promise.all([
    scoped.getSetting(PREFERRED_LANGUAGE_SETTING_KEY),
    readRawSelectionPreference(scoped),
    scoped.getSetting(QUALITY_PREFERENCE_SETTING_KEY),
  ]);

  const trimmedLang = rawLang?.trim() ?? "";
  const preferredLanguage = trimmedLang === "any" ? "any" : trimmedLang || "中文";

  const trimmedQuality = rawQuality?.trim() ?? "";
  const qualityPreference: "high" | "medium" | "any" =
    trimmedQuality === "high" || trimmedQuality === "medium" ? trimmedQuality : "any";

  const runtimeSelection = resolveRuntimeSelectionPreference({
    savedSelection,
    legacyQuality: rawQuality,
  });
  const isCustomSelection = Boolean(runtimeSelection);
  const isNeverSaved = savedSelection === null || savedSelection === undefined;

  return {
    preferredLanguage,
    // Always reflect the honest runtime-applied custom selection text ("" when unset or cleared)
    // so the UI never displays an unpersisted template as if it were active in DB.
    selectionPreference: runtimeSelection ?? "",
    qualityPreference,
    isCustomSelection,
    isNeverSaved,
  };
}

export async function GET() {
  await connection();
  if (isDemoMode()) {
    return NextResponse.json<MusePreferencesResponse>(
      {
        preferredLanguage: "中文",
        selectionPreference: "",
        qualityPreference: "any",
        isCustomSelection: false,
        isNeverSaved: true,
      },
      { headers: NO_STORE },
    );
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
    }
    throw error;
  }

  const payload = await readPreferencesPayload(accountId);
  return NextResponse.json<MusePreferencesResponse>(payload, { headers: NO_STORE });
}

export async function PUT(request: NextRequest) {
  await connection();
  if (!isSameOriginMutation(request)) {
    return NextResponse.json({ error: "跨站写入请求已被拦截" }, { status: 403, headers: NO_STORE });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return NextResponse.json({ error: "请求必须使用 JSON 格式" }, { status: 415, headers: NO_STORE });
  }
  if (isDemoMode()) {
    return NextResponse.json({ error: "演示站只读" }, { status: 403, headers: NO_STORE });
  }

  let accountId: string;
  try {
    accountId = await requireAuthenticatedAccountId();
  } catch (error) {
    if (error instanceof UnauthenticatedAccountError) {
      return NextResponse.json({ error: "请先登录" }, { status: 401, headers: NO_STORE });
    }
    throw error;
  }

  const raw = await request.json().catch(() => null);
  const parsed = SavePreferencesSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: "偏好参数格式无效" }, { status: 400, headers: NO_STORE });
  }

  const { preferredLanguage, selectionPreference, qualityWatchMode } = parsed.data;
  if (selectionPreference !== undefined) {
    const normalized = normalizeSelectionPreference(selectionPreference);
    if (normalized.length > SELECTION_PREFERENCE_MAX_LENGTH) {
      return NextResponse.json(
        { error: `选源要求最多 ${SELECTION_PREFERENCE_MAX_LENGTH} 字（当前 ${normalized.length} 字）` },
        { status: 400, headers: NO_STORE },
      );
    }
  }

  const repository = getWorkflowRepository();
  if (preferredLanguage !== undefined) {
    await repository.setAccountSetting(accountId, PREFERRED_LANGUAGE_SETTING_KEY, preferredLanguage);
  }
  if (qualityWatchMode !== undefined) {
    const mappedQuality =
      qualityWatchMode === "4k" ? "high" : qualityWatchMode === "1080p" ? "medium" : "";
    await repository.setAccountSetting(accountId, QUALITY_PREFERENCE_SETTING_KEY, mappedQuality);
    if (selectionPreference === undefined) {
      await repository.setAccountSetting(accountId, SELECTION_PREFERENCE_SETTING_KEY, "");
    }
  }
  if (selectionPreference !== undefined) {
    const cleaned = cleanSelectionPreferenceForPrompt(selectionPreference);
    await repository.setAccountSetting(accountId, SELECTION_PREFERENCE_SETTING_KEY, cleaned);
  }

  const payload = await readPreferencesPayload(accountId);
  return NextResponse.json({ ok: true, ...payload }, { headers: NO_STORE });
}
