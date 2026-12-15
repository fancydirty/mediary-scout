import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";
import { isRemoteRequest } from "./workflow-runtime";
import { isVirtualEmbyPathname } from "./remote-ingress";

afterEach(() => vi.unstubAllEnvs());
describe("OpenTunnel must never inherit LAN trust", () => {
  it("the ingress header can only reduce access, including an empty value", () => {
    fc.assert(fc.property(fc.constantFrom("", "opentunnel", "other"), fc.constantFrom("/", "/settings", "/api/activity", "/cue"), (value, path) => {
      const req = new NextRequest("https://gate.example"+path, { headers: { "x-mediary-remote": value } });
      expect(isRemoteRequest(req.headers)).toBe(true);
      expect(new URL(proxy(req).headers.get("location")!).pathname).toBe("/login");
    }));
    expect(isRemoteRequest(new Headers())).toBe(false);
  });
  it("a local operator may retire the legacy web path without affecting anyone else's connector", () => {
    const req = (path: string, headers: Record<string,string>) => new NextRequest("https://gate.example"+path, {headers});
    const legacy = {"cf-ray":"1"};
    vi.stubEnv("MEDIA_TRACK_RETIRE_CF_WEB","0");
    expect(proxy(req("/",legacy)).status).toBe(307);
    vi.stubEnv("MEDIA_TRACK_RETIRE_CF_WEB","1");
    for (const path of ["/", "/login", "/api/auth/password", "/api/health", "/emby/System/Info/Public","/Users/AuthenticateByName","/Videos/item/stream"]) {
      expect(proxy(req(path, legacy)).status).toBe(404);
    }
    expect(proxy(req("/",{})).status).toBe(200);
    expect(proxy(req("/",{"x-mediary-remote":"opentunnel"})).status).toBe(307);
  });
  it("keeps native player aliases separate from protected web routes", () => {
    for (const p of ["/emby", "/Emby/Users","/Items","/System/Info/Public","/Videos/id/stream","/Users/AuthenticateByName"]) expect(isVirtualEmbyPathname(p)).toBe(true);
    for (const p of ["/","/api","/settings","/login","/search","/System"]) expect(isVirtualEmbyPathname(p)).toBe(false);
  });
});
