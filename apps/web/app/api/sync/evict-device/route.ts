import { z } from "zod";
import { evictMediarySyncDevice } from "../../../../lib/sync";
import { syncMutation } from "../mutation";

export const POST = syncMutation(z.object({ deviceId: z.string().trim().min(1).max(128) }), evictMediarySyncDevice);
