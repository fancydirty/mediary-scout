# r/selfhosted 发帖 — 最终可粘贴版

## Title

Mediary Scout: a self-hosted personal cinema for your cloud drives (TMDB, Virtual Emby, 0BSD)

## Body

- **Repo:** https://github.com/fancydirty/mediary-scout
- **Read-only demo:** https://demo.mediaryscout.app
- **License:** 0BSD

Mediary Scout organizes the movies and shows already on your own cloud drives. Connect Quark, UC, 115, 123Pan, GuangYaPan, or Tianyi and match your files with TMDB for posters, show details, and episode information. You can stream directly with HTTP 302 redirects or connect a compatible player via Virtual Emby, without mounting a drive or generating STRM files.

Cue is an AI cinema companion for movie conversations and recommendations. It can use an OpenAI-compatible endpoint you configure. AI is not required to browse or play your library.

Automated tracking is optional and only uses resource connectors you configure. The default install does not provide a media catalog or search endpoint. Use authorized media and services.

The app is available for macOS and Windows. For a NAS or home server, Docker Compose runs the web app, Postgres, and updater. The app UI is primarily Chinese; the website has an English overview.

If you already manage media on several cloud drives, feedback on the library and player integration is welcome.

## Suggested screenshot

`docs/images/desktop-library.png` — the unified library and per-episode progress.
