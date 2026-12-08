import { Pan123Client as PortablePan123Client, type Pan123ClientOptions } from "./pan123-client.js";
import { guardedManualGet } from "./safe-external-url.js";
import { TianyiClient as PortableTianyiClient, type TianyiClientOptions } from "./tianyi-client.js";

// Preserve the public server barrel's default; the portable subpath never
// reaches this module, and its host must explicitly supply manual redirects.
export class Pan123Client extends PortablePan123Client {
  constructor(options: Pan123ClientOptions) {
    super({ ...options, manualGet: options.manualGet ?? guardedManualGet });
  }
}

export class TianyiClient extends PortableTianyiClient {
  constructor(options: TianyiClientOptions) {
    super({ ...options, manualGet: options.manualGet ?? guardedManualGet });
  }
}
