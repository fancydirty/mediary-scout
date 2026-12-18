#!/usr/bin/env node
// Exercise a developer's own loopback test service. No connection to a Mediary installation is required.
const channels = ["115", "quark", "uc", "123", "guangya", "tianyi", "magnet"];
const reasons = ["auth", "protocol", "rate_limited", "no_source", "unsupported_context", "timeout", "upstream", "truncated"];
class CheckFailed extends Error {}
function check(ok, message) {
  if (!ok) throw new CheckFailed(message);
}
const record = x => x && typeof x === "object" && !Array.isArray(x);
const positive = x => Number.isSafeInteger(x) && x > 0;
async function read(stream, limit) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    check(size <= limit, "数据过大");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
}

function counts(values) {
  check(record(values), "缺少 counts");
  for (const [key, n] of Object.entries(values)) check(channels.includes(key) && positive(n), "通道名或预期数量无效");
  return channels.map(key => values[key] ?? 0);
}

// A direct call can succeed even though the manifest prevents the host from
// issuing that request. Check the advertised conditions for positive cases.
function checkQuery(input, query, captions) {
  const ctx = input.mediaContext;
  if (ctx !== undefined) {
    check(positive(ctx.tmdbId) && ["movie", "tv", "anime"].includes(ctx.mediaType), "主机需要作品类型和有效 TMDB 编号");
    check(ctx.mediaType !== "movie" || ctx.season === undefined, "主机查询电影不带季集");
  }
  if (query?.types) check(ctx && query.types.includes(ctx.mediaType),
    "当前 types 声明会让主机跳过这次查询。支持只给片名时请省略 types");
  for (const key of query?.requires ?? []) {
    check((key === "episode" ? input.episode : ctx?.[key]) !== undefined, "缺少声明要求的查询条件，主机会跳过");
  }
  if (input.episode !== undefined) {
    check(positive(input.episode) && Number.isSafeInteger(ctx?.season) && ctx.season >= 0, "主机查单集需要有效的季号和集号");
    check(captions ? query?.episode !== false : query?.episode || query?.requires?.includes("episode"),
      "主机不会按当前声明发送集号");
  }
}

function mediaHits(input, expect, results, media) {
  const requested = input.channels ?? media;
  check(Array.isArray(requested) && requested.every(key => channels.includes(key)), "请求通道无效");
  const expected = counts(expect.counts);
  const actual = {};
  for (const hit of results) {
    check(typeof hit?.title === "string" && hit.title.trim(), "标题缺失");
    const key = hit.kind === "magnet" ? "magnet" : hit.kind === "share" && hit.brand !== "magnet" ? hit.brand : null;
    check(media.includes(key) && requested.includes(key), "出现未声明或未请求的通道");
    if (key === "magnet") check(typeof hit.infoHash === "string" && /^(?:[0-9a-f]{40}|[a-z2-7]{32})$/i.test(hit.infoHash), "哈希格式错误");
    else check(typeof hit.url === "string" && /^https?:\/\//i.test(hit.url), "缺少分享地址");
    actual[key] = (actual[key] ?? 0) + 1;
  }
  const observed = counts(actual);
  if (expect.includesTitle !== undefined) {
    check(typeof expect.includesTitle === "string" && expect.includesTitle.trim() &&
      results.some(hit => hit.title === expect.includesTitle), "未读到指定样例标题，请检查翻页和字段映射");
  }
  check(observed.every((n, j) => n === expected[j]), channels.flatMap((c, j) =>
    observed[j] === expected[j] ? [] : [c + " 预期 " + expected[j] + "，实际 " + observed[j]]).join("，"));
  return Object.keys(actual);
}

async function subtitleHits(request, expect, results) {
  check(results.length === expect.count, "字幕数量与预期不符");
  if (expect.firstTitle !== undefined) check(results[0]?.title === expect.firstTitle, "首条字幕标题与原始记录不符");
  for (const hit of results) {
    check(typeof hit?.ref === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(hit.ref) &&
      typeof hit.title === "string" && typeof hit.lang === "string", "字幕记录不合规");
  }
  if (!results.length) {
    check(!expect.rejectFile && expect.textIncludes === undefined, "没有可取正文的记录");
    return [];
  }
  const reject = expect.rejectFile === true;
  check(reject ? expect.textIncludes === undefined :
    typeof expect.textIncludes === "string" && expect.textIncludes.trim(), "需要预期正文片段 textIncludes 或 rejectFile");
  const file = await request("/subtitles/fetch", { ref: results[0].ref }, reject);
  if (reject) return [];
  check(typeof file.filename === "string" && !/[/\\\p{Cc}]/u.test(file.filename) &&
    /\.(srt|ass|ssa|vtt)$/i.test(file.filename) && typeof file.text === "string" &&
    Buffer.byteLength(file.text) <= 4 * 1024 * 1024 && !/^[<{]/.test(file.text.trimStart()) &&
    !file.text.includes("\0") && file.text.includes(expect.textIncludes), "没有读到预期的字幕正文");
  return ["subtitles"];
}

async function run() {
  const base = new URL(process.env.MEDIARY_TEST_URL);
  check(base.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(base.hostname) &&
    !base.username && !base.password && !base.hash && !base.search && base.port, "只接受本机 HTTP 测试端口");
  const token = process.env.MEDIARY_TEST_TOKEN;
  async function request(route, data, rejectFile = false) {
    const response = await fetch(base.href.replace(/\/+$/, "") + route, {
      method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(60_000),
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(data ? { "Content-Type": "application/json" } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    if (rejectFile) {
      await response.body?.cancel();
      check([404, 410, 422, 502].includes(response.status), "应明确拒绝无效字幕");
      return;
    }
    check(response.status === 200, "服务返回 HTTP " + response.status);
    const limits = { "/manifest.json": 16384, "/search": 2097152, "/subtitles/search": 131072, "/subtitles/fetch": 8388608 };
    return read(response.body, limits[route]);
  }

  const cases = await read(process.stdin, 65536);
  check(Array.isArray(cases) && cases.length > 0 && cases.length <= 24, "输入 1 到 24 个测试");
  const manifest = await request("/manifest.json");
  const media = manifest?.capabilities?.media;
  const subtitles = manifest?.capabilities?.subtitles;
  check(manifest?.protocol === "mediary-connector" && manifest.protocolVersion === 1 && manifest.name?.trim() &&
    manifest.version && Array.isArray(media) && media.every(x => channels.includes(x)) &&
    ["none", "text-v1"].includes(subtitles) && (media.length || subtitles === "text-v1"), "服务声明不符合 v1 或没有可测能力");
  const missing = new Set(media);
  if (media.length) missing.add("media:empty").add("media:fault");
  if (subtitles === "text-v1") missing.add("subtitles").add("subtitles:empty").add("subtitles:fault");
  let failures = 0;
  for (const [i, { target = "media", request: input, expect }] of cases.entries()) {
    try {
      check(record(input) && input.keyword?.trim() && input.keyword.length <= 256 && record(expect), "缺少查询或预期");
      const captions = target === "subtitles";
      check(captions ? subtitles === "text-v1" && input.channels === undefined : target === "media" && media.length,
        "目标与服务声明不符，字幕查询不带 channels");
      check(["ok", "fault", "degraded"].includes(expect.status), "未知状态");
      if (expect.status !== "ok") check(reasons.includes(expect.reason), "需要有效的 reason");
      if (expect.status !== "fault") checkQuery(input,
        captions ? manifest.capabilities.subtitleQuery : manifest.capabilities.mediaQuery, captions);
      const value = await request(captions ? "/subtitles/search" : "/search", input);
      check(value?.status === expect.status, "查询状态与预期不符");
      if (expect.status !== "ok") check(value.reason === expect.reason, "失败原因与预期不符");
      const { results } = value;
      check(Array.isArray(results) && results.length <= (captions ? 30 : 500), "结果数组不合规");
      check(value.status !== "fault" || !results.length, "fault 不能携带结果");
      const hits = captions ? await subtitleHits(request, expect, results) : mediaHits(input, expect, results, media);
      if (value.status === "ok") {
        for (const hit of hits) missing.delete(hit);
        if (!results.length) missing.delete(target + ":empty");
      } else if (value.status === "fault") missing.delete(target + ":fault");
      console.log("通过", i + 1, target, expect.status, results.length);
    } catch (error) {
      failures++;
      console.error("失败", i + 1, error instanceof CheckFailed ? error.message : "请求或响应格式异常");
    }
  }
  check(!missing.size, "还没通过的用例 " + [...missing].join("、"));
  check(!failures, failures + " 项未通过");
}
run().catch(error => {
  console.error(error instanceof CheckFailed ? error.message : "检查服务地址、测试输入、响应格式或监听状态。");
  process.exitCode = 1;
});
