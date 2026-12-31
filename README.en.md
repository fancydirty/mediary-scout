<p align="center">
  <img src="docs/images/hero.svg" alt="Mediary 2.0" width="640">
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml"><img src="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fancydirty/mediary-scout/releases"><img src="https://img.shields.io/github/v/release/fancydirty/mediary-scout?display_name=tag" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-35D477?labelColor=121c18" alt="0BSD License"></a>
  <a href="https://linux.do"><img src="https://img.shields.io/badge/LINUX%20DO-endorsed-2ecc71?style=flat&labelColor=121c18" alt="LINUX DO"></a>
</p>

<p align="center">
  <a href="#install--direct-downloads">📥 Direct Downloads</a> ·
  <a href="https://mediaryscout.app">🌐 Website</a> ·
  <a href="https://demo.mediaryscout.app">🔭 Live Demo</a> ·
  <a href="https://sync.mediaryscout.app/checkout">🎫 Sync Pass</a> ·
  <a href="README.md">中文</a>
</p>

Turn **115, Quark, UC Drive, GuangYaPan, 123Pan, and Tianyi** into an **AI-agent-automated, direct-play private cinema** across all your screens.

Traditional acquisition bots dump files onto cloud drives and leave playback to someone else; standalone cloud players expect you to hunt down and save every link by hand. Mediary 2.0 closes the entire loop: tell **Cue** what movie, series, or anime you want (even from a vague plot memory) and confirm — the background **Agent** searches across your connected drives, picks the best release for your quality and subtitle preferences, transfers it into your own cloud drive, and **reads back the live directory to verify arrival**. Airing seasons patrol automatically for missing episodes, and if one episode has bad audio sync you can ask Cue to replace just that episode. The moment a file lands — **with zero FUSE mounts, zero STRM generation, and zero library scan waits** — open the Desktop app, Android phone, or living-room Android TV and press play.

- **End-to-end AI Agent acquisition, season patrol & single-episode replacement**: **Cue** researches release schedules, fuzzy plot clues, and on-demand candidates via live public web search (asking "is it out?" only checks without writing; explicit confirmation dispatches the job). Once you connect [your own search service](docs/sources.md) on the cinema host (with a one-click prompt for Claude Code / Codex to set up and verify automatically), the Agent pools multiple drives, runs scheduled episode patrols, reconciles community anime arc names against absolute episode numbers, and replaces individual episodes on request.
- **Direct native playback across four platforms**: macOS and Windows desktop apps bundle a standalone native `mpv` cinema window (4K HDR, Dolby Vision, ASS/bilingual subtitles); Android phone and Android TV clients stream directly from your drive's official CDN without server relays; Docker hosts include a built-in [Virtual Emby server](docs/virtual-emby.md) (enable **启用私人影院直连** in **设置 → 播放** for browser streaming and external players such as Infuse, VidHub, NetEase Filmly, and Yamby).
- **Free standalone forever, optional multi-device sync**: standalone Desktop and Docker installations are free forever. Optionally enable **[Mediary Sync](https://sync.mediaryscout.app/checkout)** with email sign-in (no manual recovery keys to write down) to keep **1 cinema host + up to 4 viewing devices** in sync across your library, playback progress, preferred subtitles, Cue's taste memory, and drive credentials you explicitly share — queue a title from your phone outside, and your home cinema host acquires it automatically.

Community: this project participates in and endorses the [LINUX DO community](https://linux.do), where self-hosters share cloud-drive tips and deployment help.

---

## Install & Direct Downloads

### 1. Native Clients (1-click direct binary downloads via Cloudflare R2)

| Platform | Direct Download | Notes |
|---|---|---|
| **macOS** (Apple Silicon, macOS 15+) | [**Download `.dmg`**](https://updates.mediaryscout.app/desktop/Mediary-Scout-macOS-arm64.dmg) | Apple signed & notarized, bundled native `mpv` window, verified background updates |
| **Windows** (64-bit x64) | [**Download `.exe`**](https://updates.mediaryscout.app/desktop/Mediary-Scout-Windows-x64.exe) | Bundled native `mpv` window (unsigned installer: click "Run anyway" if SmartScreen prompts) |
| **Android Phone** (ARM64) | [**Download `.apk`**](https://updates.mediaryscout.app/mobile/Mediary-Android-arm64.apk) | Viewing client (sign in with your Sync email or scan host QR), direct 6-drive CDN playback + web-enabled Cue |
| **Android TV** (ARM64 / ARMv7) | [**Download `.apk`**](https://updates.mediaryscout.app/tv/Mediary-TV.apk) | Living-room TV client (pair via QR or short code), D-pad edition switching, bilingual/ASS subtitles & direct playback |

> Historical releases are archived on [GitHub Releases](https://github.com/fancydirty/mediary-scout/releases). We do not currently ship a standalone iOS installer; on iPhone, iPad, and Apple TV, connect Infuse, VidHub, or NetEase Filmly to your Docker host's [built-in Virtual Emby](docs/virtual-emby.md) for direct playback.

### 2. Docker Compose (NAS / Home Server / Linux)

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
# Optional Docker Hub mirror for Mainland China networks:
# echo 'DOCKER_MIRROR=docker.1ms.run' >> .env
# Default port is 3000; if 3000 is already in use on your host, override it:
# echo 'WEB_PORT=3300' >> .env
docker compose up -d
```

Open `http://<host-lan-ip>:3000` (or your `WEB_PORT`) in your browser. Future updates are one click in **Settings → 系统与更新**, or scheduled automatically every day. Remote administration supports **built-in Tailscale**, **OpenTunnel HTTPS** (auto-assigned domain protected by your instance password), and custom reverse proxies — and paired phone or desktop clients can copy the host's remote URL in one click from **Cinema Devices**. Full instructions and an AI-assisted deployment prompt are in the **[Deploy Guide](docs/deploy.md)** (Chinese).

### 3. Desktop Host vs. Docker Host

| Dimension | Desktop App (macOS / Windows) | Docker Compose (NAS / Server) |
|---|---|---|
| **Best for** | Instant setup on your Mac or PC, zero Docker needed | 24/7 always-on home NAS or server |
| **Database** | Local SQLite | Containerized PostgreSQL |
| **Playback** | Bundled standalone native `mpv` window | Browser stream & external players after enabling [built-in Virtual Emby](docs/virtual-emby.md) |
| **Agent scheduled tracking** | Runs scheduled checks while open; catches up missed slots on wake | 24/7 automated episode patrol |
| **Phones / TV / Away from home** | Can act as your Cinema Host with [Mediary Sync](https://sync.mediaryscout.app/checkout) for phones, TV, and secondary computers | LAN / Tailscale / OpenTunnel web access + full 4-platform native client access with Mediary Sync |

---

## Highlights in 2.0

- **Deterministic guardrails over Agent automation & six-drive failover**: connect **115, Quark, UC Drive, GuangYaPan, 123Pan, and Tianyi** via QR login (manual token steps included in the [Deploy Guide](docs/deploy.md)). The Agent proposes candidates and judges editions while deterministic workflow gates check quota and verify real files on disk after transfer; when a title exists on multiple drives and one copy goes missing, playback fails over automatically to a healthy drive, and expired drive sessions surface clearly under **需要处理**.
- **Cross-device preferred subtitles & unified progress**: phone and desktop viewing clients delegate subtitle search and single-file package import to your online cinema host. Pick a bilingual or ASS subtitle on your Mac and your phone or TV automatically loads that same subtitle when you resume; watch progress merges per episode across drives.
- **Model Center & web-grounded Cue**: standard OpenAI Chat Completions across 14 provider presets plus custom gateways with encrypted custom headers, activated in one step via **测试并使用**. The saved public HTTPS model assigned to Cue syncs encrypted across the cinema so mobile Cue works immediately without re-entering API keys; localhost/LAN models (such as Ollama) stay on the host. Raw chat transcripts and attachments never enter Mediary Sync (when calling a cloud LLM, the active turn's conversation context and attached images are sent to your chosen model provider).
- **Clean `0BSD` open-source boundary & AI-assisted source setup**: the repository ships zero built-in public media scrapers or keyless subtitle crawlers. Organizing media already on your drives works out of the box (Desktop plays immediately via bundled `mpv`; Docker browser playback works once [Virtual Emby](docs/virtual-emby.md) is enabled). On-demand lookups can use [public web research](docs/web-research.md), while dedicated indexing and scheduled episode tracking use [your own search service or connector](docs/sources.md) on the cinema host (with a one-click prompt for Claude Code / Codex to research, connect, and verify).

---

## More Docs

- [Deploy Guide](docs/deploy.md) (Chinese) · [Official Website](https://mediaryscout.app) · [Live Demo](https://demo.mediaryscout.app)
- [Built-in Virtual Emby](docs/virtual-emby.md) (Chinese): zero STRM, zero FUSE mounts, zero library scans
- [Connecting Search Services & Connectors](docs/sources.md) · [Public Web Research](docs/web-research.md) (Chinese)
- [Agent API](docs/agent-api.md): let coding agents such as Claude Code, Codex, or OpenClaw operate Mediary
- [Architecture Overview](docs/architecture.md)

## Disclaimer

Mediary Scout is open-source, self-hosted software. It does not host or distribute media content. Only manage media and services that you are authorized to access. Mediary Scout is not affiliated with any cloud drive provider, TMDB, or third-party service.

## Credits

- [p115client](https://github.com/ChenyangGao/p115client): 115 API reference
- [p123client](https://github.com/ChenyangGao/p123client): 123Pan API reference
- [AList](https://github.com/AlistGo/alist): GuangYaPan API reference (`drivers/guangyapan`)
- [cloud189-auto-save](https://github.com/1307super/cloud189-auto-save) / [cloudpan189-api](https://github.com/tickstep/cloudpan189-api): Tianyi API references
- [TMDB](https://www.themoviedb.org/): film and TV metadata (this product is not endorsed or certified by TMDB)

## Star History

<a href="https://www.star-history.com/?repos=fancydirty%2Fmediary-scout&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&theme=dark&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
  </picture>
</a>
