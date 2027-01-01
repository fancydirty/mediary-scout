import { DEFAULT_ACCOUNT_ID, type WorkflowRepository } from "@media-track/workflow";

type BusyRepository = Pick<WorkflowRepository, "listAccounts" | "listActiveWorkflowRuns">;

/** Only an external worker can have a claim outside this process's in-flight
 *  counter. Keep the existing grace window for that deployment mode. */
export const HOLD_GRACE_MS = 15_000;

type Hold = { holdStartedAt: number | null; now: number };

export function inHoldGrace({ holdStartedAt, now }: Hold): boolean {
  return process.env.MEDIA_TRACK_INPROCESS_WORKER === "0" &&
    holdStartedAt !== null && now - holdStartedAt < HOLD_GRACE_MS;
}

/** True when any account has a queued or running run of any kind, including hidden
 *  `staging_recovery`. `listActiveWorkflowRuns()` with no scope only sees the default
 *  account. `acct_default` is seeded in both SQL schemas; union it in so an in-memory
 *  repository, which does not seed accounts, still sees that account's runs.
 *
 *  While the update hold is on (`holdStartedAt` set), nothing new starts, so queued
 *  runs wait for the new version and only `running` ones count after any external
 *  worker grace period. Before the hold, a queued run counts only if the
 *  worker could claim it now (a run in backoff is excluded — see `countsBeforeHold`). */
export async function hasActiveWorkflowRuns(
  repository: BusyRepository,
  hold: Hold = { holdStartedAt: null, now: 0 },
): Promise<boolean> {
  if (inHoldGrace(hold)) return true;
  const accounts = await repository.listAccounts();
  const ids = new Set(accounts.map((account) => account.id));
  ids.add(DEFAULT_ACCOUNT_ID);
  for (const accountId of ids) {
    const active = await repository.listActiveWorkflowRuns(accountId);
    const counted =
      hold.holdStartedAt === null
        ? active.filter((run) => countsBeforeHold(run, hold.now))
        : active.filter((run) => run.workflowRun.status === "running");
    if (counted.length > 0) return true;
  }
  return false;
}

/** Whether a run counts as "busy" before the hold is taken: a running run always, and a
 *  queued run only if the worker could claim it now. A queued run in backoff (future
 *  `nextAttemptAt`) is one the worker itself defers (see `claimNextQueuedWorkflowRun`),
 *  so an update must not wait for it — otherwise one run between retry attempts makes the
 *  pre-swap wait sit for the whole backoff window even on an otherwise-idle instance. */
function countsBeforeHold(
  run: Awaited<ReturnType<WorkflowRepository["listActiveWorkflowRuns"]>>[number],
  now: number,
): boolean {
  if (run.workflowRun.status === "running") return true;
  const next = run.workflowRun.nextAttemptAt;
  return next === undefined || Date.parse(next) <= now;
}
