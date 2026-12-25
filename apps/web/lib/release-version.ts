export const RELEASES_REPO = "fancydirty/mediary-scout";
export const PUBLIC_RELEASES_LATEST_PAGE = `https://github.com/${RELEASES_REPO}/releases/latest`;
export const PUBLIC_RELEASE_NOTES_PAGE = `https://github.com/${RELEASES_REPO}/tree/main/release-notes`;

/** Release tags are `vYYYY.MM.DD` (first release that day) or `vYYYY.MM.DD.N` (N ≥ 2).
 *  Only author-verified commits get a tag; instances auto-update to these and nothing else. */
export interface ReleaseTag {
  tag: string;
  /** YYYY-MM-DD */
  date: string;
  /** 0 for the day's first release, N for `.N`. */
  seq: number;
}

const TAG_RE = /^v(20\d{2})\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])(?:\.([2-9]|[1-9]\d+))?$/;

export function parseReleaseTag(value: string): ReleaseTag | null {
  const match = TAG_RE.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // The pattern allows 31 for every month; a date that rolls over (02.31 → 03.03) does not exist.
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  return { tag: value, date: `${match[1]}-${match[2]}-${match[3]}`, seq: match[4] ? Number(match[4]) : 0 };
}

export function compareReleaseTags(a: string, b: string): number {
  const left = parseReleaseTag(a);
  const right = parseReleaseTag(b);
  if (!left || !right) return a.localeCompare(b);
  return left.date.localeCompare(right.date) || left.seq - right.seq;
}

export type ReleaseNoteKind = "add" | "improve" | "fix";

export interface ReleaseNote {
  kind: ReleaseNoteKind;
  text: string;
}

const NOTE_KINDS: Record<string, ReleaseNoteKind> = { 新增: "add", 改进: "improve", 修复: "fix" };
const NOTE_RE = /^[-*]\s+(新增|改进|修复)\s+(.+?)\s*$/;

/** One bullet per note: `- 修复 <text>`. Anything else in the file is ignored. */
export function parseReleaseNotes(markdown: string): ReleaseNote[] {
  const notes: ReleaseNote[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = NOTE_RE.exec(line.trim());
    if (match) notes.push({ kind: NOTE_KINDS[match[1]!]!, text: match[2]! });
  }
  return notes;
}

/**
 * Normalize legacy V1 engineering terminology and retired Settings paths inside historical
 * GitHub release-note bullets before rendering in the Mediary 2.0 consumer Updates tab.
 */
export function humanizeReleaseNoteText(text: string): string {
  return text
    .replaceAll("设置 → 虚拟 Emby 服务端", "设置 → 播放")
    .replaceAll("设置 → 网盘连接", "设置 → 网盘与片源")
    .replaceAll("可在「设置 → 获取偏好」直接编写或套用模板", "可以直接告诉影伴你的选源要求")
    .replaceAll("设置 → 获取偏好", "影伴")
    .replaceAll("设置 → 播放与直连", "设置 → 播放")
    .replaceAll("设置 → 巡检与提醒", "设置 → 追更与通知")
    .replaceAll("设置 → AI 与服务", "设置 → 影伴与隐私")
    .replaceAll("设置 → 多端同步", "设置 → 设备与同步")
    .replaceAll("设置 → 资源与服务", "设置 → 网盘与片源")
    .replaceAll(
      "在「设置 → 巡检与通知」配置 Emby、Jellyfin、Plex 或自定义入库 Webhook",
      "在「设置 → 播放」配置外部媒体服务器自动刷新或自定义入库 Webhook",
    )
    .replaceAll("设置 → 巡检与通知", "设置 → 追更与通知")
    .replaceAll("通过 CloudDrive2 / OpenList / rclone 挂载网盘时", "使用外部网盘挂载工具时")
    .replaceAll("给 agent 留言后", "给影伴留言后")
    .replaceAll("agent 的经验笔记", "找片经验笔记")
    .replaceAll("导致 agent 误以为", "导致系统误以为")
    .replace(/(?:内置)?零扫库虚拟\s*Emby\s*服务端/g, "内置零扫库私人影院直连服务")
    .replace(/虚拟\s*Emby\s*设置卡片/g, "「播放」设置")
    .replace(/虚拟\s*Emby\s*外挂字幕支持/g, "私人影院直连外挂字幕支持")
    .replace(/虚拟\s*Emby(?:\s*服务端)?/g, "私人影院直连服务")
    .replaceAll("无需另外部署 Emby、无需配置 STRM 或挂载网盘", "无需额外搭建媒体服务器或手动挂载网盘")
    .replaceAll("无需配置 STRM", "无需手动配置挂载文件")
    .replaceAll("走 302 直链播放", "支持高速直链播放")
    .replaceAll("302 直链播放", "高速直链播放")
    .replaceAll("302 直链", "高速直链")
    .replaceAll("走 16 MiB 分片流式代理", "采用高速分片直连")
    .replaceAll("16 MiB 分片流式代理", "高速分片直连");
}
