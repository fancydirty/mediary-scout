import { z } from "zod";
import { changeMediaryCinema } from "../../../../lib/sync";
import { syncMutation } from "../mutation";

const revision = z.int().positive();
const deviceId = z.string().trim().min(1).max(128);
export const POST = syncMutation(z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("standby"), revision, deviceId, enabled: z.boolean() }),
  z.object({ operation: z.literal("transfer"), revision, deviceId }),
  z.object({ operation: z.literal("recover"), revision, keyOrUri: z.string().trim().min(1).max(2500) }),
]), changeMediaryCinema);
