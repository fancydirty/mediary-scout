import { generateText, type LanguageModel } from "ai";
import {
  CUE_DECISION_SYSTEM, cueDecisionPrompt, cueTitleKey, parseCueIntent, sameCueEpisode,
  type CueIntent, type CueTitle,
} from "@media-track/workflow/sync";
import type { WorkflowRepository, WorkflowScope } from "@media-track/workflow";
import { executeCueAction, type CueActionInput } from "./execute-action";
import { portableDriveKey } from "../sync/drive-policy";
import { checkCueMovieResources, checkCueResources } from "./resource-check";
import { lookupSetup } from "./source-setup";
import { cueMediaKey, presentedCueMedia, type VerifiedCueMedia, type createCueTurnGuard } from "./turn-guard";
import { cueClaimId, cueIntentKey, type CueIntentScope } from "./approval-intent";

export interface DirectCueTurn {
  id: string;
  current: string;
  previous: string[];
  model: () => LanguageModel;
  signal: AbortSignal;
  focus?: VerifiedCueMedia | undefined;
  previousEvidence: VerifiedCueMedia[];
  allowProxyStreams: boolean;
}

const named = (item: VerifiedCueMedia): item is VerifiedCueMedia & CueTitle => !!item.title?.trim();
const refused = (message: string, status = "not_requested") => ({ ok: false, status, message });
const recentLookup = (items: VerifiedCueMedia[]) => [...items].reverse().find(item => item.lookup)?.lookup;

export function directCueActions(
  turn: DirectCueTurn, guard: ReturnType<typeof createCueTurnGuard>, repo: WorkflowRepository, workspace: WorkflowScope,
  binding: CueIntentScope = { scope: workspace, partition: "", epoch: null, side: false, userTurnId: turn.id },
) {
  const { accountId } = workspace;
  const lastLookup = recentLookup(turn.previousEvidence);
  let intent: Promise<CueIntent> | undefined;
  let dispatched = false;
  const decide = async (media: VerifiedCueMedia & CueTitle) => {
    const titles = new Map([media, ...guard.getFreshMedia(), ...turn.previousEvidence, ...(turn.focus ? [turn.focus] : [])]
      .filter(named).map(t => [cueTitleKey(t), t]));
    const context = {
      current: turn.current, previous: turn.previous, titles: [...titles.values()].slice(0, 48),
      focused: turn.focus && named(turn.focus) ? turn.focus : undefined,
      presented: presentedCueMedia(turn.previousEvidence).map(cueMediaKey),
      lastLookup: recentLookup(guard.getFreshMedia()) ?? lastLookup,
    };
    const result = await generateText({ model: turn.model(), maxRetries: 0, system: CUE_DECISION_SYSTEM,
      abortSignal: AbortSignal.any([turn.signal, AbortSignal.timeout(20_000)]), prompt: cueDecisionPrompt(context) });
    return parseCueIntent(result.text, context);
  };

  return async (input: CueActionInput, media: VerifiedCueMedia, verifiedDrive?: string) => {
    if (!named(media) || !turn.current || guard.tainted || turn.signal.aborted) {
      return refused("没有核实到本次交办，未执行。请在对话里说清要处理的作品。");
    }
    const decision = await (intent ??= decide(media)).catch(() => null);
    if (!decision) return refused("暂时没法核实这次交办，没有派单。", "unavailable");
    if (!("key" in decision)) return refused(decision.question ?? "用户没有明确交办这件事，只回答问题，不要派单。", decision.action);
    const key = cueMediaKey(media);
    if (decision.key !== key || (turn.focus && cueMediaKey(turn.focus) !== key)) {
      return refused("作品与当前交办不一致，请核实片名和年份。");
    }
    const replacing = input.action === "replace_source";
    const filling = decision.action === "acquire_episode";
    const effectiveStorageId = verifiedDrive ?? (replacing || filling ? workspace.connectedStorageId : null);
    const scope: WorkflowScope = { accountId, connectedStorageId: effectiveStorageId };
    if (replacing !== (decision.action === "replace") || (input.action === "acquire_series" && media.mediaType === "movie")) {
      return refused("当前操作与交办不一致，未执行。");
    }
    const episode = decision.episode;
    if (episode && ((input.episodeNumber !== undefined && input.episodeNumber !== episode.episodeNumber) ||
      (input.seasonNumber !== undefined && input.seasonNumber !== episode.seasonNumber) ||
      (turn.focus?.seasonNumber && turn.focus.seasonNumber !== episode.seasonNumber))) {
      return refused("集数与当前选择不一致，请核实要处理的季和集。");
    }
    if (!episode && (input.episodeNumber != null || input.seasonNumber != null)) return refused("不能把单集请求扩大到全剧。");
    if (input.storageId && input.storageId !== scope.connectedStorageId) return refused("请先选定要处理的网盘。");
    if (dispatched) return refused("没有重复派单。");
    if (decision.conditional) {
      const baseKey = cueIntentKey(binding, input.action, { ...input, ...episode, conditional: undefined });
      guard.markConditionalTarget(baseKey);
    }
    if (decision.conditional || filling) {
      let expectedDriveKey: string | undefined;
      if (scope.connectedStorageId) {
        const drive = (await repo.listConnectedStorages(accountId)).find(d => d.id === scope.connectedStorageId);
        expectedDriveKey = drive ? portableDriveKey(drive.provider, drive.providerUid) : undefined;
        if (!expectedDriveKey) {
          return {
            ...refused("找不到当前所选网盘，暂时无法核实片源，未派单。", "unavailable"),
            ...await lookupSetup(repo, accountId, { status: "unavailable" }, scope.connectedStorageId),
          };
        }
      }
      // Only a same-turn receipt can carry a private drive identity. A saved
      // episode receipt can identify the episode, but must be rechecked on a selected drive.
      let proof = guard.getLastFreshLookup();
      const stale = (result: { checkedAt: number; driveKey?: string | undefined }) =>
        result.driveKey !== expectedDriveKey || Date.now() - result.checkedAt > 60_000;
      const checkOptions = {
        accountId, repo, storageId: scope.connectedStorageId, signal: turn.signal, allowProxyStreams: turn.allowProxyStreams,
      };
      if (media.mediaType === "movie") {
        if (replacing || decision.action !== "acquire" || episode) {
          return refused("没有核实到满足条件的资源，未派单。");
        }
        if (proof && (proof.mediaType !== "movie" || cueTitleKey(proof) !== key || proof.year !== (media.year ?? null))) {
          return refused("与刚才查询的作品不一致，未派单。");
        }
        if (!proof || stale(proof)) {
          const checked = await checkCueMovieResources({
            ...checkOptions, model: turn.model(),
            target: { tmdbId: media.tmdbId, mediaType: "movie", title: media.title, originalTitle: media.originalTitle, year: media.year },
          });
          if (!("checkedAt" in checked)) {
            return { ...refused(checked.message, checked.status), ...await lookupSetup(repo, accountId, checked, scope.connectedStorageId) };
          }
          proof = { ...checked, year: media.year ?? null };
        }
      } else {
        if (!episode) return refused("没有核实到满足条件的资源，未派单。");
        proof ??= lastLookup;
        if (proof && (proof.mediaType === "movie" || cueTitleKey(proof) !== key || !sameCueEpisode(proof, episode))) {
          return refused("与刚才查询的集数不一致，未派单。");
        }
        const trackedSeason = (await repo.listTrackedSeasonStates({ accountId, connectedStorageId: null }))
          .some(s => s.title.type !== "movie" && s.title.tmdbId === media.tmdbId && s.season.seasonNumber === episode.seasonNumber);
        if (!trackedSeason) return refused("这一季尚未入库，如需追更请直接让我获取整部剧。", "not_tracked");
        if (!proof || stale(proof)) {
          const checked = await checkCueResources({
            ...checkOptions, model: turn.model(), target: { ...episode, tmdbId: media.tmdbId, mediaType: media.mediaType },
            verifiedMedia: { title: media.title, originalTitle: media.originalTitle, year: media.year },
          });
          if (!("checkedAt" in checked)) {
            return { ...refused(checked.message, checked.status), ...await lookupSetup(repo, accountId, checked, scope.connectedStorageId) };
          }
          proof = checked;
        }
      }
      if (proof.busy) return refused("这部作品正在处理，没重复派单。", "already_running");
      if (proof.obtained && (media.mediaType === "movie" || filling)) {
        return refused(media.mediaType === "movie" ? "这部电影已在片库，没重复获取。" : "这一集已在片库，没重复获取。", "already_tracked");
      }
      if (proof.driveKey !== expectedDriveKey || proof.status !== "found" || proof.count < 1) return {
        ...refused("还没查到能确认的匹配资源，没有派单。", proof.status === "found" ? "unavailable" : proof.status),
        ...await lookupSetup(repo, accountId, proof, scope.connectedStorageId),
      };
    }
    if (dispatched || guard.tainted || turn.signal.aborted) return refused("没有重复派单。");
    dispatched = true;
    const actionInput: CueActionInput = {
      action: replacing || filling ? "replace_source" : media.mediaType === "movie" ? "acquire_movie" : "acquire_series",
      tmdbId: media.tmdbId, mediaType: media.mediaType, title: media.title,
      ...(effectiveStorageId ? { storageId: effectiveStorageId } : {}),
      ...(filling ? { fillMissing: true } : {}), ...episode,
      ...(input.reason ? { reason: input.reason } : {}),
    };
    // Keep a stable, account-scoped request ID across stream retries and
    // provider-generated call IDs, including the same ID reused on another title.
    const intentKey = cueIntentKey(binding, input.action, { ...input, ...episode });
    return executeCueAction({ accountId, scope, input: actionInput,
      signal: AbortSignal.any([turn.signal, guard.directSignal]), toolCallId: cueClaimId(intentKey) });
  };
}
