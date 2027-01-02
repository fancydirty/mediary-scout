import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";
import { isRemoteRequest } from "./workflow-runtime";
import { isPublicRequest, publicScope } from "./request-boundary";
import { isVirtualEmbyPathname } from "./remote-ingress";

afterEach(() => vi.unstubAllEnvs());
describe("OpenTunnel must never inherit LAN trust", () => {
  it("the ingress header can only reduce access, including an empty value", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("", "opentunnel", "other"), fc.constantFrom("/", "/settings", "/api/activity", "/cue"), async (value, path) => {
      const req = new NextRequest("https://gate.example"+path, { headers: { "x-mediary-remote": value } });
      expect(isRemoteRequest(req.headers)).toBe(true);
      expect(new URL((await proxy(req)).headers.get("location")!).pathname).toBe("/login");
    }));
    for (const h of [{}, { host: "public.example.org" }, { host: "100.74.80.8" }, { host: "mediary.family.ts.net" },
      { host: "localhost", "x-forwarded-host": "public.example.org" }, { host:"localhost", "x-forwarded-for":"198.51.100.9" }]) {
      expect(isRemoteRequest(new Headers(h as Record<string,string>))).toBe(true);
    }
  });
  it("a local operator may retire the legacy web path without affecting anyone else's connector", async () => {
    vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
    vi.stubEnv("MEDIA_TRACK_DATA_DIR", "");
    const req = (path: string, headers: Record<string,string>) => new NextRequest("https://gate.example"+path, {headers});
    const legacy = {"cf-ray":"1"};
    vi.stubEnv("MEDIA_TRACK_RETIRE_CF_WEB","0");
    expect((await proxy(req("/",legacy))).status).toBe(307);
    vi.stubEnv("MEDIA_TRACK_RETIRE_CF_WEB","1");
    for (const path of ["/", "/login", "/api/auth/password", "/api/health", "/emby/System/Info/Public","/Users/AuthenticateByName","/Videos/item/stream"]) {
      expect((await proxy(req(path, legacy))).status).toBe(404);
    }
    expect((await proxy(req("/",{host:"192.168.1.25"}))).status).toBe(200);
    expect((await proxy(req("/",{"x-mediary-remote":"opentunnel"}))).status).toBe(307);
  });
  it("keeps native player aliases separate from protected web routes", () => {
    for (const p of ["/emby", "/Emby/Users","/Items","/System/Info/Public","/Videos/id/stream","/Users/AuthenticateByName"]) expect(isVirtualEmbyPathname(p)).toBe(true);
    for (const p of ["/","/api","/settings","/login","/search","/System"]) expect(isVirtualEmbyPathname(p)).toBe(false);
  });
  it("normalizes default HTTPS port 443 when resolving publicScope", () => {
    expect(publicScope(new Headers({
      host: "cinema.example:443",
      "x-forwarded-host": "cinema.example",
      "x-forwarded-proto": "https",
      "x-mediary-remote": "opentunnel",
    }))).toEqual({ remoteEntry: "opentunnel", remoteOrigin: "https://cinema.example" });
    expect(publicScope(new Headers({
      host: "CINEMA.EXAMPLE:443",
      "x-forwarded-proto": "https",
      "cf-ray": "ray-1",
    }))).toEqual({ remoteEntry: "proxy", remoteOrigin: "https://cinema.example" });
    expect(publicScope(new Headers({
      host: "cinema.example:8443",
      "x-forwarded-host": "cinema.example",
      "x-forwarded-proto": "https",
      "x-mediary-remote": "opentunnel",
    }))).toBeNull();
    expect(publicScope(new Headers({
      host: "cinema.example/evil",
      "x-forwarded-proto": "https",
      "x-mediary-remote": "opentunnel",
    }))).toBeNull();
    expect(isPublicRequest("GET", "/login", false)).toBe(true);
    expect(isPublicRequest("GET", "/login", true)).toBe(false);
    expect(isPublicRequest("POST", "/api/auth/logout", false)).toBe(true);
    expect(isPublicRequest("POST", "/api/auth/password", false)).toBe(false);
  });
});
