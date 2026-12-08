import { copyText } from "./copy-text";

export const EXTERNAL_PLAYERS = ["IINA", "Infuse", "PotPlayer"] as const;
export type ExternalPlayer = (typeof EXTERNAL_PLAYERS)[number];

export function externalPlayerHref(player: ExternalPlayer, url: string): string {
  switch (player) {
    case "IINA": return `iina://weblink?url=${encodeURIComponent(url)}`;
    case "Infuse": return `infuse://x-callback-url/play?url=${encodeURIComponent(url)}`;
    // PotPlayer uses the HTTP URL verbatim after its prefix, not a `url=` parameter.
    case "PotPlayer": return `potplayer://${url}`;
  }
}

export async function copyPlaybackAddress(url: string, toast?: (message: string) => void, player?: ExternalPlayer): Promise<boolean> {
  const copied = await copyText(url).catch(() => false);
  if (player) {
    const detail = copied ? "播放地址已同步复制" : "未能自动复制播放地址";
    toast?.(`正在拉起 ${player}（${detail}）`);
  } else {
    toast?.(copied ? "已复制播放地址" : "当前环境不支持自动复制");
  }
  return copied;
}
