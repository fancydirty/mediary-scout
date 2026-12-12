import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import fc from "fast-check";
import { CinemaWebPlayer } from "./cinema-web-player";

it("a detached player must not start video before React can handle loadedmetadata", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 3600 }), fc.integer({ min: 1, max: 100 }), (startSeconds, episodeNumber) => {
    const markup = renderToStaticMarkup(createElement(CinemaWebPlayer, {
      itemId: "episode", url: `https://media.invalid/episode-${episodeNumber}.mp4`,
      title: "测试", tmdbId: 1, mediaType: "tv", seasonNumber: 1, episodeNumber, startSeconds,
      subtitles: [], isDemo: false, desktopMpvReady: false, onDesktopHandoff() {}, onToast() {}, onClose() {},
    }));
    expect(markup).toContain("<video");
    expect(markup).not.toMatch(/<(?:video|source)\b[^>]*\bsrc=/);
  }), { numRuns: 12 });
});
