import { z } from "zod";
import type { Access, Role } from "@media-track/workflow/sync";
import type { preview } from "./partition";

const mode = z.enum(["local_override", "synced"]);
const driveModes = z.record(z.string().min(1).max(256), mode);
const slot = z.string().regex(/^[\w-]{43}$/);
const code = z.string().regex(/^\d{6}$/);

export const managedAction = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("send"), email: z.email().max(254) }),
  z.strictObject({ op: z.literal("verify"), code }),
  z.strictObject({ op: z.literal("start"), driveModes }),
  z.strictObject({ op: z.literal("preview") }),
  z.strictObject({ op: z.literal("join"), choice: z.enum(["merge", "cloud-only"]), revision: z.string().length(64), driveModes }),
  z.strictObject({ op: z.literal("cancel") }),
  z.strictObject({ op: z.literal("sync") }),
  z.strictObject({ op: z.literal("check") }),
  z.strictObject({ op: z.literal("leave") }),
  z.strictObject({ op: z.literal("drive"), storageId: z.string().min(1).max(256), mode }),
  z.strictObject({ op: z.literal("quick") }),
  z.strictObject({ op: z.literal("revoke-quick") }),
  z.strictObject({ op: z.literal("redeem"), ticket: slot }),
  z.strictObject({ op: z.literal("remove"), slot }),
  z.strictObject({ op: z.literal("drain"), target: slot }),
  z.strictObject({ op: z.literal("resume") }),
  z.strictObject({ op: z.literal("challenge"), purpose: z.enum(["switch_host", "wipe_cinema", "delete_account"]) }),
  z.strictObject({ op: z.literal("switch"), code, mode: z.enum(["handoff", "takeover", "replace"]), confirm: z.literal(true) }),
  z.strictObject({ op: z.literal("wipe"), code, confirm: z.literal(true) }),
  z.strictObject({ op: z.literal("delete-account"), code, confirm: z.literal(true) }),
]);
export type ManagedAction = z.infer<typeof managedAction>;
export interface ManagedSummary {
  enabled: boolean; role: Role; access: Access; online: boolean; phase: string; passEnd: number | null;
  accountState?: string; mayBill: boolean; mayRequestOwnDeletion: boolean; mayDispatch: boolean; mayRunCinemaJobs: boolean;
  lastSuccessAt: number | null; epoch: number | null; remoteReleasePending?: boolean;
  devices?: { slot: string; role: Role; kind: string; self: boolean; lastSeenAt: number }[];
}
export interface ManagedReply extends ManagedSummary {
  preview?: ReturnType<typeof preview>;
  quick?: { ticket: string; expiresAt: number };
  receipt?: string;
  resendAt?: number;
}
