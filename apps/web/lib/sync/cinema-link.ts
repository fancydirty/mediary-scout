import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { base64UrlToBytes, bytesToBase64Url, cinemaServiceId, LINK_WINDOW_MS, parseCinemaLink } from "@media-track/workflow/sync";

// This keypair lives only in the requesting process. A screenshot of the QR
// or a copy of the relay response cannot decrypt the invitation.
const ephemeral = () => createECDH("prime256v1");
type Link = NonNullable<Awaited<ReturnType<typeof parseCinemaLink>>>;
function sharedKey(ecdh: ReturnType<typeof ephemeral>, publicKey: Uint8Array, id: string) {
  const shared = ecdh.computeSecret(publicKey);
  try { return new Uint8Array(hkdfSync("sha256", shared, id, "mediary-sync/v1/link", 32)); }
  finally { shared.fill(0); }
}

export async function createCinemaLink(serverUrl: string, now = Date.now()) {
  const ephemeralKey = ephemeral();
  const publicKey = ephemeralKey.generateKeys("base64url", "compressed");
  const qr = `mediary-sync://link?v=1&p=${publicKey}&t=${now + LINK_WINDOW_MS}&s=${await cinemaServiceId(serverUrl)}`;
  const link = await parseCinemaLink(qr, serverUrl, now);
  if (!link) throw new Error("Invalid link request");
  return {
    qr, id: link.id, code: link.code, expiresAt: link.expiresAt,
    open(sealed: string, at = Date.now()) {
      if (at >= link.expiresAt || sealed.length > 200) throw new Error("Expired link");
      const data = base64UrlToBytes(sealed);
      if (data.length !== 33 + 12 + 32 + 16) throw new Error("Invalid link");
      const key = sharedKey(ephemeralKey, data.slice(0, 33), link.id);
      const decipher = createDecipheriv("aes-256-gcm", key, data.slice(33, 45));
      decipher.setAAD(data.slice(0, 33));
      decipher.setAuthTag(data.slice(-16));
      const master = decipher.update(data.slice(45, -16));
      try { decipher.final(); return master; }
      catch (error) { master.fill(0); throw error; }
    },
  };
}

export function sealCinemaLink(link: Link, master: Uint8Array) {
  const sender = ephemeral();
  const pub = base64UrlToBytes(sender.generateKeys("base64url", "compressed"));
  const key = sharedKey(sender, base64UrlToBytes(link.publicKey), link.id);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(pub);
  return bytesToBase64Url(Buffer.concat([pub, iv, cipher.update(master), cipher.final(), cipher.getAuthTag()]));
}
