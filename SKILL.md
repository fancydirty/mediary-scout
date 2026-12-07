---
name: clawd-media-track
description: "Use for standalone clawd-media-track Python tasks: initialize a 115 workspace, acquire a movie or completed series, set up tracking, or run a scheduled check. For the running Mediary app, use the mediary-scout HTTP API skill instead."
---

# clawd-media-track — standalone 115 workflow

Run `./.venv/bin/python` from the repo root. The helpers bind reviewed hits into a transfer plan; they do not provide a search client. Use only the user's configured source. For app-managed discovery, acquisition, library, or settings, use [`skills/mediary-scout/SKILL.md`](skills/mediary-scout/SKILL.md).

## Choose the checklist

1. Read `references/00-bootstrap-init.md`. Stay in init mode until both the environment and 115 workspace CIDs are ready. Never hardcode credentials, URLs, or CIDs.
2. After bootstrap, read `references/01-environment-contract.md`, `references/02-global-constraints.md`, then `references/03-methods-reference.md`. Use only documented methods.
3. Read the checklist for the requested task and emit its `[Type X - Step N]` checkpoints:
   - Type 1 — one-time movie / completed series acquisition: `references/05-type1-checklist.md`.
   - Type 2 — initialize ongoing / incomplete series tracking: `references/06-type2-checklist.md`.
   - Type 3 — scheduled monitoring: `references/07-type3-checklist.md`. Do not skip Step 3b (missing vs. existing coverage).

For retries, deduplication, and season splits see `references/04-error-and-dedup-rules.md`; for landing paths see `references/08-directory-and-mistakes.md`.

## Before changing a drive or tracking state

- Show **Evidence → Derived Facts → Decision**. Traverse every protected result with `.each()`; no sampling, regex, or glue scripts to decide coverage. Complete the query and required retries before reporting no resource.
- Bind the reviewed transfer URL(s) once. Wait for explicit user confirmation **before each side effect** (including create, transfer, delete, and mark); execute with the bound values and re-read the affected state to verify.
- Resolve target directories from configured CIDs. `list_files()` is shallow by default; do not scan protected directories recursively. Only flatten a movie leaf immediately below `MOVIES_CID` or a season leaf ending in `Season <number>`; never flatten a root or category.
- On `SAFETY_VIOLATION`, stop and report the exact target/path. Report any skipped hard rule as a failure rather than improvising or claiming success.
