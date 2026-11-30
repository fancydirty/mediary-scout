# Mediary 2.0 Design System (巡影 × 影伴 Muse)

## 1. Visual Philosophy & Themes
- **Cinema-first darkness**: The UI recedes into ultra-low-chroma obsidian (`oklch(11.8% 0.005 152)`) so movie photography and poster art are the hero color source.
- **Locked Dual Theme**:
  - Default (`[data-theme="spotify"]`): Cool obsidian surfaces tinted at `H=152` with a singular Spotify Emerald accent (`oklch(72.5% 0.172 150)`) strictly bounded to ≤3% of the viewport (primary Play buttons, progress bars, toggles, and active activity indicators).
  - Alternate (`[data-theme="obsidian"]`): Warm obsidian (`H=68`) with warm sand accent (`oklch(82% 0.092 76)`) and crisp ivory Play CTA, toggled from the footer.
- **No stickers on posters**: Posters stay pure photography (`aspect-ratio: 2 / 3`), rounded cleanly with quiet titles and metadata below.
- **Consumer-first language**: Primary navigation, hero, search, detail sheets, Muse chat, and Spaces never leak internal jargon (`302`, `Remux`, `WEB-DL`, `PanSou`, `libmpv`, `Emby API`).

## 2. Typography
- **Self-hosted offline variable fonts** (zero external Google Fonts dependency for China Docker builds):
  - Display: `Fraunces Variable` (`@fontsource-variable/fraunces`) — **strictly upright Roman**, never italic.
  - UI / Body: `Geist Variable` (`@fontsource-variable/geist`) + system CJK stack (`PingFang SC`, `Noto Sans SC`).
  - Numbers: `.m2-tabular` (`font-variant-numeric: tabular-nums`) for counts, progress, years, and timestamps.

## 3. Navigation & Surfaces
- **Unified Top Shell (`CinemaShell`)**: Brand left · 4 centered tabs (`片库` `/` · `影伴` `/muse` · `空间` `/spaces` · `设置` `/settings`) · right side: Dual-Mode Search pill (`⌘K`) + Top-Right Dynamic Activity Capsule (`ActivityIsland`, hidden when idle).
- **Mobile (`≤768px`)**: Fixed 4-tab bottom navigation bar; zero horizontal overflow.
- **Dual-Mode Search (`⌘K`)**: Instant local library matches + live TMDB direct `一键获取` / `获取全剧` bypassing LLM completely + handoff to `/muse` when exploring by mood or plot.
- **Scrollable Multi-Episode Detail Sheet**: Clicking any movie or multi-season series opens a responsive dialog (desktop centered, mobile bottom sheet) with playback triggers, inline web player, season switcher, and 4-state episode list.
- **Single Continuous Muse Thread (`/muse`)**: Lifelong continuous timeline without a sidebar of fragmented chat threads; interactive poster choice cards, editable cognitive files, and collapsible human-readable Agent steps.
- **Declarative Spaces (`/spaces`)**: Hand-crafted studio blocks + Zod-validated `@json-render` recipes (`今晚片单`, `追更日历`, `片源巡检`, plus custom Spaces with inline natural-language rule tuning).
- **Unified Settings (`/settings`)**: Left-rail desktop tabs (`m2-settings-grid` / `m2-settings-rail`) harmonizing all legacy forms via semantic `--m2-*` CSS variables.

## 4. Token Source of Truth
All color, surface, scrim, motion, and typography tokens are defined in [mediary-2.css](file:///Users/dirtyfancy/projects/media-track/apps/web/app/mediary-2.css) and mapped via `@theme inline` for Tailwind CSS v4.
