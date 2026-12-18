import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  ConnectorManifestSchema, ConnectorMediaReplySchema, ConnectorSearchRequestSchema,
  ConnectorSubtitleFileSchema, ConnectorSubtitleReplySchema, parseSourcePackage,
} from "../src/index.js";

const root = new URL("../../../skills/mediary-sources/", import.meta.url);
const run = promisify(execFile);

it("rejects a live, reparented connector that still belongs to the assistant's Linux session", async () => {
  const guide = await readFile(new URL("references/deploy.md", root), "utf8");
  const check = guide.match(/\x60{3}sh\s+(ps -p "\$SERVICE_PID"[^\n]*)\s*\x60{3}/)?.[1];
  expect(check).toBeDefined();
  expect(await readFile(new URL("SKILL.md", root), "utf8")).toContain("references/deploy.md#核对服务生命周期");
  if (process.platform === "win32") return;
  // Replay the Linux ps columns, including a missing listener and a zombie.
  const observe = (row: string) => run("sh", ["-c", `ps() { printf '%s\\n' "$ROW"; }\n${check}`],
    { env: { PATH: process.env.PATH, SERVICE_PID: "501", ROW: row } });
  await expect(observe("501 1 501 Ss")).resolves.toMatchObject({ stderr: "" });
  for (const row of ["501 1 420 S", "501 1 501 Zs", "420 1 420 Ss", ""]) {
    await expect(observe(row)).rejects.toMatchObject({ code: 1 });
  }
});

it("checks a definition against independent upstream data, including optional zeroes, without echoing the data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mediary-mapping-"));
  const path = join(dir, "definition.json");
  const doc = {
    protocol: "mediary-source", schemaVersion: 1, id: "sample", name: "测试", version: "1.0.0", channels: ["magnet"], auth: "none",
    request: { method: "GET", path: "/lookup", fields: { keyword: "q" } },
    response: { success: { path: "meta.ok", equals: true }, results: "data.rows", total: "meta.total",
      fields: { title: "label", infoHash: "record.hash", seeders: "record.live" } },
  };
  const hit = { label: "sensitive-test-label", record: { hash: "a".repeat(40), live: 0 } };
  const raw = { meta: { ok: true, total: 1 }, data: { rows: [hit] } };
  const script = fileURLToPath(new URL("scripts/check-mapping.mjs", root));
  const check = (input: unknown) => {
    const task = run(process.execPath, [script, path], { env: {}, timeout: 6000 });
    task.child.stdin!.end(JSON.stringify(input));
    return task;
  };
  try {
    await writeFile(path, JSON.stringify(doc));
    const result = await check(raw);
    expect(result.stdout).toContain("seeders");
    expect(result.stdout + result.stderr).not.toContain(hit.label);
    for (const invalid of [
      { ...raw, meta: { ok: false, total: 1 } }, { ...raw, meta: { ok: true } },
      { meta: { ok: true, total: 0 }, data: { rows: [] } },
      { ...raw, data: { rows: [{ ...hit, record: { hash: "a".repeat(40), live: "0" } }] } },
    ]) {
      await expect(check(invalid)).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.not.stringContaining(hit.label) });
    }
    const wrong = structuredClone(doc);
    wrong.response.fields.seeders = "live";
    await writeFile(path, JSON.stringify(wrong));
    await expect(check(raw)).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("seeders") });
    await writeFile(path, JSON.stringify({ ...doc, response: { results: "$", fields: doc.response.fields } }));
    await expect(check([hit])).resolves.toMatchObject({ stderr: "" });
    const mixed = { ...doc, channels: ["magnet", "uc"], response: {
      results: "$", fields: { ...doc.response.fields, channel: "type", url: "link", password: "pin" },
    } };
    const share = { type: "uc", label: "样片", link: "https://drive.uc.cn/s/SampleOnly", pin: "" };
    await writeFile(path, JSON.stringify(mixed));
    const rows = [{ ...hit, type: "magnet" }, share];
    await expect(check(rows)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("password") });
    await expect(check([...rows, { ...share, pin: "test" }])).resolves.toMatchObject({ stderr: "" });
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}, 30_000);

it("accepts the public sample and all published v1 wire examples using the production parser", async () => {
  const sample = parseSourcePackage(await readFile(new URL("assets/archive.mediary.json", root), "utf8"));
  expect(sample).toHaveLength(1);
  expect(new Set(sample[0]!.samples?.map(s => s.expect))).toEqual(new Set(["empty", "failed", "partial", "found"]));
  const guide = await readFile(new URL("references/connector-v1.md", root), "utf8");
  const blocks = Array.from(guide.matchAll(/```json\s+([\s\S]+?)\s*```/g), m => JSON.parse(m[1]!));
  const schemas = [ConnectorManifestSchema, ConnectorSearchRequestSchema, ConnectorMediaReplySchema,
    ConnectorMediaReplySchema, ConnectorSubtitleReplySchema, ConnectorSubtitleFileSchema];
  expect(blocks).toHaveLength(schemas.length);
  schemas.forEach((schema, i) => expect(schema.parse(blocks[i])).toEqual(blocks[i]));
});

it("the distributed helper only uses the discovery route and never follows redirects or prints credentials", async () => {
  const key = "private-read-fixture";
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.method + " " + req.url);
    if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    if (req.url === "/api/agent/discovery") return res.end(JSON.stringify({ sources: [] }));
    if (req.url?.endsWith("runId=redirect")) return res.writeHead(302, { location: "/elsewhere" }).end();
    res.end(JSON.stringify({ attempts: [], untrusted: key }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("No listener");
    const invoke = async (...args: string[]) => run(process.execPath, [fileURLToPath(new URL("scripts/discover.mjs", root)), ...args], {
      env: { MEDIARY_BASE_URL: "http://127.0.0.1:" + addr.port, MEDIA_TRACK_DISCOVERY_TOKEN: key },
      timeout: 8000,
    });
    expect(JSON.parse((await invoke("list")).stdout)).toEqual({ sources: [] });
    for (const args of [["trace", "redirect"], ["trace", "echo"], ["acquire"]]) {
      await expect(invoke(...args)).rejects.toMatchObject({
        code: args[0] === "trace" ? 1 : 2, stdout: "", stderr: expect.not.stringContaining(key),
      });
    }
    expect(calls).toEqual(["GET /api/agent/discovery", "GET /api/agent/discovery?runId=redirect", "GET /api/agent/discovery?runId=echo"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);

it("runs the published loopback checks against real requests and rejects misleading successful replies", async () => {
  const key = "local-test-only";
  const share = { kind: "share", title: "样片", brand: "115", url: "https://115.com/s/SAMPLE" };
  const magnet = { kind: "magnet", title: "索引", infoHash: "0".repeat(40) };
  let mode = "normal";
  let fetches = 0;
  const server = createServer(async (req, res) => {
    const reply = (data: unknown) => res.end(JSON.stringify(data));
    if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/studio/manifest.json") return reply({
      protocol: "mediary-connector", protocolVersion: 1, name: "本地", version: "1.0.0",
      capabilities: { media: mode === "caption-example" ? [] : mode === "media-example" ? ["115"] : ["115", "magnet"],
        ...(mode === "typed" ? { mediaQuery: { types: ["movie", "tv", "anime"] } } : {}),
        ...(mode === "requires-imdb" ? { subtitleQuery: { requires: ["imdbId"] } } : {}),
        subtitles: mode === "media-example" ? "none" : "text-v1" },
    });
    if (req.method !== "POST") return res.writeHead(405).end();
    const chunks = [];
    for await (const piece of req) chunks.push(piece);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === "/studio/subtitles/fetch") {
      fetches++;
      if (input.ref === "unavailable") return res.writeHead(422).end();
      if (input.ref !== "sample") return res.writeHead(404).end();
      return reply({ filename: "sample.zh.srt", text: mode === "html" ? "<html>海风</html>" :
        "1\n00:00:01,000 --> 00:00:02,000\n海风吹过\n" });
    }
    if (["空", "测试空结果"].includes(input.keyword)) return reply({ status: "ok", results: [] });
    if (["异常", "测试异常", "测试上游异常"].includes(input.keyword)) return reply({ status: "fault", reason: "upstream", results: [] });
    if (req.url === "/studio/subtitles/search") return reply({ status: "ok", results: [{
      ref: ["不可用", "错误页"].includes(input.keyword) ? "unavailable" : "sample",
      title: mode === "keyword-as-label" ? input.keyword : "字幕", lang: "zh",
    }] });
    if (req.url !== "/studio/search") return res.writeHead(404).end();
    if (input.keyword === "测试命中") return reply({ status: "ok", results: [share, { ...share, url: share.url + "2" }] });
    if (input.keyword === "测试翻页") return reply({ status: "ok", results: [share,
      { ...share, title: mode === "duplicate-page" ? share.title : "第二页样片", url: share.url + "3" }] });
    if (input.keyword === "测试翻页中断") return reply({ status: mode === "false-complete" ? "ok" : "degraded", reason: "timeout", results: [share] });
    if (input.keyword === "蓝色灯塔") return reply({ status: "ok", results: [
      { ...share, title: "蓝色灯塔的幕后" },
      { ...share, title: mode === "keyword-only" ? "蓝色灯塔的幕后" : "The Blue Beacon", url: share.url + "4" },
    ] });
    if (input.keyword === "部分") return reply({ status: "degraded", reason: "truncated", results: [share] });
    if (mode === "empty") return reply({ status: "ok", results: [] });
    if (mode === "wrong-channel") return reply({ status: "ok", results: [magnet] });
    if (mode === "redirect") return res.writeHead(302, { location: "/outside" }).end();
    return reply({ status: "ok", results: input.channels?.includes("115") ? [share] : [magnet] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("No listener");
    const check = (inputs: unknown[], url = "http://127.0.0.1:" + addr.port + "/studio") => {
      const child = run(process.execPath, [fileURLToPath(new URL("scripts/check-connector.mjs", root))], {
        env: { MEDIARY_TEST_URL: url, MEDIARY_TEST_TOKEN: key }, timeout: 8000,
      });
      child.child.stdin!.end(JSON.stringify(inputs));
      return child;
    };
    const media = [
      { request: { keyword: "档案", channels: ["115"] }, expect: { status: "ok", counts: { "115": 1 } } },
      { request: { keyword: "空" }, expect: { status: "ok", counts: {} } },
      { request: { keyword: "异常" }, expect: { status: "fault", reason: "upstream", counts: {} } },
      { request: { keyword: "部分" }, expect: { status: "degraded", reason: "truncated", counts: { "115": 1 } } },
      { request: { keyword: "索引", channels: ["magnet"] }, expect: { status: "ok", counts: { magnet: 1 } } },
    ];
    const captions = [
      { target: "subtitles", request: { keyword: "片名" }, expect: { status: "ok", count: 1, firstTitle: "字幕", textIncludes: "海风" } },
      { target: "subtitles", request: { keyword: "不可用" }, expect: { status: "ok", count: 1, rejectFile: true } },
      { target: "subtitles", request: { keyword: "空" }, expect: { status: "ok", count: 0 } },
      { target: "subtitles", request: { keyword: "异常" }, expect: { status: "fault", reason: "upstream", count: 0 } },
    ];
    const all = [...media, ...captions];
    await expect(check(media.slice(0, 4))).rejects.toMatchObject({ code: 1 });
    const success = await check(all);
    expect(success.stdout.trim().split("\n")).toHaveLength(all.length);
    expect(success.stdout + success.stderr).not.toContain(key);
    expect(fetches).toBe(2);
    const pages = [
      { request: { keyword: "测试翻页", channels: ["115"] }, expect: { status: "ok", counts: { "115": 2 }, includesTitle: "第二页样片" } },
      { request: { keyword: "测试翻页中断", channels: ["115"] }, expect: { status: "degraded", reason: "timeout", counts: { "115": 1 } } },
      { request: { keyword: "蓝色灯塔", channels: ["115"] }, expect: { status: "ok", counts: { "115": 2 }, includesTitle: "The Blue Beacon" } },
    ];
    await check([...all, ...pages]);
    for (mode of ["duplicate-page", "false-complete", "keyword-only"]) await expect(check([...all, ...pages])).rejects.toMatchObject({ code: 1 });
    mode = "normal";
    for (const kind of ["empty", "wrong-channel", "html", "redirect", "keyword-as-label"]) {
      mode = kind;
      await expect(check(all)).rejects.toMatchObject({ code: 1, stderr: expect.not.stringContaining(key) });
    }
    for (const kind of ["typed", "requires-imdb"]) {
      mode = kind;
      await expect(check(all)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("主机") });
      const mediaContext = { mediaType: "movie", tmdbId: 26, imdbId: "tt0000026" };
      await expect(check(all.map(c => ({ ...c, request: { ...c.request, mediaContext } }))))
        .resolves.toMatchObject({ stderr: "" });
    }
    mode = "normal";
    await expect(check(all, "https://example.invalid")).rejects.toMatchObject({ code: 1 });
    await expect(check([...media.slice(1), ...captions])).rejects.toMatchObject({ code: 1 });
    await expect(check(media)).rejects.toMatchObject({ code: 1 });
    await expect(check([...media, ...captions.slice(1)])).rejects.toMatchObject({ code: 1 });
    // A provider with inline content should reject error pages at search time.
    await expect(check([...all, { target: "subtitles", request: { keyword: "不可用" },
      expect: { status: "fault", reason: "protocol", count: 0 } }])).rejects.toMatchObject({ code: 1 });

    const guide = await readFile(new URL("references/verify.md", root), "utf8");
    const examples = Array.from(guide.matchAll(/```json\s+([\s\S]+?)\s*```/g), m => JSON.parse(m[1]!));
    expect(examples).toHaveLength(2);
    expect(examples[0]).toContainEqual(pages[2]);
    for (const [index, sample] of examples.entries()) {
      mode = index === 0 ? "media-example" : "caption-example";
      expect((await check(sample)).stdout.trim().split("\n")).toHaveLength(sample.length);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 30_000);
