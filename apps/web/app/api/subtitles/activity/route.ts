import { connection, type NextRequest } from "next/server";
import { validSubtitleTarget } from "@media-track/workflow/sync";
import { readBoundedBodyBytes, requireSubtitleApiAuth, subtitleDenial, SUBTITLE_NO_STORE } from "../../../../lib/subtitle-api-auth";
import { subtitleError } from "../../../../lib/subtitle-service";
import { managedFor } from "../../../../lib/sync/v2-access";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const repo = getWorkflowRepository();
  const denied = await subtitleDenial(repo, request);
  if (denied) return denied;
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await readBoundedBodyBytes(request, 512))); }
  catch { return subtitleError("invalid_target"); }
  if (!validSubtitleTarget(body)) return subtitleError("invalid_target");
  const { tmdbId, mediaType, seasonNumber, episodeCode } = body;
  const service = managedFor(repo);
  if (service?.attached) await service.openSubtitlePanel(auth.accountId, { tmdbId, mediaType, seasonNumber, episodeCode })
    .catch(() => undefined);
  return new Response(null, { status: 204, headers: SUBTITLE_NO_STORE });
}
