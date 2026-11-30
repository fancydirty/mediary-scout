import { describe, expect, it } from "vitest";
import { compareReleaseTags, humanizeReleaseNoteText, parseReleaseTag, parseReleaseNotes } from "./release-version";

describe("parseReleaseTag", () => {
  it("accepts vYYYY.MM.DD and vYYYY.MM.DD.N", () => {
    expect(parseReleaseTag("v2026.09.28")).toEqual({ tag: "v2026.09.28", date: "2026-09-28", seq: 0 });
    expect(parseReleaseTag("v2026.09.28.2")).toEqual({ tag: "v2026.09.28.2", date: "2026-09-28", seq: 2 });
  });
  it("rejects anything else (old semver, refs, injection)", () => {
    for (const bad of ["v1.4.1", "2026.09.28", "v2026.9.28", "v2026.13.01", "v2026.09.28.0", "main", "v2026.09.28;rm -rf /", "", "v0000.02.29", "v1999.12.31", "v2100.01.01"]) {
      expect(parseReleaseTag(bad)).toBeNull();
    }
  });
  it("rejects dates that do not exist", () => {
    for (const bad of ["v2026.02.31", "v2026.02.29", "v2026.04.31", "v2026.11.31"]) {
      expect(parseReleaseTag(bad)).toBeNull();
    }
    expect(parseReleaseTag("v2028.02.29")?.date).toBe("2028-02-29");
  });
});

describe("compareReleaseTags", () => {
  it("orders by date then sequence", () => {
    const tags = ["v2026.09.28.2", "v2026.10.02", "v2026.09.28"];
    expect([...tags].sort(compareReleaseTags)).toEqual(["v2026.09.28", "v2026.09.28.2", "v2026.10.02"]);
  });
});

describe("parseReleaseNotes", () => {
  it("reads 新增 / 改进 / 修复 bullet lines and ignores everything else", () => {
    const md = "# v2026.09.28\n\n- 修复 巡检不会重复转存同一个资源包\n- 新增 光鸭支持分享链接\n* 改进 临时文件夹会被自动清理\n- 随便写的一行\n\n说明段落";
    expect(parseReleaseNotes(md)).toEqual([
      { kind: "fix", text: "巡检不会重复转存同一个资源包" },
      { kind: "add", text: "光鸭支持分享链接" },
      { kind: "improve", text: "临时文件夹会被自动清理" },
    ]);
  });
  it("returns [] for empty or malformed input", () => {
    expect(parseReleaseNotes("")).toEqual([]);
    expect(parseReleaseNotes("no bullets here")).toEqual([]);
  });
});

describe("humanizeReleaseNoteText", () => {
  it("normalizes v2026.11.29 legacy V1 jargon and retired Settings paths", () => {
    const legacy =
      "内置零扫库虚拟 Emby 服务端：在「设置 → 虚拟 Emby 服务端」开启后，无需另外部署 Emby、无需配置 STRM 或挂载网盘，走 302 直链播放，走 16 MiB 分片流式代理，可在虚拟 Emby 设置卡片里补建索引。";
    const out = humanizeReleaseNoteText(legacy);
    expect(out).not.toContain("虚拟 Emby");
    expect(out).not.toContain("302 直链");
    expect(out).not.toContain("STRM");
    expect(out).not.toContain("16 MiB 分片流式代理");
    expect(out).toContain("设置 → 播放与直连");
    expect(out).toContain("私人影院直连服务");
  });

  it("normalizes v2026.11.16 preference, media-server refresh, and mount-tool references", () => {
    const pref = humanizeReleaseNoteText(
      "通用选源要求：可在「设置 → 获取偏好」直接编写或套用模板",
    );
    expect(pref).toBe("通用选源要求：可在「影伴 → 影伴档案」直接编写或套用模板");

    const mediaRefresh = humanizeReleaseNoteText(
      "影视服务器入库自动刷新：可在「设置 → 巡检与通知」配置 Emby、Jellyfin、Plex 或自定义入库 Webhook，新视频落盘后自动触发媒体库扫描，通过 CloudDrive2 / OpenList / rclone 挂载网盘时无需再手动扫库",
    );
    expect(mediaRefresh).toContain(
      "可在「设置 → 播放与直连」配置外部媒体服务器自动刷新或自定义入库 Webhook",
    );
    expect(mediaRefresh).toContain("使用外部网盘挂载工具时无需再手动扫库");
    expect(mediaRefresh).not.toContain("CloudDrive2");
    expect(mediaRefresh).not.toContain("设置 → 巡检与通知");

    const genericPatrol = humanizeReleaseNoteText("请在「设置 → 巡检与通知」查看巡检时间");
    expect(genericPatrol).toBe("请在「设置 → 巡检与提醒」查看巡检时间");
  });

  it("normalizes v2026.11.05 agent wording into consumer-facing copy", () => {
    expect(humanizeReleaseNoteText("给 agent 留言后，回复卡片不会再消失")).toBe(
      "给影伴留言后，回复卡片不会再消失",
    );
    expect(humanizeReleaseNoteText("agent 的经验笔记在跨网盘获取时误记到别的网盘名下")).toBe(
      "找片经验笔记在跨网盘获取时误记到别的网盘名下",
    );
    expect(
      humanizeReleaseNoteText("换源后夸克网盘落盘的文件未被正确计入媒体库，导致 agent 误以为缺集重复获取"),
    ).toBe("换源后夸克网盘落盘的文件未被正确计入媒体库，导致系统误以为缺集重复获取");
  });
});
