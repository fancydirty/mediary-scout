import { describe, expect, it } from "vitest";
import {
  chooseManualEmbyMode,
  classifyEmbyHostScope,
  composeEmbyEndpoints,
  describeEmbyDriveScope,
  INITIAL_EMBY_SELECTION_STATE,
  normalizeEmbyOrigin,
  parseEmbyEndpoint,
  reconcileEmbySelection,
  resolveActiveEmbyMode,
  resolveEmbyEndpoints,
} from "./emby-endpoints";

describe("emby-endpoints concrete edge cases", () => {
  it("parses LAN IPv4, IPv6, and LAN hostnames with explicit and default ports", () => {
    expect(parseEmbyEndpoint("http://192.168.10.10:3300", "lan")).toEqual({
      origin: "http://192.168.10.10:3300",
      protocol: "HTTP",
      host: "192.168.10.10",
      port: "3300",
    });

    expect(parseEmbyEndpoint("http://[fd00::1234]:3300", "lan")).toEqual({
      origin: "http://[fd00::1234]:3300",
      protocol: "HTTP",
      host: "[fd00::1234]",
      port: "3300",
    });

    expect(parseEmbyEndpoint("https://nas.local:8443/", "lan")).toEqual({
      origin: "https://nas.local:8443",
      protocol: "HTTPS",
      host: "nas.local",
      port: "8443",
    });

    expect(parseEmbyEndpoint("http://fnos", "lan")).toEqual({
      origin: "http://fnos",
      protocol: "HTTP",
      host: "fnos",
      port: "80",
    });

    expect(parseEmbyEndpoint("http://istoreos.lan:3000", "lan")).toEqual({
      origin: "http://istoreos.lan:3000",
      protocol: "HTTP",
      host: "istoreos.lan",
      port: "3000",
    });
  });

  it("parses public HTTPS domains and global IPv6 with default 443 and custom ports", () => {
    expect(parseEmbyEndpoint("https://cinema.example.net", "public")).toEqual({
      origin: "https://cinema.example.net",
      protocol: "HTTPS",
      host: "cinema.example.net",
      port: "443",
    });

    expect(parseEmbyEndpoint("https://[2001:db8::42]:8443", "public")).toEqual({
      origin: "https://[2001:db8::42]:8443",
      protocol: "HTTPS",
      host: "[2001:db8::42]",
      port: "8443",
    });
  });

  it("rejects non-canonical IPv4 shorthand, percent-encoded authorities, paths, credentials, and plain-HTTP public URLs", () => {
    for (const bad of [
      "http://2130706433:3000",
      "http://0177.0.0.1:3000",
      "http://0x7f.0.0.1:3000",
      "http://192.168.1:3000",
      "http://%6e%61%73.local:3000",
      "http://192.168.10.10:3300/emby",
      "https://cinema.example.com/emby",
      "https://cinema.example.com?token=abc",
      "https://cinema.example.com#frag",
      "https://user:pass@cinema.example.com",
      "https://@cinema.example.com",
      "http://cinema.example.com",
      "ws://192.168.10.10:3300",
      "javascript:alert(1)",
    ]) {
      expect(normalizeEmbyOrigin(bad)).toBeNull();
      expect(normalizeEmbyOrigin(bad, "lan")).toBeNull();
      expect(normalizeEmbyOrigin(bad, "public")).toBeNull();
    }
  });

  it("never mislabels a public URL as LAN or a LAN URL as public", () => {
    expect(classifyEmbyHostScope("cinema.example.com")).toBe("public");
    expect(normalizeEmbyOrigin("https://cinema.example.com", "lan")).toBeNull();
    expect(normalizeEmbyOrigin("http://192.168.1.20:3300", "public")).toBeNull();
    expect(normalizeEmbyOrigin("https://nas.local:8443", "public")).toBeNull();
  });

  it("preserves backward compatibility when endpoints prop is omitted", () => {
    expect(
      resolveEmbyEndpoints({
        currentOrigin: "http://192.168.10.10:3300",
        fallbackOrigin: "http://localhost:3300",
        isRemote: false,
      }),
    ).toEqual({
      lan: "http://192.168.10.10:3300",
      public: null,
    });

    expect(
      resolveEmbyEndpoints({
        currentOrigin: "https://home.example.com",
        fallbackOrigin: "https://home.example.com",
        isRemote: true,
      }),
    ).toEqual({
      lan: null,
      public: "https://home.example.com",
    });

    // Remote request whose server fallbackOrigin defaulted to localhost must not invent a LAN origin
    expect(
      resolveEmbyEndpoints({
        currentOrigin: null,
        fallbackOrigin: "http://localhost:3300",
        isRemote: true,
      }),
    ).toEqual({
      lan: null,
      public: null,
    });
  });

  it("prefers the available endpoint matching current access and falls back cleanly when active endpoint disappears", () => {
    const both = {
      lan: "http://192.168.10.10:3300",
      public: "https://cinema.example.net",
    };

    expect(
      resolveActiveEmbyMode(INITIAL_EMBY_SELECTION_STATE, {
        endpoints: both,
        currentOrigin: "http://192.168.10.10:3300",
        isRemote: false,
      }),
    ).toBe("lan");

    expect(
      resolveActiveEmbyMode(INITIAL_EMBY_SELECTION_STATE, {
        endpoints: both,
        currentOrigin: "https://cinema.example.net",
        isRemote: true,
      }),
    ).toBe("public");

    // User manually switches to public while visiting on LAN
    let state = chooseManualEmbyMode("public", both);
    expect(
      resolveActiveEmbyMode(state, {
        endpoints: both,
        currentOrigin: "http://192.168.10.10:3300",
        isRemote: false,
      }),
    ).toBe("public");

    // Public URL changes via props: stays on public with new URL
    const rotated = {
      lan: "http://192.168.10.10:3300",
      public: "https://new-slug.mediaryconnect.app",
    };
    state = reconcileEmbySelection(state, rotated);
    expect(
      resolveActiveEmbyMode(state, {
        endpoints: rotated,
        currentOrigin: "http://192.168.10.10:3300",
        isRemote: false,
      }),
    ).toBe("public");

    // Public URL disappears via props: falls back to available LAN endpoint
    const pureLan = {
      lan: "http://192.168.10.10:3300",
      public: null,
    };
    state = reconcileEmbySelection(state, pureLan);
    expect(
      resolveActiveEmbyMode(state, {
        endpoints: pureLan,
        currentOrigin: "http://192.168.10.10:3300",
        isRemote: false,
      }),
    ).toBe("lan");

    expect(describeEmbyDriveScope("lan").driveCount).toBe(6);
    expect(describeEmbyDriveScope("public").driveCount).toBe(4);
    const publicHint = describeEmbyDriveScope("public").addressHint;
    expect(publicHint).toContain("Tailscale 设备直连");
    expect(publicHint).toContain("私人中继");
    expect(publicHint).not.toContain("仅限局域网");
  });

  it("composes known trusted LAN and CF access origins without inventing container IPs", () => {
    expect(
      composeEmbyEndpoints({
        lan: "http://192.168.10.10:3300",
        public: null,
        requestOrigin: "https://home.example.com",
        isRemote: true,
      }),
    ).toEqual({
      lan: "http://192.168.10.10:3300",
      public: "https://home.example.com",
    });

    expect(
      composeEmbyEndpoints({
        lan: "http://host.docker.internal:3000",
        public: null,
        requestOrigin: "https://home.example.com",
        isRemote: true,
      }),
    ).toEqual({
      lan: null,
      public: "https://home.example.com",
    });
  });

  it("parses trusted tsnet IPv4 (HTTP:80) and MagicDNS (HTTPS:443), isolates isTailnet requests, and renders tailnetMedia drive scope", () => {
    expect(parseEmbyEndpoint("http://100.88.1.2", "tailscale")).toEqual({
      origin: "http://100.88.1.2",
      protocol: "HTTP",
      host: "100.88.1.2",
      port: "80",
    });
    expect(parseEmbyEndpoint("https://mediary.tail1234.ts.net", "tailscale")).toEqual({
      origin: "https://mediary.tail1234.ts.net",
      protocol: "HTTPS",
      host: "mediary.tail1234.ts.net",
      port: "443",
    });
    expect(parseEmbyEndpoint("http://100.88.1.2:3300", "tailscale")).toBeNull();
    expect(parseEmbyEndpoint("http://100.88.1.2:80", "tailscale")).toBeNull();
    expect(parseEmbyEndpoint("https://100.88.1.2", "tailscale")).toBeNull();
    expect(parseEmbyEndpoint("http://mediary.tail1234.ts.net", "tailscale")).toBeNull();
    expect(parseEmbyEndpoint("https://mediary.tail1234.ts.net:443", "tailscale")).toBeNull();

    // Confirmed isTailnet request never leaks requestOrigin into lan or public and never guesses tailscale
    expect(
      composeEmbyEndpoints({
        lan: null,
        tailscale: null,
        public: null,
        requestOrigin: "http://100.88.1.2",
        isRemote: false,
        isTailnet: true,
      }),
    ).toEqual({
      lan: null,
      tailscale: null,
      public: null,
    });

    expect(describeEmbyDriveScope("tailscale", true).driveCount).toBe(6);
    expect(describeEmbyDriveScope("tailscale", false).driveCount).toBe(4);
    const unknownTailnet = describeEmbyDriveScope("tailscale");
    expect(unknownTailnet.driveCount).toBe(4);
    expect(unknownTailnet.addressHint).not.toContain("全部 6 类网盘");
    expect(unknownTailnet.addressHint).toContain("设备直连");
  });
});
