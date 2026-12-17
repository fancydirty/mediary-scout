<p align="center">
  <img src="docs/images/hero.svg" alt="Mediary Scout" width="600">
</p>

<p align="center">
  <b>A self-hosted personal cinema for your cloud drives.</b>
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml"><img src="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fancydirty/mediary-scout/releases/latest"><img src="https://img.shields.io/github/v/release/fancydirty/mediary-scout?display_name=tag" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="license"></a>
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/releases/latest">📥 Download</a> ·
  <a href="https://mediaryscout.app/en/">🌐 Website</a> ·
  <a href="https://demo.mediaryscout.app">🔭 Live demo</a> ·
  <a href="README.md">中文</a>
</p>

Organize the movies, shows, and anime already on your drives with TMDB metadata. Talk about films and find something to watch with **Cue**, your AI cinema companion. Stream directly from your drive via HTTP 302 redirects, or connect Infuse, VidHub, and other players through [Virtual Emby](docs/virtual-emby.md) without mounting drives or generating STRM files.

Download: [GitHub Releases](https://github.com/fancydirty/mediary-scout/releases/latest) (macOS / Windows desktop app)

Community: this project takes part in and endorses the [LINUX DO community](https://linux.do), where many users self-host, share drive tips, and get deployment questions answered fast. [![认可 LINUX DO](https://img.shields.io/badge/LINUX%20DO-认可-2ecc71?style=flat&labelColor=1f1f1f)](https://linux.do)

![Mediary Scout media library and optional automation demo](docs/images/demo.gif)

## Install

### Desktop app (easiest)

| Platform | Download | Notes |
|---|---|---|
| macOS (Apple Silicon) | [.dmg](https://github.com/fancydirty/mediary-scout/releases/latest) | Signed and notarized |
| Windows (x64) | [.exe](https://github.com/fancydirty/mediary-scout/releases/latest) | Unsigned: when SmartScreen prompts, click "Run anyway" |

On first launch in 2.0, [join an existing cinema or start on this machine](docs/deploy.md#连接已有影院). For standalone use, connect a drive in Settings and import your media.

Desktop 2.0 on this branch opens a separate player window with resume, continuous playback, and external subtitles. Turn off automatic episode changes under **Settings → 播放**. The bundled player supports Apple Silicon on macOS 15 or later and Windows x64. The links above point to the latest public release.

### Docker (NAS / router / server)

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
docker compose up -d
```

Open `http://<host>:3000` and configure it in Settings. Later updates are one click in **Settings → 更新与安全**, or daily on a schedule you set. Build mirrors for mainland China, OpenTunnel browser sign-in, Tailscale access, passwords, backups, and a prompt that lets an AI agent deploy it for you are all in the **[deploy guide](docs/deploy.md)** (Chinese).

| | Desktop app | Docker |
|---|---|---|
| Best for | Personal use on Mac / Windows | NAS or server, always on |
| Playback | Native player | Web, external players, optional Virtual Emby |
| Scheduled tracking | On startup, runs one check for missed times today | 24/7 |
| Phone / remote access | This machine only | OpenTunnel or [built-in Tailscale](docs/deploy.md#tailscale-私有组网) |

**The 2.0 development branch ships without public search sources.** For automatic tracking, [ask a coding agent to set up search or connect your own PanSou, compatible service or HTTP JSON definition](docs/sources.md) (Chinese). You can organize and play your library without configuring a source.

AI features can use your own OpenAI-compatible endpoint. With sync enabled, the cinema shares public model settings and keys in encrypted form. Private network endpoints stay local. When you use Kilo Code's free model pool, the relevant context goes to Kilo and its upstream providers.

## Supported drives

Connect multiple drives to browse them in a single library. Optional automation checks available space before writing.

- **Quark / UC Drive / 115**: connect with a QR code.
- **123Pan**: [setup](docs/deploy.md#123网盘连接).
- **GuangYaPan (光鸭)**: [setup](docs/deploy.md#光鸭云盘guangyapan连接).
- **Tianyi (天翼)**: [setup](docs/deploy.md#天翼云盘连接).

See the [cloud drive comparison](https://mediaryscout.app/guides/which-cloud-drive/) for supported features (Chinese).

## More docs

- [Official Website (English)](https://mediaryscout.app/en/) · [Guides & Tutorials Hub](https://mediaryscout.app/guides/) · [Mediary Scout vs. MoviePilot / Sonarr](https://mediaryscout.app/compare/mediary-scout-vs-moviepilot-sonarr/)
- [Built-in Virtual Emby](docs/virtual-emby.md) (Chinese): zero STRM, zero FUSE mounts, zero library scans — stream all six drives and external subtitles directly
- [Deploy guide](https://mediaryscout.app/guides/docker-nas-deploy/) ([repo docs](docs/deploy.md))
- [Agent API](https://mediaryscout.app/features/agent-api/) ([repo docs](docs/agent-api.md)): let coding agents such as Claude Code, Codex, or OpenClaw drive Mediary Scout
- [Smart Search & Subtitles](https://mediaryscout.app/features/smart-search-and-subtitles/) · [Search and web research](docs/web-research.md) (Chinese): describe a plot, or how shows without official seasons map to episode numbers
- [Architecture overview](docs/architecture.md)

## Disclaimer

Mediary Scout is open-source, self-hosted software. It does not host or distribute media. Only manage media and services that you are authorized to access. Mediary Scout is not affiliated with the cloud drive providers, TMDB, or other services it integrates with.

## Credits

- [Prowlarr](https://github.com/Prowlarr/Prowlarr): indexer manager (optional)
- [p115client](https://github.com/ChenyangGao/p115client): 115 API reference
- [p123client](https://github.com/ChenyangGao/p123client): 123 API reference
- [AList](https://github.com/AlistGo/alist): GuangYaPan API reference (`drivers/guangyapan`)
- [cloud189-auto-save](https://github.com/1307super/cloud189-auto-save) / [cloudpan189-api](https://github.com/tickstep/cloudpan189-api): Tianyi API references
- [TMDB](https://www.themoviedb.org/): metadata (this product is not endorsed or certified by TMDB)

## Star History
<a href="https://www.star-history.com/?repos=fancydirty%2Fmediary-scout&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&theme=dark&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
  </picture>
</a>
