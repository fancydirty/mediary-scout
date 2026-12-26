import { connection } from "next/server";
import { canManageNasUpdates } from "../../../../lib/update-permissions";
import { getUpdaterStatus } from "../../../../lib/updater-client";

/** Polled by the settings tab while an update is in progress. Owner only; hidden on the demo. */
export async function GET() {
  await connection();
  if (!await canManageNasUpdates()) return new Response(null, { status: 404 });
  return Response.json({ updater: await getUpdaterStatus() });
}
