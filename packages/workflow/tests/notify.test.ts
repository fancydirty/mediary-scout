import { describe, expect, it, vi } from "vitest";
import {
  buildNotifyMessage,
  createBarkChannel,
  createNotifyChannelsFromEnv,
  createServerChanChannel,
  createWebhookChannel,
  createWeComChannel,
  dispatchNotifications,
  driveDisplayName,
  formatDailyDigestPushText,
  resolveDriveSourceLabels,
  type NotificationReport,
  type NotifyFetch,
} from "../src/index.js";

describe("driveDisplayName", () => {
  it("uses the user-set nickname when present", () => {
    expect(driveDisplayName({ provider: "pan115", label: "我的主盘" })).toBe("我的主盘");
  });
  it("falls back to the brand name when label is empty/blank", () => {
    expect(driveDisplayName({ provider: "pan115", label: null })).toBe("115 网盘");
    expect(driveDisplayName({ provider: "quark", label: "   " })).toBe("夸克网盘");
  });
  it("never throws on an unknown provider (returns the raw provider)", () => {
    expect(driveDisplayName({ provider: "weird", label: null })).toBe("weird");
  });
});

describe("resolveDriveSourceLabels (gate: account drive count ≥ 2)", () => {
  const drivesTwo = [
    { id: "cs_a", provider: "pan115", label: null },
    { id: "cs_quark_x", provider: "quark", label: null },
  ];
  const entries = [
    { connectedStorageId: "cs_quark_x", notification: { id: "n1" } },
    { connectedStorageId: "cs_a", notification: { id: "n2" } },
  ];

  it("≥2 drives → maps each notification id to its source drive name", () => {
    const m = resolveDriveSourceLabels(entries, drivesTwo);
    expect(m.get("n1")).toBe("夸克网盘");
    expect(m.get("n2")).toBe("115 网盘");
  });
  it("<2 drives → empty map (single-drive shows NO source tag at all)", () => {
    const m = resolveDriveSourceLabels(entries, [drivesTwo[0]!]);
    expect(m.size).toBe(0);
  });
  it("omits entries whose drive is null or unknown (legacy/unbound), never throws", () => {
    const m = resolveDriveSourceLabels(
      [
        { connectedStorageId: null, notification: { id: "legacy" } },
        { connectedStorageId: "cs_gone", notification: { id: "unbound" } },
      ],
      drivesTwo,
    );
    expect(m.has("legacy")).toBe(false);
    expect(m.has("unbound")).toBe(false);
  });

  it("omits entries whose report status is no_coverage / failed / retrying so empty runs never blame a single drive (issue #359)", () => {
    const m = resolveDriveSourceLabels(
      [
        { connectedStorageId: "cs_quark_x", notification: { id: "n_nocov", report: { status: "no_coverage" } } },
        { connectedStorageId: "cs_quark_x", notification: { id: "n_fail", report: { status: "failed" } } },
        { connectedStorageId: "cs_quark_x", notification: { id: "n_retry", report: { status: "retrying" } } },
        {
          connectedStorageId: "cs_a",
          notification: { id: "n_ok", report: { status: "partial", driveLabels: ["夸克"] } },
        },
      ],
      drivesTwo,
    );
    expect(m.has("n_nocov")).toBe(false);
    expect(m.has("n_fail")).toBe(false);
    expect(m.has("n_retry")).toBe(false);
    expect(m.get("n_ok")).toBe("夸克");
  });
});

describe("buildNotifyMessage sourceLabel", () => {
  const sampleReport: NotificationReport = {
    titleName: "阿甘正传",
    seasonLabel: null,
    status: "acquired",
    lines: ["已获取"],
    newlyObtained: [],
    realMissing: [],
    year: 1994,
  };
  it("appends a 来源网盘 line to markdown AND the text fallback when given", () => {
    const m = buildNotifyMessage(sampleReport, { sourceLabel: "夸克网盘" });
    expect(m.markdown).toContain("来源网盘：夸克网盘");
    expect(m.text).toContain("来源网盘：夸克网盘");
  });
  it("omits it entirely when no sourceLabel (现状回归)", () => {
    const m = buildNotifyMessage(sampleReport, {});
    expect(m.markdown).not.toContain("来源网盘");
    expect(m.text).not.toContain("来源网盘");
  });
});

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetch(requests: RecordedRequest[], ok = true): NotifyFetch {
  return async (url, init) => {
    requests.push({
      url,
      method: init.method,
      headers: init.headers ?? {},
      body: init.body ?? "",
    });
    return Response.json(url.includes("sctapi.ftqq.com") ? { code: 0, data: { errno: 0 } } :
      { code: 200, errcode: 0 }, { status: ok ? 200 : 500 });
  };
}

const message = {
  title: "黑袍纠察队 更新",
  text: "S05E08 已入库",
  markdown: "**S05E08** 已入库",
};

describe("notify channels", () => {
  it("bark posts JSON to api.day.app with the device key", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createBarkChannel({ key: "device_key", fetchImpl: recordingFetch(requests) });
    await channel.send(message);

    expect(requests[0]?.url).toBe("https://api.day.app/device_key");
    const body = JSON.parse(requests[0]!.body);
    expect(body).toMatchObject({ title: message.title, body: message.text, group: "media-track" });
  });

  it("bark posts directly to a full custom http(s) URL without double-prefixing api.day.app", async () => {
    const requests: RecordedRequest[] = [];
    const httpsChannel = createBarkChannel({
      key: "https://bark.example.com/mykey/",
      fetchImpl: recordingFetch(requests),
    });
    await httpsChannel.send(message);
    expect(requests[0]?.url).toBe("https://bark.example.com/mykey");

    const lanChannel = createBarkChannel({
      key: "http://192.168.1.5:8080/mykey///",
      fetchImpl: recordingFetch(requests),
    });
    await lanChannel.send(message);
    expect(requests[1]?.url).toBe("http://192.168.1.5:8080/mykey");
  });

  it("rejects ServerChan SendKeys before constructing an unsafe URL", () => {
    for (const sendKey of ["%2e%2e\\admin", "../admin", "a/b", "a?b", "a#b"]) {
      expect(() => createServerChanChannel({ sendKey, fetchImpl: recordingFetch([]) })).toThrow(/SendKey/i);
    }
    expect(() => createServerChanChannel({ sendKey: "SCT_Abc-123", fetchImpl: recordingFetch([]) })).not.toThrow();
  });

  it("serverchan posts title/desp with markdown preferred", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createServerChanChannel({
      sendKey: "SCT_KEY",
      fetchImpl: recordingFetch(requests),
    });
    await channel.send(message);

    expect(requests[0]?.url).toBe("https://sctapi.ftqq.com/SCT_KEY.send");
    const body = new URLSearchParams(requests[0]!.body);
    expect(body.get("title")).toBe(message.title);
    expect(body.get("desp")).toBe(message.markdown);
  });

  it("wecom posts markdown msgtype when markdown is present, text otherwise", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createWeComChannel({
      webhookUrl: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=K",
      fetchImpl: recordingFetch(requests),
    });
    await channel.send(message);
    await channel.send({ title: "t", text: "plain" });

    expect(JSON.parse(requests[0]!.body)).toEqual({
      msgtype: "markdown",
      markdown: { content: `**${message.title}**\n${message.markdown}` },
    });
    expect(JSON.parse(requests[1]!.body)).toEqual({
      msgtype: "text",
      text: { content: "t\nplain" },
    });
  });

  it("bark uses the poster as the icon and adds the tap-through url", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createBarkChannel({ key: "k", fetchImpl: recordingFetch(requests) });
    await channel.send({ title: "热辣滚烫", text: "已入库", imageUrl: "https://img/p.jpg", url: "https://app/show/1" });
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ icon: "https://img/p.jpg", url: "https://app/show/1" });
  });

  it("keeps a usable Bark body and intact link destinations, including nested parentheses", async () => {
    const requests: RecordedRequest[] = [];
    const bark = createBarkChannel({ key: "k", fetchImpl: recordingFetch(requests) });
    const url = "https://app.example/Show_(a_(b))?id=123";
    const text = `📺 **片名**\r\n\r\n[详情](${url})，**已入库**`;
    await bark.send({ title: "片名", text });
    await bark.send({ title: "片名", text, url });
    await bark.send({ title: "片名", text, url: "https://app.example/elsewhere" });
    await bark.send({ title: "片名", text: "📺 **片名**\n\n" });
    await bark.send({ title: "片名", text: "📺 片名 第 2 季\n更新" });
    expect(requests.map(req => JSON.parse(req.body).body)).toEqual([
      `详情 ${url}，已入库`, "详情，已入库", `详情 ${url}，已入库`, "📺 片名", "📺 片名 第 2 季\n更新",
    ]);
  });

  it("cleans the text around Bark links without rewriting Markdown characters in their URLs", async () => {
    const requests: RecordedRequest[] = [];
    const bark = createBarkChannel({ key: "k", fetchImpl: recordingFetch(requests) });
    const first = "https://app.example/Show_(a)?pattern=**name**";
    const second = "https://app.example/Show_(b)?code=`name`";
    const text = `- **已入库** [**详情**](${first}) 和 [\`原文\`](${second})，\`完成\``;
    await bark.send({ title: "通知", text });
    await bark.send({ title: "通知", text, url: first });
    expect(requests.map(req => JSON.parse(req.body).body)).toEqual([
      `• 已入库 详情 ${first} 和 原文 ${second}，完成`,
      `• 已入库 详情 和 原文 ${second}，完成`,
    ]);
  });

  it("removes styles around whole Bark links without altering destinations or literal placeholders", async () => {
    const requests: RecordedRequest[] = [];
    const bark = createBarkChannel({ key: "k", fetchImpl: recordingFetch(requests) });
    const url = "https://app.example/Show_(a_(b))?pattern=**name**&code=`v`";
    const text = `- **[Details](${url})**\n\0 \`[Watch](${url})\`\0`;
    await bark.send({ title: "通知", text, url });
    await bark.send({ title: "通知", text });
    expect(requests.map(req => JSON.parse(req.body).body)).toEqual([
      "• Details\n\0 Watch\0", `• Details ${url}\n\0 Watch ${url}\0`,
    ]);
  });

  it.each(["**Halloween**", "`Halloween`"])("normalizes both sides of a Bark heading comparison for %s", async name => {
    const requests: RecordedRequest[] = [];
    const bark = createBarkChannel({ key: "k", fetchImpl: recordingFetch(requests) });
    const title = `${name} (1978)`;
    await bark.send({ title, text: `📺 ${name}\n已入库` });
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ title, body: "已入库" });
  });

  it.each(["Halloween", "Halloween (1978)"])("keeps a plain first line without a TV marker: %s", async first => {
    const requests: RecordedRequest[] = [];
    const text = `${first}\n更新`;
    await createBarkChannel({ key: "k", fetchImpl: recordingFetch(requests) }).send({ title: "Halloween (1978)", text });
    expect(JSON.parse(requests[0]!.body).body).toBe(text);
  });

  it("bark supports custom baseUrl with Basic Auth and digest tap-through link/poster", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createBarkChannel({
      key: "priv_key",
      baseUrl: "https://bark.example.com",
      basicAuth: "user:pass",
      fetchImpl: recordingFetch(requests),
    });
    await dispatchNotifications({
      channels: [channel],
      notifications: [
        {
          id: "digest_1",
          workflowRunId: "run_1",
          kind: "daily_digest",
          title: "巡影 · 每日巡检",
          body: "- **信号 第 2 季** — 新增 E04 · 679 MB",
          createdAt: "2026-12-16T00:00:00.000Z",
          trigger: "scheduled",
        },
      ],
      opts: {
        webBaseUrl: "https://mediary.example.com",
        linkPath: "/show/64840",
        posterPath: "/poster.jpg",
      },
    });
    expect(requests[0]?.url).toBe("https://bark.example.com/priv_key");
    expect(requests[0]?.headers?.Authorization).toBe(`Basic ${Buffer.from("user:pass").toString("base64")}`);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      title: "巡影 · 每日巡检",
      body: "• 信号 第 2 季 — 新增 E04 · 679 MB",
      url: "https://mediary.example.com/show/64840",
      icon: "https://image.tmdb.org/t/p/w500/poster.jpg",
    });
  });

  it("bark never sends Basic Auth to default api.day.app or a cross-origin key URL", async () => {
    const requests: RecordedRequest[] = [];
    const defaultHost = createBarkChannel({
      key: "priv_key",
      basicAuth: "user:pass",
      fetchImpl: recordingFetch(requests),
    });
    const crossOrigin = createBarkChannel({
      key: "https://other.example.net/priv_key",
      baseUrl: "https://bark.example.com",
      basicAuth: "user:pass",
      fetchImpl: recordingFetch(requests),
    });
    await defaultHost.send({ title: "T", text: "B" });
    await crossOrigin.send({ title: "T", text: "B" });
    expect(requests[0]?.headers?.Authorization).toBeUndefined();
    expect(requests[1]?.headers?.Authorization).toBeUndefined();
  });

  it("wecom uses a news card (poster + link) when an image and url are present", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createWeComChannel({ webhookUrl: "https://q/send?key=K", fetchImpl: recordingFetch(requests) });
    await channel.send({ title: "热辣滚烫", text: "已入库", markdown: "**热辣滚烫**", imageUrl: "https://img/p.jpg", url: "https://app/show/1" });
    expect(JSON.parse(requests[0]!.body)).toEqual({
      msgtype: "news",
      news: { articles: [{ title: "热辣滚烫", description: "已入库", url: "https://app/show/1", picurl: "https://img/p.jpg" }] },
    });
  });

  it("generic webhook posts the whole message as JSON", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createWebhookChannel({
      url: "https://example.com/hook",
      fetchImpl: recordingFetch(requests),
    });
    await channel.send(message);

    expect(requests[0]?.url).toBe("https://example.com/hook");
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      title: message.title,
      text: message.text,
      markdown: message.markdown,
    });
  });

  it("builds only the channels configured in env", () => {
    const channels = createNotifyChannelsFromEnv({
      MEDIA_TRACK_PUSH_BARK_KEY: "bk",
      MEDIA_TRACK_PUSH_WEBHOOK_URL: "https://example.com/h",
    });
    expect(channels.map((channel) => channel.id).sort()).toEqual(["bark", "webhook"]);
    expect(createNotifyChannelsFromEnv({})).toEqual([]);
  });
});

describe("dispatchNotifications", () => {
  it("sends every notification to every channel and reports failures without throwing", async () => {
    const okRequests: RecordedRequest[] = [];
    const ok = createBarkChannel({ key: "k", fetchImpl: recordingFetch(okRequests) });
    const failing = createWebhookChannel({
      url: "https://down.example.com/hook",
      fetchImpl: recordingFetch([], false),
    });

    const result = await dispatchNotifications({
      channels: [ok, failing],
      notifications: [
        {
          id: "n1",
          workflowRunId: "r1",
          kind: "episodes_restored",
          title: "翘楚 episodes restored",
          body: "2 episodes restored",
          createdAt: "2026-06-13T00:00:00.000Z",
        },
        {
          id: "n2",
          workflowRunId: "r1",
          kind: "already_current",
          title: "翘楚 already current",
          body: "0 episodes restored",
          createdAt: "2026-06-13T00:00:01.000Z",
        },
      ],
    });

    expect(okRequests).toHaveLength(2);
    expect(result.sent).toBe(2);
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]?.channelId).toBe("webhook");
  });

  it("builds a RICH message from the report (poster + markdown + link) via buildNotifyMessage", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createWebhookChannel({ url: "https://hook", fetchImpl: recordingFetch(requests) });
    await dispatchNotifications({
      channels: [channel],
      notifications: [
        {
          id: "n",
          workflowRunId: "r",
          kind: "movie_init",
          title: "热辣滚烫",
          body: "📺 热辣滚烫\n✅ 已获取入库",
          createdAt: "2026-06-16T00:00:00.000Z",
          report: {
            titleName: "热辣滚烫",
            seasonLabel: null,
            status: "acquired",
            lines: ["已获取入库"],
            newlyObtained: [],
            realMissing: [],
            posterPath: "/p.jpg",
            tmdbId: 1184918,
            mediaType: "movie",
            year: 2024,
          },
        },
      ],
      opts: { webBaseUrl: "https://app.example.com" },
    });
    const sent = JSON.parse(requests[0]!.body);
    // imageUrl is still carried for native-image channels (Bark icon, 企微 news)...
    expect(sent.imageUrl).toBe("https://image.tmdb.org/t/p/w500/p.jpg");
    expect(sent.url).toBe("https://app.example.com/show/1184918");
    // ...but the markdown body is digest-style text — no inline poster.
    expect(sent.markdown).not.toContain("![](");
  });

  it("falls back to plain {title, text} when a notification has no report", async () => {
    const requests: RecordedRequest[] = [];
    const channel = createWebhookChannel({ url: "https://hook", fetchImpl: recordingFetch(requests) });
    await dispatchNotifications({
      channels: [channel],
      notifications: [{ id: "n", workflowRunId: "r", kind: "x", title: "T", body: "B", createdAt: "2026-06-16T00:00:00.000Z" }],
    });
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ title: "T", text: "B" });
  });
});

describe("buildNotifyMessage — rich per-channel push payload (L2)", () => {
  function movieReport(extra: Partial<NotificationReport> = {}): NotificationReport {
    return {
      titleName: "热辣滚烫",
      seasonLabel: null,
      status: "acquired",
      lines: ["已获取入库"],
      newlyObtained: [],
      realMissing: [],
      fileCount: 1,
      totalBytes: Math.round(1.4 * 1024 * 1024 * 1024),
      posterPath: "/abc.jpg",
      tmdbId: 1184918,
      mediaType: "movie",
      year: 2024,
      ...extra,
    };
  }

  it("only strips the repeated report heading in Bark, including a movie with a year in its title", async () => {
    const requests: RecordedRequest[] = [];
    const fetchImpl = recordingFetch(requests);
    const bark = createBarkChannel({ key: "k", fetchImpl });
    const movie = buildNotifyMessage(movieReport(), { webBaseUrl: "https://app.example", sourceLabel: "主盘" });
    const season = buildNotifyMessage(movieReport({
      mediaType: "tv", seasonLabel: "第 1 季", status: "airing", lines: ["已获取至最新第 6 集"],
    }));
    await bark.send(movie);
    await bark.send(season);
    await createServerChanChannel({ sendKey: "SCT_KEY", fetchImpl }).send(movie);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      title: "热辣滚烫 (2024)", body: "✅ 已获取入库\n🎞 体积：1.4 GB\n📦 来源网盘：主盘",
      icon: movie.imageUrl, url: movie.url,
    });
    expect(JSON.parse(requests[1]!.body)).toMatchObject({
      title: "热辣滚烫 第 1 季", body: "📈 已获取至最新第 6 集\n🎞 每集：约 1.4 GB",
    });
    expect(movie.text).toMatch(/^📺 热辣滚烫\n/);
    expect(new URLSearchParams(requests[2]!.body).get("desp")).toBe(movie.markdown);
    expect(movie.markdown).toContain("[查看详情 →](https://app.example/show/1184918)");
  });

  it("renders the real Markdown digest as plain text only for Bark", async () => {
    const requests: RecordedRequest[] = [];
    const fetchImpl = recordingFetch(requests);
    const text = formatDailyDigestPushText([{
      id: "n1", workflowRunId: "run", kind: "episodes_restored", createdAt: "2026-11-22T00:00:00Z",
      title: "更新", body: "入库", report: movieReport(),
    }]);
    const digest = { title: "每日巡检", text };
    await createBarkChannel({ key: "k", fetchImpl }).send(digest);
    await createServerChanChannel({ sendKey: "SCT_KEY", fetchImpl }).send(digest);
    await createWeComChannel({ webhookUrl: "https://q/send?key=K", fetchImpl }).send(digest);
    expect(JSON.parse(requests[0]!.body).body).toBe("• 热辣滚烫 — 已获取入库 · 1.4 GB");
    expect(new URLSearchParams(requests[1]!.body).get("desp")).toBe("- **热辣滚烫** — 已获取入库 · 1.4 GB");
    expect(JSON.parse(requests[2]!.body).text.content).toBe(`每日巡检\n${text}`);
  });

  it("builds title/text/markdown/imageUrl/url from an enriched report", () => {
    const msg = buildNotifyMessage(movieReport(), { webBaseUrl: "https://app.example.com" });
    expect(msg.title).toBe("热辣滚烫 (2024)");
    expect(msg.text).toContain("已获取入库"); // plain-text fallback unchanged
    expect(msg.imageUrl).toBe("https://image.tmdb.org/t/p/w500/abc.jpg"); // TMDB CDN — no self-hosting
    expect(msg.url).toBe("https://app.example.com/show/1184918");
    // imageUrl is exposed for native-image channels, but the markdown body is
    // digest-style text with NO inline poster (the user preferred that layout).
    expect(msg.markdown).not.toContain("![](");
    // The head lives in the `title` field; the body must not repeat it as a heading.
    expect(msg.markdown).not.toContain("**热辣滚烫 (2024)**");
    // Real landed volume replaces the unreliable claimed quality.
    expect(msg.markdown).toContain("体积：1.4 GB");
    expect(msg.markdown).not.toContain("画质");
    expect(msg.markdown).toContain("https://app.example.com/show/1184918");
  });

  it("degrades gracefully with NO webBaseUrl (local dev, no domain) — poster stays, no link", () => {
    const msg = buildNotifyMessage(movieReport());
    expect(msg.url).toBeUndefined();
    expect(msg.markdown).not.toContain("查看详情");
    expect(msg.imageUrl).toBe("https://image.tmdb.org/t/p/w500/abc.jpg"); // poster works without a domain
  });

  it("omits the poster when the title has no posterPath", () => {
    const msg = buildNotifyMessage(movieReport({ posterPath: null }), { webBaseUrl: "https://app.example.com" });
    expect(msg.imageUrl).toBeUndefined();
    expect(msg.markdown).not.toContain("![](");
  });

  it("a TV season carries the season label, not a movie year, in the title", () => {
    const msg = buildNotifyMessage(
      movieReport({ seasonLabel: "第 1 季", mediaType: "tv", year: 2026, status: "airing", lines: ["已获取至最新第 6 集"] }),
    );
    expect(msg.title).toBe("热辣滚烫 第 1 季");
  });

  it("cancels and skips reading a body when transport resolves after the abort signal fires", async () => {
    const cancel = vi.fn(async () => undefined);
    const getReader = vi.fn();
    vi.useFakeTimers();
    try {
      const slow = createBarkChannel({
        key: "k",
        fetchImpl: async () => {
          await new Promise(resolve => setTimeout(resolve, 25_000));
          return {
            ok: true,
            status: 200,
            body: { cancel, getReader } as unknown as ReadableStream<Uint8Array>,
          };
        },
      });
      const pending = dispatchNotifications({
        channels: [slow],
        notifications: [{ id: "n-late", workflowRunId: "r", kind: "x", title: "T", body: "B", createdAt: "2026-06-16T00:00:00.000Z" }],
      });
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await pending;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(result.sent).toBe(0);
      expect(result.failures).toHaveLength(1);
      expect(cancel).toHaveBeenCalledOnce();
      expect(getReader).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
