import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { normalizeEmbyOrigin } from "./emby-endpoints";
import type { TailnetPath } from "./tailnet-media";

const WINDOW = 30_000;
const LIMIT = 32 << 20;
const HEX = /^[0-9a-f]{64}$/;
const paths = new Set(["direct", "peer-relay", "private-derp", "derp", "unknown"]);

export interface TailnetBridge {
  secret: string;
  accepts: (origin: string) => boolean;
}

// One verifier per helper generation. Its key and replay window die with the listener.
export function bridgeVerifier({ secret, accepts }: TailnetBridge) {
  if (!/^[\w-]{43}$/.test(secret)) throw new RangeError("Invalid bridge configuration");
  const seen = new Map<string, number>();
  let cleanupAt = 0;
  return (req: IncomingMessage) => {
    const field = (name: string) => {
      const values = req.headersDistinct["x-mediary-" + name];
      return values?.length === 1 ? values[0] : undefined;
    };
    const origin = field("origin"), peer = field("peer"), path = field("path");
    const timestamp = field("timestamp"), nonce = field("nonce");
    const digest = field("body-sha256"), signature = field("signature");
    const read = ["GET", "HEAD", "OPTIONS"].includes(req.method!);
    if (!origin || normalizeEmbyOrigin(origin, "tailscale") !== origin || !accepts(origin) ||
        !peer || !isIP(peer) || !path || !paths.has(path) ||
        !timestamp || !/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > WINDOW ||
        !nonce || !/^[0-9a-f]{32}$/.test(nonce) || !digest || !(read ? digest === "-" : HEX.test(digest)) ||
        !signature || !HEX.test(signature)) return null;
    const mac = createHmac("sha256", secret).update(
      ["mediary-tailnet-v1", origin, req.method, req.url, peer, path, timestamp, nonce, digest].join("\n"),
    ).digest();
    if (!timingSafeEqual(mac, Buffer.from(signature, "hex"))) return null;
    return {
      origin, path: path as TailnetPath, digest,
      consume() {
        // No await between lookup and insert. A future-dated stamp lives through its entire window.
        const now = Date.now();
        if (now >= cleanupAt) {
          for (const [key, until] of seen) if (until < now) seen.delete(key);
          cleanupAt = now + 1000;
        }
        if (!accepts(origin) || Math.abs(now - Number(timestamp)) > WINDOW || seen.has(nonce)) return false;
        seen.set(nonce, Number(timestamp) + WINDOW);
        return true;
      },
    };
  };
}

// Never stream unverified bytes into Next, including chunked uploads. Avoid a
// second full-size copy when replaying the bounded chunks to the application.
export async function readBridgeBody(req: IncomingMessage, digest: string, onContinue: () => void) {
  if (Number(req.headers["content-length"]) > LIMIT) return 413;
  onContinue();
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > LIMIT) return 413;
    hash.update(chunk);
    chunks.push(chunk);
  }
  return timingSafeEqual(hash.digest(), Buffer.from(digest, "hex")) ? { chunks, length } : 403;
}
