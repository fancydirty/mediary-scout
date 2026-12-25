import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CinemaEpisode } from "./cinema-types.js";
import type { MpvIpcClient } from "./mpv-player.js";

export type CinemaArt = { base: string; root: string; decode: (bytes: Buffer) => Buffer };
const maxBytes = 2 * 1024 * 1024;

async function readStill(art: CinemaArt, name: string, signal: AbortSignal) {
  if (!/^[A-Za-z0-9_-]{1,120}\.(?:jpg|jpeg|png|webp)$/i.test(name)) return;
  const res = await fetch(art.base + "api/tmdb-image/w342/" + name, { signal, redirect: "error", credentials: "omit" });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxBytes ||
      !/^image\/(jpeg|png|webp)$/i.test(res.headers.get("content-type") ?? "")) {
    await res.body?.cancel();
    return;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); return; }
    chunks.push(value);
  }
  if (!size || signal.aborted) return;
  const raw = art.decode(Buffer.concat(chunks));
  if (raw.length !== 256 * 144 * 4) return;
  // Premultiplied BGRA. Round just the corners of this bounded thumbnail.
  for (let y = 0; y < 18; y++) for (let x = 0; x < 18; x++) {
    const a = Math.min(1, Math.max(0, 18.5 - Math.hypot(x - 17.5, y - 17.5)));
    for (const row of [y,143-y]) for (const col of [x,255-x]) {
      const offset = (row * 256 + col) * 4;
      for (let c = 0; c < 4; c++) raw[offset+c] = Math.round(raw[offset+c]! * a);
    }
  }
  return raw;
}

/** Only the main process supplies paths and placement to overlay-add. The Lua
 * script can request one visible page by its first episode or the current still. */
export class CinemaStills {
  private request: AbortController | undefined;
  private readonly slots = new Set<number>();

  constructor(private readonly ipc: MpvIpcClient, private readonly art: CinemaArt, private readonly live: () => boolean) {}

  clear() {
    this.request?.abort();
    if (this.ipc.connected) for (const id of this.slots) void this.ipc.sendCommand(["overlay-remove", id]).catch(() => {});
    this.slots.clear();
  }

  async show(episodes: CinemaEpisode[], index: number, preview: boolean, session: AbortSignal): Promise<string[]> {
    this.clear();
    const first = episodes[index];
    if (!first || !this.live()) return [];
    this.request = new AbortController();
    const signal = AbortSignal.any([session, this.request.signal, AbortSignal.timeout(5000)]);
    const { w, h } = await this.ipc.sendCommand(["get_property", "osd-dimensions"]) as { w: number; h: number };
    if (!(w > 0 && h > 0) || signal.aborted) return [];
    // Keep in sync with the fixed desktop layout in mediary-osc.lua.
    const scale = Math.min(w / 1188, h / 622);
    const px = (n: number) => Math.round(n * scale);
    const count = preview ? 1 : Math.min(7, episodes.filter(e => e.seasonNumber === first.seasonNumber).length,
      Math.floor((Math.round(h / scale) - 228) / 58));
    const mouse = preview ? await this.ipc.sendCommand(["get_property", "mouse-pos"]) as { x: number } : null;
    const x = mouse ? Math.round(Math.min(w-px(94), Math.max(px(94), mouse.x))) - px(80) : w - px(328);
    if (!Number.isFinite(x) || signal.aborted) return [];
    const ids: string[] = [];
    await Promise.all(episodes.slice(index, index+count).map(async (ep,i) => {
      if (!ep.still || ep.seasonNumber !== first.seasonNumber) return;
      const data = await readStill(this.art,ep.still,signal).catch(() => undefined);
      if (!data || signal.aborted || !this.live()) return;
      mkdirSync(this.art.root,{ recursive:true, mode:0o700 });
      const dir = mkdtempSync(path.join(this.art.root,"still-"));
      try {
        const file = path.join(dir,"frame.bgra");
        writeFileSync(file,data,{mode:0o600});
        const y = preview ? h-px(232) : h-px(89+(count-i)*58);
        this.slots.add(40+i);
        await this.ipc.sendCommand(["overlay-add",40+i,x,y,file,0,"bgra",256,144,1024,
          px(preview ? 160 : 74),px(preview ? 90 : 42)]);
        if (!signal.aborted) ids.push("e"+(index+i+1));
      } finally {
        rmSync(dir,{recursive:true,force:true});
      }
    }).map(task => task.catch(() => {})));
    return ids;
  }
}
