import { isSourceSetupHost } from "./source-setup-host";

// Immutable guide and skill travel together, including on builds made from a non-default branch.
export const SOURCE_KIT_REVISION = "e63480f84fb03d57c883cfd53301ca29606d91de";
const guide = "https://raw.githubusercontent.com/fancydirty/mediary-scout/" + SOURCE_KIT_REVISION + "/docs/agent-setup.md";

export function sourceSetupPrompt(repair: boolean, pairing?: { origin: string; ticket: string }) {
  let target = "当前电脑上的巡影桌面版，所有命令使用 --desktop";
  if (pairing) {
    const url = new URL(pairing.origin);
    if (!/^https?:$/.test(url.protocol) || url.origin !== pairing.origin || !isSourceSetupHost(url.hostname) ||
        !/^[\w-]{43}$/.test(pairing.ticket)) throw Error("Invalid setup invitation");
    target = `巡影容器 ${url.origin} ，本次配对票据 ${pairing.ticket} ，所有命令使用 --ticket`;
  }
  const goal = repair
    ? "检查并修复我的片源。电影、剧集和动画都要实查，保留能用的服务。换原名或别名复查后，若整类作品仍找不到，请另接能补上它的来源，用同一批作品对比前后结果。已有服务够用就停。"
    : "配置并验证我的片源。";
  return `请按巡影官方指南 ${guide} 安装并使用对应版本的 mediary-sources 技能，${goal}目标是${target}。先自行检查已有环境和网盘。若已连接 PikPak，请按 magnet 通道实查，无需配置分享转存。只在需要我授权或操作时问我。不要获取影片或改动网盘。`;
}
