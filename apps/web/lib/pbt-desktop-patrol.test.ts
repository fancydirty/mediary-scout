import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";

let db: Database.Database;
const monitor = vi.fn(async () => []);

vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return {
    ...actual,
    createSqliteWorkflowRepository: () => new actual.SqliteWorkflowRepository(db),
    runScheduledType3Monitoring: monitor,
    sweepOrphanStagingDirs: async () => ({ held: false }),
  };
});

async function boot(snapshot?: Buffer) {
  db?.close();
  db = new Database(snapshot ?? ":memory:");
  vi.resetModules();
  const worker = await (await import("./background-worker")).defaultRuntime();
  await worker.recover();
  return worker;
}

afterEach(() => {
  db?.close();
  monitor.mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([false, true])("桌面在巡检中断后同日重启只补跑一次，晚间仍按计划执行（早间已完成 %s）", async (ranMorning) => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
  const at = (hour: number) => vi.setSystemTime(new Date(`2026-12-13T${String(hour).padStart(2, "0")}:00:00+08:00`));

  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 539 }), async (minutesOffline) => {
    at(6);
    const first = await boot();
    const rt = await import("./workflow-runtime");
    await rt.getWorkflowRepository().setSetting(rt.DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(["06:00", "12:00", "21:00"]));
    if (ranMorning) await first.runScheduled();

    // 只保留刚进入巡检、还没有处理任何作品时的真实数据库。之后的写入不会带进新进程。
    at(12);
    let interrupted: Buffer | undefined;
    monitor.mockImplementationOnce(async () => {
      interrupted = db.serialize();
      return [];
    });
    await first.runScheduled();
    expect(interrupted).toBeDefined();
    monitor.mockClear();
    vi.setSystemTime(Date.now() + minutesOffline * 60_000);
    const restarted = await boot(interrupted);
    await restarted.runScheduled();
    expect(monitor).toHaveBeenCalledTimes(1);
    const again = await boot(db.serialize());
    await again.runScheduled();
    expect(monitor).toHaveBeenCalledTimes(1);
    at(21);
    await again.runScheduled();
    expect(monitor).toHaveBeenCalledTimes(2);
  }), { numRuns: 5 });
});

it("旧单日巡检记录只迁移已到点的时段，重启后不吞掉晚间巡检", async () => {
  vi.stubEnv("MEDIA_TRACK_DESKTOP", "1");
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.useFakeTimers({ toFake: ["Date"] });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 6, max: 20 }), async hour => {
    monitor.mockClear();
    vi.setSystemTime(new Date(`2026-12-13T${String(hour).padStart(2, "0")}:00:00+08:00`));
    const first = await boot();
    const rt = await import("./workflow-runtime");
    const repo = rt.getWorkflowRepository();
    await repo.setSetting(rt.LAST_SWEEP_DATE_SETTING_KEY, "2026-12-13");
    await repo.setSetting(rt.DAILY_SWEEP_TIMES_SETTING_KEY, JSON.stringify(["06:00", "21:00"]));
    await first.runScheduled();
    expect(monitor).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-12-13T21:05:00+08:00"));
    const evening = await boot(db.serialize());
    await evening.runScheduled();
    expect(monitor).toHaveBeenCalledTimes(1);
    await evening.runScheduled();
    expect(monitor).toHaveBeenCalledTimes(1);
  }), { numRuns: 4 });
});
