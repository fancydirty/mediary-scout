import type { WorkflowRepository } from "@media-track/workflow";
import { createInstallationProof, MediarySyncV2Client, type LeasePublicKeys } from "@media-track/workflow/sync";
import { CinemaError } from "./v2-access";
import { newKeyId, seal, unseal, type ProtectedKeys } from "./v2-protection";

// The receipt authorizes one read-only operation. Keep it independent of the
// installation and partition keys that are destroyed immediately on acceptance.
const name = "sync:v2:deletion";
type Storage = { local: WorkflowRepository; profile: string; keys: ProtectedKeys };
interface Receipt { id: string; box: string }

function parseReceipt(raw: string): Receipt | null {
  try {
    const parsed = JSON.parse(raw) as Partial<Receipt>;
    return parsed && typeof parsed.id === "string" && typeof parsed.box === "string"
      ? { id: parsed.id, box: parsed.box } : null;
  } catch { return null; }
}

export async function keepReceipt({ local, profile, keys }: Storage, receipt: string, scope?: string) {
  const id = newKeyId();
  const key = await keys("create", id);
  let committed = false;
  try {
    const prior = await local.getAccountSetting(profile, name);
    const box = seal(key, name, { receipt, scope });
    if (!await local.compareAndSetAccountSetting(profile, name, prior, JSON.stringify({ id, box }))) {
      throw new CinemaError("local_changed");
    }
    committed = true;
    const old = prior ? parseReceipt(prior) : null;
    if (old) await keys("destroy", old.id);
  } catch (err) {
    if (!committed) await keys("destroy", id).catch(() => {});
    throw err;
  } finally { key.fill(0); }
}

export async function clearReceipt({ local, profile, keys }: Storage) {
  const raw = await local.getAccountSetting(profile, name);
  if (raw && await local.compareAndSetAccountSetting(profile, name, raw, "")) {
    const old = parseReceipt(raw);
    if (old) await keys("destroy", old.id);
  }
}

export async function receiptStatus(input: Storage & {
  publicKeys: LeasePublicKeys; audience: "sync" | "sync-test"; surface: "desktop" | "nas"; transport?: typeof fetch;
}, consume = true) {
  const { local, keys, profile, audience, publicKeys, surface, transport } = input;
  const raw = await local.getAccountSetting(profile, name);
  if (!raw) throw new CinemaError("receipt_unavailable");
  const parsed = parseReceipt(raw);
  if (!parsed) throw new CinemaError("receipt_unavailable");
  const { id, box } = parsed;
  const key = await keys("get", id);
  try {
    const { receipt, scope } = unseal<{ receipt: string; scope?: string }>(key, name, box);
    const client = new MediarySyncV2Client({ installation: await createInstallationProof(), audience, publicKeys, surface,
      ...(scope ? { scope } : {}), ...(transport ? { transport } : {}) });
    const { state } = await client.deletionStatus(receipt);
    if (consume && state === "done") await clearReceipt(input);
    return state;
  } finally { key.fill(0); }
}
