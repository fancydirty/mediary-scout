# Mediary 2.0 Design System (巡影 × 影伴 Cue)

## 1. Emerald Cinema · 翡翠暗绿
- **One theme across web and desktop.** The `:root` tokens define a cool, low-chroma black canvas (`H=152`). Dialogs and sheets lift the same palette. Movie photography and poster art provide most of the color.
- **Emerald** (`oklch(72.5% 0.172 150)`) highlights primary actions, progress, active controls and the next scheduled patrol. Keep the accent within 3% of the viewport.
- **No stickers on posters**: Posters stay pure photography (`aspect-ratio: 2 / 3`), rounded cleanly with quiet titles and metadata below.
- **Consumer-first language**: Primary navigation, hero, search, detail sheets, `/feed`, and `/cue` never leak internal jargon (`302`, `Remux`, `WEB-DL`, `PanSou`, `libmpv`, `Emby API`).

## 2. Typography
- **Self-hosted offline variable fonts** (zero external Google Fonts dependency for China Docker builds):
  - Display: `Fraunces Variable` (`@fontsource-variable/fraunces`) — **strictly upright Roman**, never italic.
  - UI / Body: `Geist Variable` (`@fontsource-variable/geist`) + system CJK stack (`PingFang SC`, `Noto Sans SC`).
  - Numbers: `.m2-tabular` (`font-variant-numeric: tabular-nums`) for counts, progress, years, and timestamps.

## 3. Navigation & Surfaces
- **Unified Top Shell (`CinemaShell`)**: Brand left · 4 centered tabs (`片库` `/` · `动态` `/feed` · `影伴` `/cue` · `设置` `/settings`, with restrained operational attention dot on `影伴`) · right side: Direct Search pill (`⌘K`) + Top-Right Dynamic Activity Capsule (`ActivityIsland`, hidden when idle).
- **Mobile (`≤768px`)**: Fixed 4-tab bottom navigation bar (`片库 · 动态 · 影伴 · 设置`); zero horizontal overflow.
- **Direct Search (`⌘K`)**: Live TMDB direct `一键获取` / `获取全剧` bypassing LLM completely, plus instant detail sheet opening for owned titles.
- **Scrollable Multi-Episode Detail Sheet**: Clicking any movie or multi-season series opens a responsive dialog (desktop centered, mobile bottom sheet) with playback triggers, inline web player, season switcher, and 4-state episode list.
- **Feed & Living Collections (`/feed`)**: Two high-signal sections — (A) 11-day `-7..今天..+3` interactive tracking & patrol war-report timeline (badges strictly on days with `badgeCount > 0`), and (B) borderless `本期为你挑的` Cue proactive editorial picks + `活体片单` (`CollectionSpecV3`, live 3-state library resolution, whole-list `一键收齐`, in-place drawer, and isolated `sideThread: true` Split-View Side-Chat).
- **Single Continuous Cue Companion (`/cue`)**: Lifelong continuous timeline with self-improving Umbrella Skills (`SKILL.md`), warm-prefix background review, interactive poster/radio choice cards, approval decks, and `待确认` operational inbox.
- **Unified Settings (`/settings`)**: Left-rail desktop tabs (`m2-settings-grid` / `m2-settings-rail`) harmonizing all forms onto single-layer surfaces and semantic `--m2-*` CSS variables.

## 4. Token Source of Truth
All color, surface, scrim, motion, and typography tokens are defined in [mediary-2.css](./app/mediary-2.css) and mapped via `@theme inline` for Tailwind CSS v4.
