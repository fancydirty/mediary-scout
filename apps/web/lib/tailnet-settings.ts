import { headers } from "next/headers";
import { REMOTE_INGRESS_HEADER, TAILNET_INGRESS } from "./request-boundary";

/** An authenticated viewer can use the library and Cue without gaining
 * management of the host. A Server Action may arrive on any page URL. */
export async function assertHostSettingsAccess() {
  if (process.env.MEDIA_TRACK_TAILNET !== "1") return;
  if ((await headers()).get(REMOTE_INGRESS_HEADER) === TAILNET_INGRESS) {
    throw new Error("请在家里的局域网管理影院主机。");
  }
}
