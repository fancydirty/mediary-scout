import type { Background } from "./account-deletion.js";
import type { BillingBindings, BillingConfig } from "./billing-env.js";
import { cinemaBlob } from "./cinema-blobs.js";
import {
  joinCinema, listDevices, readyCinema, refreshDevice, removeDevice, startCinema, switchHost, wipeCinema,
} from "./cinema-control.js";
import { cinemaConfig } from "./cinema-keys.js";
import { authenticateCinema } from "./cinema-proof.js";
import { readCinema, writeCinema } from "./cinema-records.js";
import { badRequest } from "./control.js";
import { quickLogin, redeemQuickLogin } from "./quick-login.js";
import { HttpError } from "./store.js";

export const cinemaPath = /^\/v2\/(?:cinema|devices|host|quick-logins|changes|records(?::batch)?|blobs|requests|status)(?:\/|$)/;

export async function handleCinema(request: Request, env: BillingBindings, base: BillingConfig, clock: () => number, ctx?: Background) {
  const url = new URL(request.url);
  if (url.hash || (url.search && url.pathname !== "/v2/changes")) throw badRequest();
  const config = await cinemaConfig(env, base);
  const c = await authenticateCinema(request, config, clock);
  if (c instanceof Response) return c;
  switch (request.method + " " + url.pathname) {
    case "GET /v2/status":
    case "GET /v2/changes": return readCinema(c, url);
    case "POST /v2/records:batch": return writeCinema(c, "batch");
    case "POST /v2/requests": return writeCinema(c, "requests");
    case "POST /v2/cinema/start": return startCinema(c);
    case "POST /v2/cinema/ready": return readyCinema(c);
    case "POST /v2/devices/join": return joinCinema(c);
    case "POST /v2/devices/refresh": return refreshDevice(c);
    case "GET /v2/devices": return listDevices(c);
    case "POST /v2/host/switch": return switchHost(c);
    case "DELETE /v2/cinema/data": return wipeCinema(c, ctx);
    case "POST /v2/quick-logins":
    case "DELETE /v2/quick-logins": return quickLogin(c);
    case "POST /v2/quick-logins/redeem": return redeemQuickLogin(c);
  }
  const slot = /^\/v2\/devices\/([\w-]{43})$/.exec(url.pathname);
  if (slot && request.method === "DELETE") return removeDevice(c, slot[1]!);
  const record = /^\/v2\/records\/([a-z_]+)\/([\w-]{43})$/.exec(url.pathname);
  if (record && ["PUT", "DELETE"].includes(request.method)) return writeCinema(c, "record", { coll: record[1]!, ek: record[2]! });
  const blob = /^\/v2\/blobs\/([\w-]{43})$/.exec(url.pathname);
  if (blob && ["GET", "HEAD", "PUT", "DELETE"].includes(request.method)) return cinemaBlob(c, blob[1]!);
  throw new HttpError(404, "not_found");
}
