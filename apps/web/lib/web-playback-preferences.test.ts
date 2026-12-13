import { afterEach, describe, expect, it, vi } from "vitest";
import { readWebPlaybackPreferences, saveWebPlaybackPreferences } from "./web-playback-preferences";

const key = "mediary.webPlayer.subPrefs.v1";
const defaults = { speed: 1, subtitles: "preferred", subtitleSize: "md", autoplayNext: true };

function useStorage(initial?: string) {
  const values = new Map(initial === undefined ? [] : [[key, initial]]);
  const storage = {
    getItem: vi.fn((name: string) => values.get(name) ?? null),
    setItem: vi.fn((name: string, value: string) => { values.set(name, value); }),
  };
  vi.stubGlobal("window", { localStorage: storage });
  return storage;
}

afterEach(() => vi.unstubAllGlobals());

describe("local Web playback preferences", () => {
  it("uses the old playback defaults on the server and without saved preferences", () => {
    expect(readWebPlaybackPreferences()).toEqual(defaults);
    expect(() => saveWebPlaybackPreferences({ speed: 2 })).toThrow();
    useStorage();
    expect(readWebPlaybackPreferences()).toEqual(defaults);
  });

  it("reads legacy sizing and disabled flags without writing to storage", () => {
    const storage = useStorage('{"size":"lg","disabled":true,"preferStyledAss":false}');
    expect(readWebPlaybackPreferences()).toEqual({ ...defaults, subtitleSize: "lg", subtitles: "off" });
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("merges partial settings into the same record, preserving the old renderer and other keys", () => {
    const storage = useStorage('{"size":"sm","disabled":true,"preferStyledAss":false,"future":7}');
    expect(saveWebPlaybackPreferences({ speed: 1.5, subtitles: "zh", autoplayNext: false })).toEqual({
      speed: 1.5, subtitles: "zh", subtitleSize: "sm", autoplayNext: false,
    });
    expect(saveWebPlaybackPreferences({ subtitleSize: "lg" })).toEqual({
      speed: 1.5, subtitles: "zh", subtitleSize: "lg", autoplayNext: false,
    });
    expect(JSON.parse(storage.getItem(key)!)).toMatchObject({ size: "lg", disabled: false, preferStyledAss: false, future: 7 });
    expect(saveWebPlaybackPreferences({ subtitles: "off" }).subtitles).toBe("off");
    expect(readWebPlaybackPreferences()).toEqual({ speed: 1.5, subtitles: "off", subtitleSize: "lg", autoplayNext: false });
  });

  it.each(["null", "[1]", "{", '{"speed":"2","size":"xl","subtitles":"en","autoplayNext":0}'])(
    "defaults for invalid data and can save a new valid preference (%s)", (raw) => {
      useStorage(raw);
      expect(readWebPlaybackPreferences()).toEqual(defaults);
      expect(saveWebPlaybackPreferences({ speed: 2 })).toEqual({ ...defaults, speed: 2 });
    },
  );

  it("falls back for a blocked read and surfaces failures from explicit saves", () => {
    const storage = useStorage();
    const error = new Error("blocked localStorage");
    storage.getItem.mockImplementationOnce(() => { throw error; });
    expect(readWebPlaybackPreferences()).toEqual(defaults);
    storage.getItem.mockImplementationOnce(() => { throw error; });
    expect(() => saveWebPlaybackPreferences({ speed: 2 })).toThrow(error);
    expect(storage.setItem).not.toHaveBeenCalled();
    storage.setItem.mockImplementationOnce(() => { throw error; });
    expect(() => saveWebPlaybackPreferences({ speed: 2 })).toThrow(error);
    expect(readWebPlaybackPreferences()).toEqual(defaults);
  });
});
