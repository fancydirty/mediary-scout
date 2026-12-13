# Mediary Sync

Protocol v1 blind mailbox. Clients encrypt before sending. The Worker sees account
addresses, ciphertext, and sync metadata (including sizes and activity times),
but never receives a decryption key. D1 stores a SHA-256 verifier, not a bearer.
Provisioning is first-write-wins for the requested vault ID; status and changes
never claim a vault.

## Local verification

From the repository root, with the repository dependencies installed:

```sh
npx tsc -p workers/mediary-sync/tsconfig.json --noEmit
npx vitest run workers/mediary-sync
wrangler d1 migrations apply DB --local --config workers/mediary-sync/wrangler.jsonc
wrangler dev --local --config workers/mediary-sync/wrangler.jsonc
```

Tests use the exact production SQL through a transactional `better-sqlite3`
D1 adapter. The R2 adapter simulates binary data, prefix listing, and pagination.
Provision the named D1 database and R2 bucket, set `database_id` to the provisioned
D1 ID, and apply the remote migration before routing production clients here. No
resource IDs or production routes are assumed. Budget for Workers Paid and monitor
D1 storage separately: the aggregate D1 capacity is not the per-vault quota.

If the old `0001_init.sql` is already applied, Wrangler will not replay it.
Before deploying the updated Worker, pause traffic, check `PRAGMA table_info(vaults)`,
and add any missing columns. Backfill empty incarnations before resuming traffic:

```sql
ALTER TABLE vaults ADD COLUMN incarnation TEXT NOT NULL DEFAULT '';
ALTER TABLE vaults ADD COLUMN wiping INTEGER NOT NULL DEFAULT 0;
UPDATE vaults SET incarnation = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) ||
  '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) ||
  substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))
WHERE incarnation = '';
```

## Concurrency and maintenance

- Apply migrations `0004` and `0005` before upgrading the relay, then upgrade
  the host before inviting more devices. A cinema records its host, standby
  list, schedule and completed slots in the encrypted `cinema:v1` lease
  record. D1 keeps its opaque address alongside the existing owner slot.
  A handoff moves both in one transaction. Upgraded hosts flag batches that
  require the current owner, so a delayed upload cannot undo that handoff.
  Upgrade all previously active processors before using standby mode.
- A new computer shows a public challenge for two minutes. A paired phone
  requests confirmation from the host over sync. The relay holds at most
  one encrypted invitation per vault, consumed once or discarded on expiry.
- D1 assigns sequences inside the CAS statement's transaction. Rejected CAS
  attempts consume no sequence; conflict ciphertext and the verdict come from
  the same transaction. `changes` returns the latest row per key, not a history
  of every revision. Its page and high-water mark share a D1 snapshot. Status
  and changes identify the vault incarnation, which changes on recreation.
  Single lease writes can also guard CAS with `expectedIncarnation`.
- A D1 lock serializes blob mutations and wipes per vault across isolates. While
  a wipe holds it, record writes and reads are rejected too. Transient lock
  contention returns `503` with `Retry-After`. R2 and D1 are separate services:
  missing R2 bytes can be repaired by retrying the same upload, and a wipe lists
  the entire vault prefix, not just D1-indexed objects.
- A hard interruption (isolate eviction/crash) that strands a row in
  `vault_locks` self-heals forward after 15 minutes (`STALE_LOCK_MS`, well past
  Cloudflare's request isolate lifetime): a stranded `blob` lock can be
  reclaimed by subsequent `blob` or `wipe` operations (all blob mutations are
  idempotent), while a stranded `wipe` lock blocks normal reads/writes and can
  only be reclaimed forward into another `wipe` (retried `DELETE /v1/vaults/:id`
  or daily scheduled maintenance). Ordinary request failures release their lock
  immediately. Once a wipe starts, the vault stays unavailable until a retry or
  scheduled maintenance finishes it, even if that lock has already been released.
- Daily maintenance works in bounded batches. If a large backlog builds up,
  eligible data may take multiple runs to clear. A vault wipe removes live
  D1/R2 data; Cloudflare backup, rollback, and retention policies are separate.
