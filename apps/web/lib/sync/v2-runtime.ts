import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_ACCOUNT_ID, type StorageExecutor, type WorkflowRepository } from "@media-track/workflow";
import type { Decision } from "@media-track/workflow/sync";
import { ManagedCinema } from "./v2";
import { primaryRepository } from "./v2-database";
import { CinemaError, machineClock, managedFor } from "./v2-access";
import { desktopKeys, protectedFiles, syncBuild } from "./v2-protection";

// Next instrumentation, server actions and routes may have distinct module
// graphs. They must share the same mount, cancellation signal and serial queue.
const runtime = Symbol.for("mediary.sync.v2.runtime");
const shared = globalThis as typeof globalThis & {
  [runtime]?: ManagedCinema;
  __mediaryDownloadLinkCache?: { clear(): void };
  __mediaryDirectoryTreeCache?: { clear(): void };
  __mediaryCatalogCache?: { invalidate(accountId?: string): void };
  __mediaryLocalTmdbImageCache?: unknown;
  __mediaryVirtualEmbyActiveAborts?: Map<string, { controller: AbortController; scanning: boolean }>;
  __mediaryVirtualEmbyBackfillJobs?: { clear(): void };
};

function invalidate() {
  shared.__mediaryDownloadLinkCache?.clear();
  shared.__mediaryDirectoryTreeCache?.clear();
  shared.__mediaryCatalogCache?.invalidate();
  delete shared.__mediaryCatalogCache;
  delete shared.__mediaryLocalTmdbImageCache;
  for (const scan of shared.__mediaryVirtualEmbyActiveAborts?.values() ?? []) scan.controller.abort();
  shared.__mediaryVirtualEmbyBackfillJobs?.clear();
}

export function createProfile(factory: () => WorkflowRepository, sqlitePath?: string, connectionString?: string) {
  if (process.env.NODE_ENV !== "test" && shared[runtime]) return shared[runtime].repository;
  const raw = factory();
  const desktop = process.env.MEDIA_TRACK_DESKTOP === "1";
  const privatePipe = desktop && process.env.MEDIARY_SYNC_DESKTOP_PIPE === "1";
  const dataDir = resolve(process.env.MEDIA_TRACK_DATA_DIR?.trim() || (sqlitePath ? dirname(sqlitePath) : ".mediary-data"));
  const keys = desktop ? desktopKeys : protectedFiles(process.env.MEDIA_TRACK_DATA_DIR ? join(dataDir, ".sync-keys") : "");
  const testFixture = process.env.NODE_ENV === "test" && !privatePipe &&
    process.env.MEDIARY_MASTER_KEY === undefined && process.env.MEDIARY_MASTER_KEY_FILE === undefined &&
    (!raw.migrateCredentials || (sqlitePath === ":memory:" && (!process.env.MEDIA_TRACK_DATA_DIR || !process.getuid)));
  const local = testFixture ? raw : primaryRepository(raw, desktop ? desktopKeys : protectedFiles(join(dataDir, ".vault-keys")));
  let version = 0;
  const send = (decision: Decision, partition: string, now: number, requestId?: string) => {
    if (!privatePipe || !process.connected || !process.send) return;
    const { access } = decision;
    const elapsed = Number(process.hrtime.bigint() / 1_000_000n);
    const frame = { view: access.view, partition, version: ++version,
      ...(access.view === "cinema" ? { role: access.role,
        ...(access.role !== "host" ? { deadline: elapsed + access.until - now } : {}) } : {}) };
    process.send({ type: "sync:permit", requestId, frame });
  };
  const service = new ManagedCinema({ local, profile: DEFAULT_ACCOUNT_ID, dataDir, keys, ...syncBuild(),
    ...(connectionString ? { connectionString } : {}), surface: desktop ? "desktop" : "nas",
    onSubtitleChange: () => {
      if (privatePipe && process.connected) process.send?.({ type: "sync:subtitles" });
    },
    clock: machineClock(), invalidate, invalidateCatalog: id => shared.__mediaryCatalogCache?.invalidate(id), onDecision: send });
  if (process.env.NODE_ENV !== "test") shared[runtime] = service;
  if (privatePipe && process.send) process.on("message", (msg: { type?: string; requestId?: string; online?: boolean } | null) => {
    if (msg?.type !== "sync:authorize" || !msg.requestId) return;
    void service.playbackPermit(msg.online === true).then(({ decision, scope, now }) => send(decision, scope, now, msg.requestId),
      () => process.send?.({ type: "sync:permit", requestId: msg.requestId,
        frame: { version: ++version, partition: "unknown", view: "locked" } }));
  });
  return service.repository;
}

const mutating = new Set<keyof StorageExecutor>([
  "createDirectory", "renameFile", "transfer", "flattenDirectory", "deleteFiles", "removeDirectory", "moveFiles",
]);

const storageRunContext = new AsyncLocalStorage<string>();
export function withStorageRunId<T>(runId: string | undefined, fn: () => T): T {
  return runId ? storageRunContext.run(runId, fn) : fn();
}

/** Fence every side-effecting method on the existing six-drive interface.
 * Calls stay bound to their real class instance, including cleanup budgets. */
export function guardedStorage<T extends StorageExecutor>(storage: T, repo: WorkflowRepository | null, boundRunId?: string) {
  const service = managedFor(repo);
  if (!service) return storage;
  const signal = service.signal;
  return new Proxy(storage, {
    get(target, prop) {
      const method = Reflect.get(target, prop, target);
      if (typeof method !== "function") return method;
      if (mutating.has(prop as keyof StorageExecutor)) return (...args: unknown[]) => {
        const argRun = args[0] && typeof args[0] === "object"
          ? (args[0] as { workflowRunId?: string }).workflowRunId : undefined;
        const run = boundRunId ?? argRun ?? storageRunContext.getStore();
        return service.write(() => Reflect.apply(method, target, args), signal, run);
      };
      if (prop === "apiCallBudget" || prop === "apiCallCount") return method.bind(target);
      return async (...args: unknown[]) => {
        if (signal.aborted) throw new CinemaError("partition_changed", 403);
        await service.currentRepository();
        if (signal.aborted) throw new CinemaError("partition_changed", 403);
        return Reflect.apply(method, target, args);
      };
    },
  });
}
