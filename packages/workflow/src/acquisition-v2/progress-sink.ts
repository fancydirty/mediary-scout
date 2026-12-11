import type { WorkflowRunProgress } from "../domain.js";
import type { WorkflowRepository } from "../repository.js";
import { phaseProgress, type AgentPhase, type AgentToolEvent } from "./activity.js";

interface InFlightEntry {
  toolName: string;
  activity: string;
  phase: AgentPhase;
}

/**
 * Build the per-tool-call progress sink the runner wires into the agent loop.
 *
 * Guarantees (§3.2.3):
 *  1. Silent events (`readSkill`) never write the user-facing banner.
 *  2. In-flight tool tracking: when multiple tools execute in parallel in one turn,
 *     a fast tool finishing while another tool is still running re-asserts the
 *     most recent still-in-flight tool's start banner rather than overwriting it
 *     with an end message.
 *  3. `end` events do not increment `stepsInPhase`, and `percent` stays monotonic.
 *  4. Ordered + latest-wins DB write serializer: starts the first write
 *     synchronously when idle, coalesces rapid intermediate updates while a write
 *     is in flight, and always persists the latest state last without out-of-order
 *     overwrites. Errors are swallowed.
 */
export function makeProgressSink(input: {
  repository: Pick<WorkflowRepository, "updateWorkflowRunProgress">;
  workflowRunId: string;
  accountId?: string | undefined;
  neededHint?: number;
  now?: () => string;
}): (event: AgentToolEvent) => void {
  const now = input.now ?? (() => new Date().toISOString());
  const needed = input.neededHint ?? 0;
  let percent = 0;
  let obtained = 0;
  let currentPhase: AgentPhase | null = null;
  let stepsInPhase = 0;

  let seq = 0;
  const inFlight = new Map<number, InFlightEntry>();

  let writing = false;
  let pendingProgress: WorkflowRunProgress | null = null;

  const dispatchWrite = (progress: WorkflowRunProgress): void => {
    writing = true;
    let writeTask: Promise<unknown>;
    try {
      writeTask = Promise.resolve(
        input.accountId === undefined
          ? input.repository.updateWorkflowRunProgress(input.workflowRunId, progress)
          : input.repository.updateWorkflowRunProgress(input.workflowRunId, progress, input.accountId),
      );
    } catch {
      writeTask = Promise.resolve();
    }
    void writeTask
      .catch(() => {
        // Progress is a display nicety; never let its write failure surface.
      })
      .finally(() => {
        if (pendingProgress !== null) {
          const next = pendingProgress;
          pendingProgress = null;
          dispatchWrite(next);
        } else {
          writing = false;
        }
      });
  };

  const enqueueWrite = (progress: WorkflowRunProgress): void => {
    if (!writing) {
      dispatchWrite(progress);
    } else {
      pendingProgress = progress;
    }
  };

  return (event: AgentToolEvent) => {
    if (event.stage === "end") {
      for (const [key, item] of inFlight) {
        if (item.toolName === event.toolName) {
          inFlight.delete(key);
          break;
        }
      }
      if (inFlight.size > 0) {
        const active = Array.from(inFlight.values()).at(-1)!;
        enqueueWrite({
          activity: active.activity,
          phase: active.phase,
          percent,
          updatedAt: now(),
          ...(needed > 0 ? { obtained, needed } : {}),
        });
        return;
      }
      if (event.silent === true || !event.activity) {
        return;
      }
      const endSubFraction =
        event.phase === "mark" && needed > 0
          ? obtained / needed
          : event.phase === currentPhase && stepsInPhase > 0
            ? stepsInPhase / (stepsInPhase + 2)
            : 0;
      percent = Math.max(percent, phaseProgress(event.phase, endSubFraction));
      enqueueWrite({
        activity: event.activity,
        phase: event.phase,
        percent,
        updatedAt: now(),
        ...(needed > 0 ? { obtained, needed } : {}),
      });
      return;
    }

    if (event.silent === true) {
      return;
    }

    if (event.toolName === "__recovery") {
      inFlight.clear();
    } else if (!event.toolName.startsWith("__")) {
      seq += 1;
      inFlight.set(seq, {
        toolName: event.toolName,
        activity: event.activity,
        phase: event.phase,
      });
    }

    if (event.toolName === "markObtained") {
      const codes = Array.isArray(event.args.codes) ? event.args.codes : [];
      const episodeCodes = Array.isArray(event.args.episodes)
        ? event.args.episodes.map((episode) =>
            episode && typeof episode === "object" ? (episode as { code?: unknown }).code : undefined,
          )
        : [];
      const uniqueEpisodes = new Set(
        [...codes, ...episodeCodes].filter(
          (code): code is string => typeof code === "string" && code.trim().length > 0 && code !== "MOVIE",
        ),
      );
      obtained += uniqueEpisodes.size;
    }

    if (event.phase !== currentPhase) {
      currentPhase = event.phase;
      stepsInPhase = 0;
    }
    stepsInPhase += 1;
    const subFraction =
      event.phase === "mark" && needed > 0 ? obtained / needed : stepsInPhase / (stepsInPhase + 2);
    percent = Math.max(percent, phaseProgress(event.phase, subFraction));
    enqueueWrite({
      activity: event.activity,
      phase: event.phase,
      percent,
      updatedAt: now(),
      ...(needed > 0 ? { obtained, needed } : {}),
    });
  };
}
