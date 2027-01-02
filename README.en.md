<p align="center">
  <img src="docs/images/hero.svg" alt="Mediary 2.0" width="640">
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml"><img src="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fancydirty/mediary-scout/releases"><img src="https://img.shields.io/github/v/release/fancydirty/mediary-scout?display_name=tag" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-35D477?labelColor=121c18" alt="0BSD License"></a>
</p>

<p align="center">
  <a href="#install--direct-downloads">📥 Direct Downloads</a> ·
  <a href="https://mediaryscout.app">🌐 Website</a> ·
  <a href="https://mediaryscout.app/#library">🔭 Interactive Preview</a> ·
  <a href="#try-sync-free-for-7-days">📺 Try Sync free for 7 days</a> ·
  <a href="README.md">中文</a>
</p>

Bring films and series from **115, Quark, UC Drive, GuangYaPan, 123Pan, Tianyi, and PikPak** into one library. The desktop and Docker apps are free to use on their own, with no Mediary account required.

**Ask Cue for a film from your phone while you're out. Pick it up on the living-room TV when you get home.** Even a scene you remember can help Cue identify the title. Once you confirm, your online host finds a version that matches your quality and subtitle preferences, saves it to your drive, and checks the actual files. You can start watching without mounting a drive, generating STRM files, or waiting for a library scan.

- **End-to-end AI Agent acquisition, season patrol & single-episode replacement**: **Cue** researches release schedules, fuzzy plot clues, and on-demand candidates via live public web search (asking "is it out?" only checks without writing; explicit confirmation dispatches the job). Instead of bundling brittle public scrapers, Mediary ships a **built-in source-discovery Skill (`mediary-sources`)** — copy one prompt to Claude Code, Codex, or another AI Agent to automatically discover, build, wire up, and verify [a resource connector](docs/sources.md) on your cinema host, unlocking multi-drive search, scheduled season patrols, anime arc/episode alignment, and single-episode replacement.
- **Direct native playback across four platforms**: macOS and Windows desktop apps bundle a standalone native `mpv` cinema window (4K HDR, Dolby Vision, ASS/bilingual subtitles); Android phone and Android TV clients stream directly from your drive's official CDN without server relays; Docker hosts include a built-in [Virtual Emby server](docs/virtual-emby.md) (enable **Direct Private Cinema** (`启用私人影院直连`) in **Settings → Playback** (`设置 → 播放`) for browser streaming and external players such as Infuse, VidHub, NetEase Filmly, and Yamby).
- **Pick up where you paused.** Your library, playback position, preferred subtitles, and Cue's recommendations follow you across screens. You choose which drive logins to share.

### Try Sync free for 7 days

1. [Download the free desktop app or install Docker on your NAS](#install--direct-downloads). Open **Settings → Multi-device Sync** (`设置 → 多端同步`), choose **免费体验 7 天**, and verify your email. Eligible new users get seven days immediately, with no upfront payment or card required. Returning users can sign in with the same email.
2. Choose which drives to share and set this computer or NAS as your cinema host. Keep it online so Cue can queue films and track new episodes while you're away.
3. Sign in on your phone or scan the QR code in **Cinema Devices** (`影院设备`). To start with a TV, choose **连接客厅电视** on the welcome screen. The same window guides you through setup, then asks for the eight letters on your TV. Check that the four digits match on both screens before approving.

One host can serve up to four viewing devices. Each email address or host qualifies for one trial. If you choose to continue, pay once with WeChat Pay or Alipay for 30 days (¥10) or 365 days (¥68 introductory price). Any trial time left carries over. There is no automatic renewal. Local search, episode tracking, desktop `mpv`, and Docker [Virtual Emby](docs/virtual-emby.md) stay free forever.

---

## Mediary 2.0 App Screenshots

<p align="center">
  <img src="docs/images/desktop-library.png" alt="Mediary 2.0 Desktop library poster wall and cross-device Continue Watching" width="100%">
</p>

| Show details, multi-drive releases & direct episode playback | Cue AI companion with live web research & one-click acquisition |
|:---:|:---:|
| ![Desktop show details modal with episodes and cloud-drive releases](docs/images/desktop-detail.png) | ![Desktop Cue live recommendation cards with web grounding](docs/images/desktop-cue.png) |

| Episode tracking & multi-drive arrival calendar | Android TV living-room cinema (real device) |
|:---:|:---:|
| ![Desktop episode tracking feed and arrival calendar](docs/images/desktop-feed.png) | ![Android TV living-room home screen on Sony BRAVIA](docs/images/tv-home.png) |

### Android Mobile App (Real Device)

| Library & Continue Watching | Show Details & Episodes | Cue AI Companion |
|:---:|:---:|:---:|
| <img src="docs/images/mobile-library.png" alt="Android mobile library poster wall" width="240"> | <img src="docs/images/mobile-detail.png" alt="Android mobile show details" width="240"> | <img src="docs/images/mobile-cue.png" alt="Android mobile Cue AI companion" width="240"> |

## Install & Direct Downloads

### 1. Native Clients (1-click direct binary downloads via Cloudflare R2)

| Platform | Direct Download | Notes |
|---|---|---|
| **macOS** (Apple Silicon, macOS 15+) | [**Download `.dmg`**](https://updates.mediaryscout.app/desktop/Mediary-Scout-macOS-arm64.dmg) | Apple signed & notarized, bundled native `mpv` window, verified background updates |
| **Windows** (64-bit x64) | [**Download `.exe`**](https://updates.mediaryscout.app/desktop/Mediary-Scout-Windows-x64.exe) | Bundled native `mpv` window (unsigned installer: click "Run anyway" if SmartScreen prompts) |
| **Android Phone** (ARM64) | [**Download `.apk`**](https://updates.mediaryscout.app/mobile/Mediary-Android-arm64.apk) | Sign in by email or scan the host QR code for direct playback from supported cloud drives and web-enabled Cue. PikPak support is coming in a phone update. |
| **Android TV** (ARM64 / ARMv7) | [**Download `.apk`**](https://updates.mediaryscout.app/tv/Mediary-TV.apk) | Living-room TV client (pair via QR or short code), D-pad edition switching, bilingual/ASS subtitles & direct playback |

> Historical releases are archived on [GitHub Releases](https://github.com/fancydirty/mediary-scout/releases). We do not currently ship a standalone iOS installer; on iPhone, iPad, and Apple TV, connect Infuse, VidHub, or NetEase Filmly to your Docker host's [built-in Virtual Emby](docs/virtual-emby.md) for direct playback.

### 2. Docker Compose (NAS / Home Server / Linux)

#### A. Prebuilt multi-architecture image (recommended for NAS panels, fnOS, ZSpace, Synology, and 1Panel)

In your panel, create a project using Docker Compose v2.24 or later. Paste the full contents of [`docker-compose.image.yml`](docker-compose.image.yml) and start the project. Docker pulls `ghcr.io/fancydirty/mediary-scout:latest` for your host (`amd64` or `arm64`) with no local build. Keep the `updater` service for one-click updates and optional daily updates from the web interface.

To deploy from the command line, save the file in an empty directory and run this command from that directory.

```bash
docker compose -f docker-compose.image.yml up -d
```

#### B. Build from source (developers and custom builds)

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
# Optional Docker Hub mirror for Mainland China networks:
# echo 'DOCKER_MIRROR=docker.1ms.run' >> .env
# Default port is 3000; if 3000 is already in use on your host, override it:
# echo 'WEB_PORT=3300' >> .env
docker compose up -d
```

Open `http://<host-lan-ip>:3000` (or your `WEB_PORT`) in your browser. Future updates are one click in **Settings → System & Updates** (`系统与更新`), or scheduled automatically every day. Remote administration supports **built-in Tailscale**, **OpenTunnel HTTPS** (auto-assigned domain protected by your instance password), and custom reverse proxies — and paired phone or desktop clients can copy the host's remote URL in one click from **Cinema Devices**. Full instructions and an AI-assisted deployment prompt are in the **[Deploy Guide](docs/deploy.md)** (Chinese).

### 3. Desktop Host vs. Docker Host

| Dimension | Desktop App (macOS / Windows) | Docker Compose (NAS / Server) |
|---|---|---|
| **Best for** | Instant setup on your Mac or PC, zero Docker needed | 24/7 always-on home NAS or server |
| **Database** | Local SQLite | Containerized PostgreSQL |
| **Playback** | Bundled standalone native `mpv` window | Browser stream & external players after enabling [built-in Virtual Emby](docs/virtual-emby.md) |
| **Agent scheduled tracking** | Runs scheduled checks while open; catches up missed slots on wake | 24/7 automated episode patrol |
| **Phones / TV / Away from home** | [Try Sync free for 7 days](#try-sync-free-for-7-days) to connect phones, a TV, or another computer to your desktop host | LAN / Tailscale / OpenTunnel web access + full 4-platform native client access with Mediary Sync |

---

## Highlights in 2.0

- **Automatic failover across seven drives** works with **115, Quark, UC Drive, GuangYaPan, 123Pan, Tianyi, and PikPak**. [PikPak](docs/pikpak.md) supports cloud downloads from magnet links and direct HTTP(S) URLs. For setup, see the [Deploy Guide](docs/deploy.md). The Agent proposes candidates and judges editions while deterministic workflow gates check quota and verify real files on disk after transfer; when a title exists on multiple drives and one copy goes missing, playback fails over automatically to a healthy drive, and expired drive sessions surface clearly under **Needs Attention** (`需要处理`).
- **Cross-device preferred subtitles & unified progress**: phone and desktop viewing clients delegate subtitle search and single-file package import to your online cinema host. Pick a bilingual or ASS subtitle on your Mac and your phone or TV automatically loads that same subtitle when you resume; watch progress merges per episode across drives.
- **Model Center & web-grounded Cue**: standard OpenAI Chat Completions across 14 provider presets plus custom gateways with encrypted custom headers, activated in one step via **Test & Activate** (`测试并使用`). The saved public HTTPS model assigned to Cue syncs encrypted across the cinema so mobile Cue works immediately without re-entering API keys; localhost/LAN models (such as Ollama) stay on the host. Raw chat transcripts and attachments never enter Mediary Sync (when calling a cloud LLM, the active turn's conversation context and attached images are sent to your chosen model provider).
- **Clean `0BSD` open-source boundary & built-in source-discovery Skill**: the repository ships zero built-in public media scrapers or keyless subtitle crawlers — without pushing manual scraper hunting onto you. Organizing media already on your drives works out of the box (Desktop plays immediately via bundled `mpv`; Docker browser playback works once [Virtual Emby](docs/virtual-emby.md) is enabled). On-demand lookups can use [public web research](docs/web-research.md); for dedicated indexing and scheduled episode tracking, hand Mediary's built-in **source-discovery Skill ([`skills/mediary-sources`](docs/sources.md))** to Claude Code, Codex, or your coding agent so it automatically researches, builds, connects, and verifies a resource connector for your cinema host.

---

## More Docs

- [Deploy Guide](docs/deploy.md) (Chinese) · [Official Website](https://mediaryscout.app) · [Interactive Preview](https://mediaryscout.app/#library)
- [Built-in Virtual Emby](docs/virtual-emby.md) (Chinese): zero STRM, zero FUSE mounts, zero library scans
- [PikPak Open Platform Auth & Setup](docs/pikpak.md) (Chinese): OAuth authorization, magnet links, and HTTP(S) cloud downloads
- [Connecting Search Services & Connectors](docs/sources.md) · [Public Web Research](docs/web-research.md) (Chinese)
- [Agent API](docs/agent-api.md): let coding agents such as Claude Code, Codex, or OpenClaw operate Mediary
- [Architecture Overview](docs/architecture.md)

## Security & Privacy

- **Field-level encrypted credentials**: cloud-drive sessions, Model Center API keys, and sensitive instance settings are stored with field-level `AES-256-GCM` encryption at rest on your own machine (protected via OS `safeStorage`, protected keyfile, or `MEDIARY_MASTER_KEY`; protect database backups carefully as non-secret library and chat records remain plaintext).
- **Default-OFF anonymous diagnostics**: optional anonymous diagnostics (`pulse.mediaryscout.app`) is **OFF by default**, never persists client IPs (used only transiently in edge memory for rate limiting), excludes all media titles, file paths, and account identifiers/credentials (sending only coarse activation/usage buckets and boolean flags after explicit opt-in), can be previewed as live JSON in-app before opt-in, deletes its local installation UUID immediately on opt-out (uploaded anonymous snapshots expire automatically after 90 days), and can be hard-locked off via `MEDIARY_TELEMETRY_DISABLED=1`.
- **Vulnerability reporting**: please report security issues privately via [GitHub Private Vulnerability Reporting](https://github.com/fancydirty/mediary-scout/security/advisories/new) or `support@mediaryscout.app` — never in public issues. Full architecture and disclosure policy: [`SECURITY.md`](SECURITY.md).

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
