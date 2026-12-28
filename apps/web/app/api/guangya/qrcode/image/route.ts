import { type NextRequest } from "next/server";
import QRCode from "qrcode";

/** Byte cap for the content we encode. QR payload limits are BYTES, not
 *  characters — a char-count cap lets multi-byte input through only to throw
 *  inside the encoder (the 夸克/UC image route learned this the hard way).
 *  2048 bytes is far above the real 光鸭 verification_url (~130 chars). */
const MAX_URL_CONTENT_LENGTH_BYTES = 2048;

/** The 光鸭 verification_url lives on account.guangyapan.com or www.guangyapan.com
 *  (光鸭 migrated its device-code verification host to www.guangyapan.com in late 2026).
 *  Confining rendering to those exact HTTPS hosts prevents turning this route into an
 *  open QR renderer that could mint a convincing 「光鸭登录」 code for an attacker host. */
const ALLOWED_HOSTS = new Set(["account.guangyapan.com", "www.guangyapan.com"]);

function isAllowedGuangYaQrContent(content: string): boolean {
  if (!content || Buffer.byteLength(content, "utf8") > MAX_URL_CONTENT_LENGTH_BYTES) return false;
  if (/[\u0000-\u001f\u007f]/.test(content)) return false;
  let parsed: URL;
  try {
    parsed = new URL(content);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const expectedPrefix = `https://${host}/`;
  return (
    parsed.protocol === "https:" &&
    ALLOWED_HOSTS.has(host) &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    content.slice(0, expectedPrefix.length).toLowerCase() === expectedPrefix
  );
}

/** GET ?content= — render the verification_url as a PNG, server-side, so the
 *  login URL never passes through a third-party QR service. */
export async function GET(request: NextRequest): Promise<Response> {
  const content = request.nextUrl.searchParams.get("content") ?? "";
  if (!isAllowedGuangYaQrContent(content)) {
    return new Response("missing/invalid content", { status: 400 });
  }
  let png: Buffer;
  try {
    png = await QRCode.toBuffer(content, { width: 220, margin: 1 });
  } catch {
    // The caps above should make this unreachable; if the encoder still refuses
    // the input it is a bad request, not an infrastructure failure.
    return new Response("failed to render qr code", { status: 400 });
  }
  return new Response(new Uint8Array(png), {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
}
