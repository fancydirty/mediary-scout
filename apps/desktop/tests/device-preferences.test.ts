import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertDevicePreferenceSender,
  parseDevicePreferenceChange,
  readLocalDevicePreferences,
  writeLocalDevicePreferences,
} from "../src/device-preferences.js";

describe("desktop preference persistence", () => {
  let userData: string;
  let file: string;

  beforeEach(() => {
    userData = mkdtempSync(path.join(os.tmpdir(), "mediary-device-preferences-"));
    file = path.join(userData, "device-preferences.json");
  });

  afterEach(() => rmSync(userData, { recursive: true, force: true }));

  it("returns defaults without creating a preference file", () => {
    expect(readLocalDevicePreferences(file)).toEqual({ autoDownloadUpdates: true, keepRunning: true, speed: 1, subtitles: "preferred", subtitleSize: "md" });
    expect(readdirSync(userData)).toEqual([]);
  });

  it("restores saved local preferences and updates the existing file", () => {
    writeLocalDevicePreferences(file, { autoDownloadUpdates: true, keepRunning: false, speed: 1.5, subtitles: "off", subtitleSize: "lg" });
    expect(readLocalDevicePreferences(file)).toEqual({ autoDownloadUpdates: true, keepRunning: false, speed: 1.5, subtitles: "off", subtitleSize: "lg" });
    writeLocalDevicePreferences(file, { autoDownloadUpdates: true, keepRunning: false, speed: 2, subtitles: "off", subtitleSize: "sm" });
    expect(readLocalDevicePreferences(file)).toEqual({ autoDownloadUpdates: true, keepRunning: false, speed: 2, subtitles: "off", subtitleSize: "sm" });
    expect(readdirSync(userData)).toEqual(["device-preferences.json"]);
  });

  it.each(["preferred", "zh", "hans", "hant", "bilingual", "embedded", "off"] as const)(
    "round trips %s through the IPC validator and preference file", (subtitles) => {
      expect(parseDevicePreferenceChange("subtitles", subtitles)).toEqual({ key: "subtitles", value: subtitles });
      writeLocalDevicePreferences(file, { ...readLocalDevicePreferences(file), subtitles });
      expect(readLocalDevicePreferences(file).subtitles).toBe(subtitles);
    },
  );

  it("restores valid fields from legacy data and disables auto-downloads on malformed input", () => {
    writeFileSync(file, '{"openAtLogin":true,"keepRunning":false,"speed":"2"}');
    expect(readLocalDevicePreferences(file)).toEqual({ autoDownloadUpdates: true, keepRunning: false, speed: 1, subtitles: "preferred", subtitleSize: "md" });
    writeFileSync(file, '{"keepRunning":');
    expect(readLocalDevicePreferences(file)).toEqual({ autoDownloadUpdates: false, keepRunning: true, speed: 1, subtitles: "preferred", subtitleSize: "md" });
    for (const raw of ["null", "[]", '"invalid"', '{"autoDownloadUpdates":"false"}', '{"autoDownloadUpdates":null}', '{"autoDownloadUpdates":1}']) {
      writeFileSync(file, raw);
      expect(readLocalDevicePreferences(file).autoDownloadUpdates).toBe(false);
    }
    writeFileSync(file, '{"subtitleSize":"unknown","speed":1.25,"subtitles":"zh"}');
    expect(readLocalDevicePreferences(file)).toEqual({ autoDownloadUpdates: true, keepRunning: true, speed: 1.25, subtitles: "zh", subtitleSize: "md" });
  });

  it("surfaces a failed write and cleans up the temporary file", () => {
    mkdirSync(file);
    expect(() => writeLocalDevicePreferences(file, { autoDownloadUpdates: true, keepRunning: false, speed: 2, subtitles: "off", subtitleSize: "lg" })).toThrow();
    expect(readdirSync(userData)).toEqual(["device-preferences.json"]);
  });
});

describe("desktop preference IPC validation", () => {
  it.each([
    ["openAtLogin", true], ["keepRunning", false], ["autoDownloadUpdates", false],
    ["speed", 1], ["speed", 1.25], ["speed", 1.5], ["speed", 2],
    ["subtitles", "preferred"], ["subtitles", "zh"], ["subtitles", "off"],
    ["subtitleSize", "sm"], ["subtitleSize", "md"], ["subtitleSize", "lg"],
  ])("accepts %s = %s", (key, value) => {
    expect(parseDevicePreferenceChange(key, value)).toEqual({ key, value });
  });

  it.each([
    ["openAtLogin", 1], ["autoDownloadUpdates", "false"], ["keepRunning", "false"], ["keepRunning", null],
    ["speed", "1.25"], ["speed", 1.75], ["speed", NaN], ["speed", Infinity],
    ["subtitles", "eng"], ["subtitles", ["off"]], ["__proto__", true], ["constructor", true],
    ["subtitleSize", "xl"], ["subtitleSize", 1],
    [null, true], [undefined, true],
  ])("rejects %s = %s", (key, value) => {
    expect(() => parseDevicePreferenceChange(key, value)).toThrow("无效的本机偏好设置");
  });

  it("accepts only the actual app window top frame on the current loopback origin", () => {
    const baseUrl = "http://127.0.0.1:41237/";
    const frame = { url: `${baseUrl}settings?section=device` };
    const contents = { mainFrame: frame };
    const event = { sender: contents, senderFrame: frame };
    expect(() => assertDevicePreferenceSender(event, contents, baseUrl)).not.toThrow();

    expect(() => assertDevicePreferenceSender({ ...event, sender: { mainFrame: frame } }, contents, baseUrl)).toThrow();
    expect(() => assertDevicePreferenceSender({ ...event, senderFrame: { ...frame } }, contents, baseUrl)).toThrow();
    expect(() => assertDevicePreferenceSender({ ...event, senderFrame: null }, contents, baseUrl)).toThrow();
    expect(() => assertDevicePreferenceSender(event, undefined, baseUrl)).toThrow();
    expect(() => assertDevicePreferenceSender(event, contents, null)).toThrow();

    for (const url of ["http://127.0.0.1:41238/", "https://127.0.0.1:41237/", "http://localhost:41237/", "about:blank"]) {
      frame.url = url;
      expect(() => assertDevicePreferenceSender(event, contents, baseUrl)).toThrow();
    }
  });
});
