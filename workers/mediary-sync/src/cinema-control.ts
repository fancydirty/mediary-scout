import type { Background } from "./account-deletion.js";
import { OPAQUE_ID, randomToken } from "./auth.js";
import { consumeCinemaIntent } from "./cinema-intent.js";
import { newMaster, openMaster } from "./cinema-keys.js";
import { cinemaJson, consumeProof, type CinemaRequest } from "./cinema-proof.js";
import {
  assertActive, changed, cinemaOf, claim, controlGuard, dataBatch, dataSession, existingSeat,
  installationMember, issueDevice, wiping, type Cinema, type Member,
} from "./cinema-session.js";
import { badRequest, conflict, forbidden, requireControl, sessionQuery, type Control } from "./control.js";
import { batch, conditionalBatch, guard, guardMiss } from "./d1-batch.js";
import { runErase } from "./erase.js";
import { HttpError, MAX_DEVICES, MAX_VAULTS, paymentRequired, unauthorized } from "./store.js";

async function owner(c: CinemaRequest) {
  const s = await requireControl(c.request, c.config, c.client, c.clock());
  if (s.surface !== "desktop" && s.surface !== "nas") throw forbidden();
  if (s.wiping) throw wiping();
  return { ...s, surface: s.surface };
}
function only(body: Record<string, unknown>, fields: string[]) {
  if (Object.keys(body).some(key => !fields.includes(key))) throw badRequest();
}

async function existingCinema(c: CinemaRequest, s: Control) {
  const state = cinemaOf(s);
  const seat = await existingSeat(c, state.vault_id);
  if (seat && seat.kind !== s.surface) throw forbidden();
  if (s.expires_at <= c.clock()) throw paymentRequired();
  if (!seat || seat.slot !== state.owner_slot) {
    return Response.json({ existing: true, accountId: s.id, incarnation: state.incarnation,
      hostEpoch: state.host_epoch, ownerSlot: state.owner_slot, ready: state.ready_at !== null });
  }
  const { master, rewrap } = await openMaster(c.config, state);
  return issueDevice(c, state, seat.slot, "host", master, [controlGuard(c.config, s, c.clock()), ...rewrap]);
}

export async function startCinema(c: CinemaRequest) {
  const s = await owner(c);
  if (s.expires_at <= c.clock()) throw paymentRequired();
  const body = await cinemaJson(c);
  only(body, ["sharingVersion", "library"]);
  if (body.sharingVersion !== 1 || body.library !== "local") throw badRequest();
  await consumeProof(c);
  if (s.vault_id) return existingCinema(c, s);
  const { config } = c;
  const { db } = config;
  const fresh = await newMaster(config, s.id);
  const slot = randomToken(), at = c.clock();
  const state: Cinema = { account_id: s.id, vault_id: fresh.vault_id, incarnation: fresh.incarnation,
    host_epoch: 1, owner_slot: slot, ready_at: null, expires_at: s.expires_at };
  try {
    return await issueDevice(c, state, slot, "host", fresh.master, [
      controlGuard(config, s, at),
      db.prepare(`INSERT INTO vaults(id,auth_hash,incarnation,created_at,last_seen_at)
        SELECT ?,'!managed',?,?,? WHERE (SELECT count(*) FROM vaults)<?`)
        .bind(state.vault_id, state.incarnation, at, at, MAX_VAULTS), guard(db),
      db.prepare(`UPDATE sync_accounts SET vault_id=?,master_box=?,kek_version=?,revision=revision+1
        WHERE id=? AND vault_id IS NULL AND deleted_at IS NULL AND expires_at>?`)
        .bind(state.vault_id, fresh.box, config.version, s.id, at), guard(db),
      ...claim(c, state.vault_id, slot, s.surface, true, at, s.surface === "desktop"),
      db.prepare("UPDATE vaults SET owner_slot=?,host_epoch=1 WHERE id=? AND host_epoch=0 AND owner_slot IS NULL")
        .bind(slot, state.vault_id), guard(db),
    ]);
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== "assignment_changed") throw error;
    const winner = await sessionQuery(config, s.digest, s.client_tag, c.clock()).first<Control>();
    if (!winner) throw unauthorized();
    if (winner.vault_id) return existingCinema(c, winner);
    if (winner.expires_at <= c.clock()) throw paymentRequired();
    if (await db.prepare("SELECT count(*) FROM vaults HAVING count(*)>=?").bind(MAX_VAULTS).first()) {
      throw new HttpError(503, "at_capacity");
    }
    throw error;
  }
}

export async function readyCinema(c: CinemaRequest) {
  const host = await dataSession(c, true);
  const body = await cinemaJson(c);
  only(body, ["expectedIncarnation", "expectedHostEpoch"]);
  if (body.expectedIncarnation !== host.incarnation || body.expectedHostEpoch !== host.host_epoch) throw changed();
  await consumeProof(c);
  const { db } = c.config;
  const [result] = await dataBatch(c, host, [
    db.prepare(`UPDATE vaults SET ready_at=coalesce(ready_at,?) WHERE id=? AND owner_slot=?
      AND incarnation=? AND host_epoch=? AND wiping=0 RETURNING ready_at`)
      .bind(c.clock(), host.vault_id, host.slot, host.incarnation, host.host_epoch), guard(db),
  ]);
  return Response.json({ readyAt: (result!.results[0] as { ready_at: number }).ready_at });
}

export async function joinCinema(c: CinemaRequest) {
  const { config } = c;
  const s = await requireControl(c.request, config, c.client, c.clock());
  if (s.surface !== "mobile" && s.surface !== "desktop") throw forbidden();
  const state = cinemaOf(s);
  assertActive(state, c.clock());
  const body = await cinemaJson(c);
  only(body, ["sharingVersion", "library", "expectedIncarnation"]);
  if (body.sharingVersion !== 1 || (body.library !== "cloud-only" && body.library !== "merge") ||
      (s.surface === "mobile" && body.library !== "cloud-only")) throw badRequest();
  if (body.expectedIncarnation !== undefined && body.expectedIncarnation !== state.incarnation) throw changed();
  await consumeProof(c);
  const seat = await existingSeat(c, state.vault_id);
  if (seat && seat.kind !== s.surface) throw forbidden();
  const { master, rewrap } = await openMaster(config, state);
  const kind = s.surface;
  const mergeAllowed = body.library === "merge";
  const join = (current: typeof seat) => {
    const at = c.clock(), slot = current?.slot ?? randomToken();
    const writes = current ? [config.db.prepare(`UPDATE device_slots SET owner_verified=1,
        merge_allowed=CASE WHEN ?=1 THEN 1 ELSE merge_allowed END WHERE vault_id=? AND slot=?
      AND evicted_at IS NULL AND proof_tag=? AND kind=?`).bind(Number(mergeAllowed), state.vault_id, slot, c.client.tag, kind), guard(config.db)]
      : claim(c, state.vault_id, slot, kind, true, at, mergeAllowed);
    return issueDevice(c, state, slot, current?.actual_role ?? "viewer", master, [
      controlGuard(config, s, at), ...rewrap, ...writes,
    ]);
  };
  try { return await join(seat); }
  catch (error) {
    if (seat || !(error instanceof HttpError) || error.code !== "assignment_changed") throw error;
    // Another request with this very installation won the unique slot race.
    const winner = await existingSeat(c, state.vault_id);
    if (!winner || winner.kind !== kind) throw error;
    return join(winner);
  }
}

export async function switchHost(c: CinemaRequest) {
  const s = await owner(c);
  const state = cinemaOf(s);
  const body = await cinemaJson(c);
  only(body, ["expectedIncarnation", "expectedHostEpoch", "expectedOwnerSlot", "prepared", "replaceHost", "cinemaIntent"]);
  if (body.expectedIncarnation !== state.incarnation || body.expectedHostEpoch !== state.host_epoch ||
      body.expectedOwnerSlot !== state.owner_slot) throw changed();
  if (body.prepared !== true || ("replaceHost" in body && typeof body.replaceHost !== "boolean")) throw badRequest();
  if (state.expires_at <= c.clock()) throw paymentRequired();
  await consumeProof(c);
  const { config } = c;
  const { db } = config;
  const seat = await existingSeat(c, state.vault_id);
  if (seat && (seat.kind !== s.surface || seat.slot === state.owner_slot)) throw forbidden();
  const retiring = body.replaceHost === true;
  if (retiring && !state.owner_slot) throw badRequest();
  const proof = await consumeCinemaIntent(config, s, "switch_host", body.cinemaIntent, c.clock());
  const { master, rewrap } = await openMaster(config, state);
  const next = seat?.slot ?? randomToken(), at = c.clock();
  const nasGuard = " AND EXISTS(SELECT 1 FROM device_slots WHERE vault_id=vaults.id AND slot=? AND kind='nas' AND evicted_at IS NULL)";
  const notNasGuard = " AND NOT EXISTS(SELECT 1 FROM device_slots WHERE vault_id=vaults.id AND slot=? AND kind='nas' AND evicted_at IS NULL)";
  const runSwitch = (releaseMode: "retire" | "nas" | "none", forbidNas: boolean) => {
    const releaseFirst = releaseMode !== "none";
    const writes = [controlGuard(config, s, at), ...proof, ...rewrap];
    const move = (from: string | null, epoch: number, to: string | null, extraGuard = "", extraParams: (string | number | null)[] = []) => {
      writes.push(db.prepare(`UPDATE vaults SET owner_slot=?,host_epoch=host_epoch+1
        WHERE id=? AND incarnation=? AND host_epoch=? AND owner_slot IS ? AND wiping=0 AND EXISTS (
          SELECT 1 FROM sync_accounts WHERE id=? AND vault_id=vaults.id AND expires_at>? AND deleted_at IS NULL)${extraGuard}`)
        .bind(to, state.vault_id, state.incarnation, epoch, from, s.id, at, ...extraParams), guard(db));
    };
    // A full roster cannot admit a sixth slot. Release -> evict -> claim ->
    // assign in one batch. v2_host_guard increments on both pointer changes.
    if (releaseMode === "retire") {
      move(state.owner_slot, state.host_epoch, null);
      writes.push(db.prepare("UPDATE device_slots SET evicted_at=? WHERE vault_id=? AND slot=? AND evicted_at IS NULL")
        .bind(at, state.vault_id, state.owner_slot), guard(db));
    } else if (releaseMode === "nas") {
      move(state.owner_slot, state.host_epoch, null, nasGuard, [state.owner_slot]);
      writes.push(db.prepare("UPDATE device_slots SET evicted_at=? WHERE vault_id=? AND slot=? AND kind='nas' AND evicted_at IS NULL")
        .bind(at, state.vault_id, state.owner_slot), guard(db));
    } else if (forbidNas) {
      writes.push(db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM vaults
        WHERE id=? AND incarnation=? AND host_epoch=? AND owner_slot IS ? AND wiping=0
          AND NOT EXISTS(SELECT 1 FROM device_slots WHERE vault_id=vaults.id AND slot=? AND kind='nas' AND evicted_at IS NULL)`)
        .bind(state.vault_id, state.incarnation, state.host_epoch, state.owner_slot, state.owner_slot));
    }
    if (!seat) writes.push(...claim(c, state.vault_id, next, s.surface, true, at));
    else writes.push(db.prepare(`UPDATE device_slots SET owner_verified=1 WHERE vault_id=? AND slot=? AND proof_tag=?
      AND evicted_at IS NULL`).bind(state.vault_id, next, c.client.tag), guard(db));
    move(releaseFirst ? null : state.owner_slot, state.host_epoch + Number(releaseFirst), next,
      forbidNas ? notNasGuard : "", forbidNas ? [state.owner_slot] : []);
    if (releaseMode === "none" && !forbidNas && state.owner_slot) {
      writes.push(db.prepare(`UPDATE device_slots SET evicted_at=? WHERE vault_id=? AND slot=? AND kind='nas' AND evicted_at IS NULL`)
        .bind(at, state.vault_id, state.owner_slot));
    }
    writes.push(db.prepare(`UPDATE login_sessions SET revoked_at=? WHERE account_id=? AND revoked_at IS NULL
      AND client_tag IN (SELECT proof_tag FROM device_slots WHERE vault_id=? AND slot IN (?,?))`)
      .bind(at, s.id, state.vault_id, state.owner_slot, next));
    return issueDevice(c, { ...state, owner_slot: next, host_epoch: state.host_epoch + (releaseFirst ? 2 : 1) },
      next, "host", master, writes);
  };
  if (retiring) return runSwitch("retire", false);
  if (!seat && state.owner_slot) {
    try {
      return await runSwitch("nas", false);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "assignment_changed") throw error;
      return runSwitch("none", true);
    }
  }
  return runSwitch("none", false);
}

export async function wipeCinema(c: CinemaRequest, ctx?: Background) {
  const s = await owner(c);
  const state = cinemaOf(s);
  const { config } = c;
  const seat = await existingSeat(c, state.vault_id);
  if (!seat?.owner_verified || seat.slot !== state.owner_slot || seat.kind !== s.surface) throw forbidden();
  const body = await cinemaJson(c);
  only(body, ["confirm", "expectedIncarnation", "cinemaIntent"]);
  if (body.confirm !== true) throw badRequest();
  if (body.expectedIncarnation !== state.incarnation) throw changed();
  await consumeProof(c);
  const now = c.clock(), id = crypto.randomUUID();
  const { db } = config;
  const ok = await conditionalBatch(db, [controlGuard(config, s, now),
    ...await consumeCinemaIntent(config, s, "wipe_cinema", body.cinemaIntent, now),
    db.prepare(`INSERT INTO erase_jobs(id,vault_id,incarnation,revision,reason,state,requested_at)
      SELECT ?,vault_id,incarnation,?,'wipe','queued',? FROM v2_members WHERE account_id=? AND slot=? AND proof_tag=?
        AND actual_role='host' AND owner_verified=1 AND incarnation=? AND host_epoch=?`)
      .bind(id, s.revision, now, s.id, seat.slot, c.client.tag, state.incarnation, state.host_epoch), guard(db)]);
  if (!ok) throw changed();
  const work = runErase(db, config.bucket, { id, vault_id: state.vault_id, incarnation: state.incarnation }, c.clock)
    .catch(() => false);
  if (ctx) ctx.waitUntil(work);
  else await work;
  return Response.json({ acceptedAt: now, state: "wiping" }, { status: 202 });
}

function deviceStatus(m: Member, now: number) {
  return { accountState: !m.owner_slot ? "needs_host" : m.expires_at <= now ? "expired"
    : m.ready_at === null && m.actual_role !== "host" ? "preparing" : "active",
    role: m.actual_role, hostEpoch: m.host_epoch, ownerSlot: m.owner_slot,
    ready: m.ready_at !== null, incarnation: m.incarnation, serverTime: now };
}

async function recoverHost(c: CinemaRequest, body: Record<string, unknown>) {
  only(body, ["accountId", "expectedIncarnation", "expectedHostEpoch", "expectedOwnerSlot"]);
  const { accountId, expectedIncarnation, expectedHostEpoch, expectedOwnerSlot } = body;
  if (typeof accountId !== "string" || typeof expectedIncarnation !== "string" ||
      typeof expectedHostEpoch !== "number" || !Number.isSafeInteger(expectedHostEpoch) || expectedHostEpoch < 1 ||
      (expectedOwnerSlot !== null && (typeof expectedOwnerSlot !== "string" || !OPAQUE_ID.test(expectedOwnerSlot)))) throw badRequest();
  // A new, previously unseated host may lose its switch response. Only its
  // registered key and the committed pointer authorize a read-back. Never
  // take another seat, replay the OTP or move the pointer on this path.
  const tag = c.config.review?.tag ?? null;
  const current = await c.config.db.prepare(`SELECT m.* FROM v2_members m JOIN vaults v ON v.id=m.vault_id
    JOIN sync_accounts a ON a.id=m.account_id WHERE m.account_id=? AND m.incarnation=? AND m.proof_tag=?
    AND m.actual_role='host' AND m.owner_verified=1 AND m.kind IN ('nas','desktop') AND m.host_epoch IN (?,?)
    AND (? IS NULL OR v.last_host_slot=?) AND (? IS NULL OR a.email_tag=?)`)
    .bind(accountId, expectedIncarnation, c.client.tag, expectedHostEpoch + 1, expectedHostEpoch + 2,
      expectedOwnerSlot, expectedOwnerSlot, tag, tag).first<Member>();
  if (!current) throw unauthorized();
  return current;
}

export async function refreshDevice(c: CinemaRequest) {
  if (c.request.headers.has("Authorization")) throw unauthorized();
  const body = await cinemaJson(c);
  const m = Object.keys(body).length ? await recoverHost(c, body) : await installationMember(c);
  await consumeProof(c);
  const status = deviceStatus(m, c.clock());
  if (status.accountState !== "active") return Response.json(status.accountState === "expired"
    ? { ...status, passEnd: m.expires_at } : status);
  const { master, rewrap } = await openMaster(c.config, m);
  return issueDevice(c, m, m.slot, m.actual_role, master, rewrap, undefined, m.session_hash);
}

export async function listDevices(c: CinemaRequest) {
  const { config } = c, { db } = config;
  const holder = c.request.headers.has("Authorization") ? await owner(c) : null;
  const m = holder ? null : await installationMember(c);
  const state = holder ? cinemaOf(holder) : m!;
  await consumeProof(c);
  const now = c.clock();
  try {
    const [, roster] = await batch(db, [
      holder ? db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM login_sessions s JOIN sync_accounts a ON a.id=s.account_id
          JOIN vaults v ON v.id=a.vault_id
        WHERE s.digest=? AND s.account_id=? AND s.client_tag=? AND s.surface=? AND s.revoked_at IS NULL AND s.expires_at>?
          AND a.deleted_at IS NULL AND a.revision=? AND a.vault_id IS ? AND a.expires_at=?
          AND v.incarnation=? AND v.host_epoch=?`)
        .bind(holder.digest, holder.id, holder.client_tag, holder.surface, now, holder.revision,
          holder.vault_id, holder.expires_at, state.incarnation, state.host_epoch)
        : db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM v2_members
          WHERE account_id=? AND slot=? AND proof_tag=? AND incarnation=? AND host_epoch=?`)
          .bind(state.account_id, m!.slot, c.client.tag, state.incarnation, state.host_epoch),
      db.prepare(`SELECT m.slot,m.kind,m.actual_role AS role,d.created_at AS createdAt,d.last_seen_at AS lastSeenAt,
          m.owner_verified AS verified
        FROM v2_members m JOIN device_slots d ON d.vault_id=m.vault_id AND d.slot=m.slot
        WHERE m.account_id=? AND m.incarnation=? AND m.host_epoch=? ORDER BY d.created_at,d.slot`)
        .bind(state.account_id, state.incarnation, state.host_epoch),
    ]);
    const devices = roster!.results.map(r => {
      const { verified, ...device } = r as { verified: number; slot: string };
      return holder ? { ...device, ownerVerified: !!verified } : device;
    });
    return Response.json({ ...(m ? deviceStatus(m, now) : { serverTime: now, hostEpoch: state.host_epoch, ownerSlot: state.owner_slot }),
      devices, maxDevices: MAX_DEVICES });
  } catch (error) {
    if (guardMiss(error)) throw changed();
    throw error;
  }
}

export async function removeDevice(c: CinemaRequest, target: string) {
  const { config } = c, { db } = config;
  const holder = c.request.headers.has("Authorization") ? await owner(c) : null;
  const self = holder ? null : await installationMember(c);
  if (!OPAQUE_ID.test(target)) throw badRequest();
  if (self && self.slot !== target) throw forbidden();
  const state = holder ? cinemaOf(holder) : self!;
  if (state.owner_slot === target) throw new HttpError(409, "release_host_first");
  only(await cinemaJson(c), []);
  await consumeProof(c);
  const now = c.clock();
  if (!await conditionalBatch(db, [
    ...(holder ? [controlGuard(config, holder, now)] : []),
    db.prepare(`UPDATE device_slots SET evicted_at=? WHERE vault_id=? AND slot=? AND evicted_at IS NULL
      AND (? IS NULL OR proof_tag=?) AND EXISTS (SELECT 1 FROM v2_members m WHERE m.vault_id=device_slots.vault_id
      AND m.slot=device_slots.slot AND m.account_id=? AND m.incarnation=? AND m.host_epoch=? AND m.actual_role<>'host')`)
      .bind(now, state.vault_id, target, self ? c.client.tag : null, c.client.tag, state.account_id, state.incarnation,
        state.host_epoch), guard(db),
  ])) throw conflict();
  return Response.json({ evicted: true, serverTime: now });
}
