import { z } from "zod";
import { cancelMediarySyncOrder } from "../../../../lib/sync";
import { syncMutation } from "../mutation";

export const POST = syncMutation(z.object({ key: z.string().trim().max(512).regex(/^acquire:.+:(?:movie|tv):[1-9]\d*$/) }), cancelMediarySyncOrder);
