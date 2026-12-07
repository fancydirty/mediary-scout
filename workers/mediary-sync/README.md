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

## Concurrency and maintenance

- D1 assigns sequences inside the CAS statement's transaction. Rejected CAS
  attempts consume no sequence; conflict ciphertext and the verdict come from
  the same transaction. `changes` returns the latest row per key, not a history
  of every revision. Its page and high-water mark share a D1 snapshot.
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
  immediately.
- Daily maintenance works in bounded batches. If a large backlog builds up,
  eligible data may take multiple runs to clear. A vault wipe removes live
  D1/R2 data; Cloudflare backup, rollback, and retention policies are separate.
