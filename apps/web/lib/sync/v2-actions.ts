import { z } from "zod";
import type { CinemaAccount, TvPairingPreview, VerifiedDeviceLease } from "@media-track/workflow/sync";
import { validTrialEnd, type DeviceSource } from "./device-summary";
import type { preview } from "./partition";
import type { SyncDriveCredentialMode, SyncOrderView, SyncPass } from "../sync-types";

const mode = z.enum(["local_override", "synced"]);
const id = z.string().trim().min(1).max(256);
const driveModes = z.record(id, mode);
const slot = z.string().regex(/^[\w-]{43}$/);
const code = z.string().regex(/^\d{6}$/);
const hostImport = z.strictObject({
  choice: z.enum(["merge", "cloud-only"]), revision: z.string().regex(/^[a-f0-9]{64}$/), driveModes,
});
const proof = z.string().regex(/^[a-f0-9]{32}$/);
const purpose = z.enum(["wipe_cinema", "delete_account"]);
export const managedAction = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("retain-local"), confirm: z.literal(true) }),
  z.strictObject({ op: z.literal("send"), email: z.email().max(254) }),
  z.strictObject({ op: z.literal("verify"), code }),
  z.strictObject({ op: z.literal("start"), driveModes }),
  z.strictObject({ op: z.literal("join-viewer") }),
  z.strictObject({ op: z.literal("preview"), driveModes: driveModes.optional(), replaceHost: z.boolean().optional() }),
  z.strictObject({ op: z.literal("join"), choice: z.enum(["merge", "cloud-only"]), revision: z.string().regex(/^[a-f0-9]{64}$/), driveModes }),
  z.strictObject({ op: z.literal("resolve-merge"), choice: z.enum(["merge", "cloud-only"]), revision: z.string().regex(/^[a-f0-9]{64}$/), driveModes }),
  z.strictObject({ op: z.literal("cancel") }),
  z.strictObject({ op: z.literal("sync") }),
  z.strictObject({ op: z.literal("check") }),
  z.strictObject({ op: z.literal("leave") }),
  z.strictObject({ op: z.literal("drive"), storageId: id, mode }),
  z.strictObject({ op: z.literal("cancel-order"), key: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ op: z.literal("tv-preview"), userCode: z.string().regex(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/) }),
  z.strictObject({ op: z.literal("tv-decide"), pairId: slot, reviewTag: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(["approve", "deny"]), replaceSlot: slot.nullable() })
    .refine(v => v.decision !== "deny" || v.replaceSlot === null, {
      message: "replaceSlot must be null when denying",
      path: ["replaceSlot"],
    }),
  z.strictObject({ op: z.literal("quick") }),
  z.strictObject({ op: z.literal("revoke-quick") }),
  z.strictObject({ op: z.literal("redeem"), ticket: slot }),
  z.strictObject({ op: z.literal("remove"), slot }),
  z.strictObject({ op: z.literal("drain"), target: slot }),
  z.strictObject({ op: z.literal("resume") }),
  z.strictObject({ op: z.literal("challenge"), purpose: z.enum(["switch_host", "wipe_cinema", "delete_account"]) }),
  z.strictObject({ op: z.literal("switch"), code, mode: z.enum(["handoff", "takeover", "replace"]), confirm: z.literal(true), hostImport: hostImport.optional() }),
  z.strictObject({ op: z.literal("verify-intent"), purpose, code }),
  z.strictObject({ op: z.literal("discard-intent"), proof }),
  z.strictObject({ op: z.literal("wipe"), proof, confirm: z.literal(true) }),
  z.strictObject({ op: z.literal("delete-account"), proof, confirm: z.literal(true) }),
  z.strictObject({ op: z.literal("deletion-status") }),
  z.strictObject({ op: z.literal("checkout"), plan: z.enum(["year", "month"]).optional() }),
  z.strictObject({ op: z.literal("roster") }),
]);
export type ManagedAction = z.infer<typeof managedAction>;

/** A checkout can observe an extension before the next device refresh.
 * A newer signed lease wins again, including after a refund. Never change
 * the lease, its cutoff or the device decision based on the control reply. */
export function passSnapshot(serverNow: number, account: CinemaAccount | undefined,
  lease: VerifiedDeviceLease | null, expiredAt?: number): SyncPass {
  const trialEndsAt = account?.trialEndsAt;
  const extension = account && lease && validTrialEnd(trialEndsAt) && lease.passEnd === trialEndsAt &&
    account.serverTime > lease.iat && Number.isSafeInteger(account.passEnd) && account.passEnd > trialEndsAt;
  const passEnd = expiredAt ?? (extension ? account.passEnd : lease?.passEnd ?? account?.passEnd ?? null);
  return { serverNow, passEnd, ...(validTrialEnd(trialEndsAt) && { trialEndsAt }) };
}

export interface ManagedSummary extends DeviceSource {
  mayDispatch: boolean; mayRunCinemaJobs: boolean;
  epoch: number | null; remoteReleasePending?: boolean;
  deletionPending?: boolean;
}
export type DriveChoice = { storageId: string; provider: string; label: string; mode: SyncDriveCredentialMode; sharePending?: boolean };
export interface ManagedReply extends ManagedSummary {
  preview?: ReturnType<typeof preview>;
  hostPreview?: { local: number; remote: number; drives: number; revision: string };
  quick?: { ticket: string; expiresAt: number };
  tvPreview?: Omit<TvPairingPreview, "devices"> & { devices: (TvPairingPreview["devices"][number] & { displayName?: string })[] };
  tvDecision?: "approved" | "denied";
  resendAt?: number;
  proof?: string;
  deletion?: "queued" | "sweeping" | "done";
  checkout?: string;
  checkoutPassEnd?: number;
}
export type AccountView = Omit<ManagedReply, "quick"> & {
  mergePending?: boolean;
  email?: string; drives: DriveChoice[]; orders?: SyncOrderView[]; qr?: { image: string; expiresAt: number };
};
