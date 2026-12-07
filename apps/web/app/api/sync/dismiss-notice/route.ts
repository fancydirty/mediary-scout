import { z } from "zod";
import { dismissMediarySyncNotice } from "../../../../lib/sync";
import { syncMutation } from "../mutation";

export const POST = syncMutation(z.object({}), () => dismissMediarySyncNotice());
