import { connection } from "next/server";
import QRCode from "qrcode";
import { fetchClientDownloads } from "../../../lib/release-feed-server";

/** A public installer link is the only QR input. No pairing ticket or browser URL. */
export async function GET() {
  await connection();
  const links = await fetchClientDownloads();
  const androidQr = await QRCode.toDataURL(links.android, { width: 384, margin: 4 }).catch(() => null);
  return Response.json({ ...links, androidQr }, { headers: { "Cache-Control": "private, max-age=300" } });
}
