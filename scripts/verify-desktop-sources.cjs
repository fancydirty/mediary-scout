// Windows CI only. Boot the production Next bundle with the real Electron main,
// but keep the profile, desktop discovery file and fixture service in this job.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createServer } = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const root = path.resolve(__dirname, "..");
const test = { keyword: "巡影测试片", channels: ["quark"] };
const accessKey = "fixture-source-key";
const passcode = "F4kE";
const cookie = "fixture-drive-cookie";
const fixtureLink = "https://pan.quark.cn/s/FixtureOnly";
const secondLink = "https://pan.quark.cn/s/OtherFixture";
let stage = "runner checks";

function service(requests) {
  return createServer(async (req, res) => {
    const send = data => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (req.method === "GET" && ["/manifest.json", "/.well-known/mediary-connector.json"].includes(req.url)) {
      return res.writeHead(404).end();
    }
    if (req.method === "GET" && req.url === "/api/health" && !req.headers.authorization) {
      return send({ status: "ok", auth_enabled: true, channels_count: 1, plugins_enabled: true, plugin_count: 1 });
    }
    if (req.method === "GET" && req.url === "/other/manifest.json") {
      return send({ protocol: "mediary-connector", protocolVersion: 1, name: "Fixture B", version: "1.0.0",
        capabilities: { media: ["quark"], subtitles: "none" } });
    }
    if (req.method === "POST" && req.headers.authorization === "Bearer " + accessKey) {
      let text = "";
      req.setEncoding("utf8");
      for await (const chunk of req) text += chunk;
      if (req.url === "/other/search" && JSON.parse(text).keyword === test.keyword) {
        requests.searches++;
        return send({ status: "ok", results: [{ kind: "share", brand: "quark", url: secondLink, title: test.keyword + " B" }] });
      }
      if (req.url === "/api/auth/verify") return send({ valid: true });
      if (req.url === "/api/search" && JSON.parse(text).kw === test.keyword) {
        requests.searches++;
        return send({ code: 0, data: { total: 1, results: [{
          title: [test.keyword, fixtureLink, ...(requests.reflect ? [accessKey] : []), passcode].join(" "),
          links: [{ type: "quark", url: fixtureLink, password: passcode }],
        }] } });
      }
    }
    requests.rejected++;
    res.writeHead(400).end();
  });
}

function checkNoOrders(db) {
  for (const table of ["tracked_seasons", "workflow_runs", "transfer_attempts", "episode_copies", "resource_snapshots"]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n, 0, table);
  }
}

async function run() {
  assert.equal(process.platform, "win32");
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const { _electron } = require("playwright");
  const { DatabaseSync } = require("node:sqlite");
  const home = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, "mediary-desktop-"));
  const profile = path.join(home, "profile");
  fs.mkdirSync(profile);
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    TEMP: home, TMP: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, QA_PROFILE: profile,
    MEDIA_TRACK_STORAGE_ADAPTER: "fake", MEDIA_TRACK_SEARCH_PROVIDER: "demo", MEDIA_TRACK_WORKFLOW_ADAPTER: "connector",
    MEDIA_TRACK_AGENT_ADAPTER: "vercel-ai", MEDIA_TRACK_INPROCESS_WORKER: "0", MEDIA_TRACK_REMOTE_ACCESS: "0",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  const requests = { searches: 0, rejected: 0, reflect: false };
  const server = service(requests);
  let sourceId, secondId;
  try {
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const baseUrl = "http://127.0.0.1:" + server.address().port;
    for (const restart of [false, true]) {
      stage = restart ? "relaunch" : "first launch";
      const app = await _electron.launch({ args: [__filename], cwd: root, env, timeout: 90_000 });
      let db;
      try {
        const page = await app.firstWindow({ timeout: 90_000 });
        page.setDefaultTimeout(25_000);
        assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), profile);
        const manifest = JSON.parse(fs.readFileSync(path.join(home, ".mediary", "agent.json"), "utf8"));
        assert.match(manifest.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.match(manifest.token, /^[a-f0-9]{64}$/);
        assert.ok(fs.existsSync(path.join(profile, "mediary.db")));
        db = new DatabaseSync(path.join(profile, "mediary.db"));
        db.exec("PRAGMA busy_timeout=5000");
        checkNoOrders(db);

        function safe(text) {
          for (const secret of [manifest.token, accessKey, cookie, passcode, fixtureLink, secondLink, "127.0.0.1", "ms_setup_"]) {
            assert.ok(!text.includes(secret), "sensitive output");
          }
        }
        async function cli(operation, body, expectedExit = 0) {
          stage = (restart ? "after restart " : "") + operation;
          const before = requests.searches;
          const args = ["skills/mediary-sources/scripts/setup.mjs", operation, "--desktop"];
          if (operation === "search") args.push("--candidates");
          const task = promisify(execFile)(process.execPath, args, { cwd: root, env, windowsHide: true, timeout: 85_000 });
          task.child.stdin.end(body ? JSON.stringify(body) : "");
          const { stdout, stderr, code = 0 } = await task.catch(error => {
            if (typeof error.code !== "number") throw error;
            return error;
          });
          safe(stdout + stderr);
          assert.equal(code, expectedExit);
          if (operation === "doctor") assert.equal(requests.searches, before);
          else assert.ok(requests.searches > before, "expected an actual query");
          assert.equal(requests.rejected, 0);
          return JSON.parse(stdout);
        }
        // Next can stream a second, hidden copy outside the active tabpanel.
        const panel = page.getByRole("tabpanel", { name: "网盘与片源" }).locator("#sources");
        const panelCopy = panel.getByRole("button", { name: "复制给编程助手" });
        const dialog = page.getByRole("dialog");
        const copy = dialog.getByRole("button", { name: "复制给编程助手" });
        if (!restart) {
          stage = "first-run entry order";
          await page.waitForURL(manifest.baseUrl + "/welcome");
          const choices = page.locator(".m2-cinema-choice");
          await choices.nth(2).waitFor();
          assert.equal(await choices.count(), 3);
          assert.match(await choices.first().innerText(), /先用这台电脑 \/ NAS/);
          assert.match(await choices.nth(1).innerText(), /免费体验 7 天多端同步/);
          assert.match(await choices.nth(2).innerText(), /登录已有影院账号/);
          assert.equal(await page.getByText("连接已有影院").count(), 0);
          assert.equal(await page.getByText("复制给编程助手").count(), 0);
          await choices.first().click();
          await page.waitForURL(manifest.baseUrl + "/settings");
          await panel.waitFor();
          assert.equal(await panelCopy.count(), 0);
          const empty = await cli("doctor");
          assert.deepEqual(empty.environment, { desktop: true, role: "standalone" });
          assert.deepEqual([empty.drives, empty.sources], [[], []]);

          // Simulate just the result of a Quark login, without contacting a drive.
          stage = "seed isolated drive";
          assert.equal(db.prepare(`INSERT INTO connected_storages
            (id, account_id, provider, provider_uid, payload, root_cid, movies_cid, tv_cid, anime_cid, created_at)
            SELECT 'qa',id,'quark','test-user',?,'1','2','3','4',? FROM accounts WHERE is_owner=1`)
            .run(JSON.stringify({ cookie }), new Date().toISOString()).changes, 1);
          await page.reload();
          assert.match(await panel.innerText(), /夸克/);
          await panel.getByRole("button", { name: "接入指引" }).click();
          await dialog.getByRole("button", { name: /使用编程助手/ }).click();
          await copy.waitFor();
          const missing = await cli("doctor");
          assert.deepEqual(missing.channels, test.channels);
          assert.deepEqual(missing.drives[0].issues, ["missing"]);
          stage = "copy actual desktop prompt";
          await app.evaluate(({ clipboard }) => clipboard.clear());
          await copy.click();
          await dialog.getByRole("button", { name: "已复制", exact: true }).waitFor();
          const prompt = await app.evaluate(({ clipboard }) => clipboard.readText());
          safe(prompt);
          assert.match(prompt, /mediary-sources/);
          assert.match(prompt, /--desktop\b/);
          assert.doesNotMatch(prompt, /--ticket|--admin|\b[a-f0-9]{64}\b/);
          await dialog.getByRole("button", { name: "查看指令" }).click();
          assert.ok(await dialog.locator("textarea[readonly]").inputValue() === prompt);
          const install = { kind: "connector", baseUrl, accessKey, test };
          requests.reflect = true;
          const rejected = await cli("install", install, 1);
          assert.equal(rejected.saved, false);
          assert.equal(rejected.check.media.status, "failed");
          assert.deepEqual((await cli("doctor")).sources, []);
          requests.reflect = false;
          const result = await cli("install", install);
          assert.ok(result.saved && result.verified && result.source.enabled);
          assert.equal(result.source.kind, "connector");
          sourceId = result.source.id;
          assert.ok(sourceId);
          const second = await cli("install", { kind: "connector", baseUrl: baseUrl + "/other", accessKey, test });
          assert.ok(second.saved && second.verified && second.source.enabled);
          secondId = second.source.id;
          assert.ok(secondId && secondId !== sourceId);
          await page.reload();
        } else {
          await page.locator('nav[aria-label="主导航"]').waitFor();
          await page.goto(manifest.baseUrl + "/settings");
        }
        stage = "installed source in settings";
        assert.equal(await panelCopy.count(), 0);
        assert.doesNotMatch(await panel.innerText(), /pansou|haisou/i);
        await panel.getByRole("button", { name: /影院连接器/ }).click();
        const row = dialog.locator("li").filter({ hasText: "自定义搜索服务" });
        const fixtureB = dialog.locator("li").filter({ hasText: "Fixture B" });
        await row.getByText("已查到候选", { exact: true }).waitFor({ state: "attached" });
        await fixtureB.getByText("已查到候选", { exact: true }).waitFor({ state: "attached" });
        assert.equal(await row.count(), 1);
        assert.equal(await fixtureB.count(), 1);
        assert.equal(await dialog.locator("li").filter({ hasText: "已查到候选" }).count(), 2);
        assert.doesNotMatch(await dialog.innerText(), /pansou|haisou/i);
        assert.equal(await copy.count(), 0);
        const ready = await cli("doctor");
        assert.deepEqual(ready.sources.map(source => [source.id, source.enabled, source.revision]), [[sourceId, true, 1], [secondId, true, 1]]);
        assert.deepEqual(ready.drives[0].configured, test.channels);
        const verified = await cli("verify", { sourceId, ...test });
        assert.equal(verified.verified, true);
        assert.deepEqual(verified.check.media.matched, test.channels);
        const searched = await cli("search", { sourceIds: [sourceId], ...test });
        assert.equal(searched.status, "found");
        assert.equal(searched.total, 1);
        assert.deepEqual(searched.matched, test.channels);
        assert.ok(searched.candidates[0].title.startsWith(test.keyword));
        assert.deepEqual(searched.candidates[0].origins, [{ sourceId }]);
        const merged = await cli("search", test);
        assert.equal(merged.status, "found");
        assert.equal(merged.total, 2);
        assert.deepEqual(merged.candidates.map(c => c.origins[0].sourceId).sort(), [sourceId, secondId].sort());
        assert.ok(merged.candidates.some(c => c.title === test.keyword + " B"));
        checkNoOrders(db);
        const drive = db.prepare("SELECT status, payload FROM connected_storages WHERE id = 'qa'").get();
        assert.equal(drive.status, "active");
        // The fixture inserts a legacy row after startup. The next launch
        // must migrate it without breaking the live queries checked above.
        if (restart) {
          assert.match(JSON.parse(drive.payload).sealed, /^mediary:vault:v1:/);
          assert.ok(!drive.payload.includes(cookie));
        } else assert.equal(JSON.parse(drive.payload).cookie, cookie);
        const secrets = db.prepare("SELECT value FROM account_settings WHERE key LIKE 'discovery:v1:secret:%'").all();
        assert.equal(secrets.length, 2);
        for (const { value } of secrets) {
          assert.match(value, /^mediary:vault:v1:/);
          assert.ok(!value.includes(accessKey));
        }
        console.log(restart ? "Windows restart and re-query passed." : "Windows onboarding, copy and source setup passed.");
      } finally {
        db?.close();
        await app.close();
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  }
}

if (process.versions.electron) {
  const { app, dialog } = require("electron");
  assert.equal(path.dirname(process.env.QA_PROFILE), os.homedir());
  app.setPath("userData", process.env.QA_PROFILE);
  app.setPath("sessionData", process.env.QA_PROFILE);
  app.setPath("home", os.homedir());
  app.disableHardwareAcceleration();
  dialog.showErrorBox = () => app.quit();
  require("../apps/desktop/dist/main.js");
} else {
  run().catch(error => {
    // Never pass through an assertion diff, CLI output or a renderer dump from a failed test.
    const line = error.stack?.match(/verify-desktop-sources\.cjs:\d+:\d+/)?.[0] ?? "runtime";
    console.error(`Windows source smoke test failed at ${stage} (${line}).`);
    process.exitCode = 1;
  });
}
