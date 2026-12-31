import {
  MAX_DEVICE_LEASE_MS, MAX_GROUP_DEVICES, NATIVE_CONTROL_SESSION_MS, base64UrlToBytes, bytesToBase64Url, cinemaProofFields,
  parseSubtitleQuery, readSubtitleUploadFrame, subtitleActivityKey, subtitleQueryKey, SYNC_ENVELOPE_OVERHEAD, type SubtitleUpload,
  COPY_CHECK_PREFIX, readCopyCheck, cinemaRequestKey, cueQueryKey, deriveCinemaKeys, installationNonce as nonce, openSyncRecord, parseCueQuery,
  resolveSyncOrigin, sha256Hex, type CinemaAccount, type CinemaKeys, type CinemaRoster, type CinemaSnapshot,
  type DeviceLeaseClaims, type SyncBatchWrite, type SyncCollection,
} from "../sync/index.js";
import { MemoryMailbox, reject, reply } from "./mailbox.js";

const minute = 60_000;
const controlTtl = NATIVE_CONTROL_SESSION_MS;
const origin = resolveSyncOrigin("sync-test");
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
type Device = CinemaRoster["devices"][number] & { proof: string; token: string; mergeAllowed?: boolean };
type Login = { email: string; surface: Exclude<Device["kind"], "tv">; proof: string; sessionExpiresAt: number };
type Challenge = Pick<Login, "email" | "surface" | "proof"> & { purpose: string; code: string; expiresAt: number };

/** One disposable test household. Only HTTP replies and observable client state
 * are modeled. All credentials and the lease signing key die with the fixture. */
export function createInProcessSyncWorker(options: {
  clock?: () => number;
  controlRoute?: (route: string, headers: Headers, hasSession: boolean) => Response | undefined;
} = {}) {
  const now = () => options.clock?.() ?? Date.now();
  const box = new MemoryMailbox();
  const inbox = new Map<string, { q: SubtitleUpload; wire: Uint8Array; record: SyncBatchWrite }>();
  function pruneInbox(at: number) {
    for (const [key, entry] of inbox) {
      if (entry.q.deadline <= at || entry.q.hostEpoch !== cinema?.hostEpoch || !devices.has(entry.q.slot)) {
        inbox.delete(key);
      }
    }
  }
  const pair = crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as Promise<CryptoKeyPair>;
  const publicKeys = pair.then(async key => ({
    fixture: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey))),
  }));
  const devices = new Map<string, Device>();
  const controls = new Map<string, Login>();
  const redemptions = new Map<string, { ticketHash: string; expiresAt: number; login: Login; epoch: number; passEnd: number }>();
  const challenges = new Map<string, Challenge>();
  const proofs = new Map<string, { proof: string; expiresAt: number; accountId?: string; slot?: string }>();
  function issueChallenge(proof: string, value: string, affinity?: { accountId: string; slot: string }) {
    const issued = now(), expiresAt = issued + 2 * minute;
    for (const [id, entry] of proofs) if (entry.expiresAt <= issued) proofs.delete(id);
    const challenge = [issued, value, nonce()].join(".");
    proofs.set(challenge, { proof, expiresAt, ...affinity });
    return { challenge, expiresAt };
  }
  const accounts = new Set<string>();
  const routes: string[] = [];
  const state = { code: "", passEnd: 0, wiping: false };
  let cinema: CinemaSnapshot | undefined;
  let owner: string | undefined;
  let quick: { ticket: string; expiresAt: number } | undefined;
  let intent: { id: string; purpose: string; expiresAt: number; receipt: string; proof: string } | undefined;
  let receipt: string | undefined;
  let nextCode = 100000;
  let masterKey: string, keys: Promise<CinemaKeys>;
  let pending: (() => void) | undefined;
  function flush() { pending?.(); pending = undefined; }

  function reset() {
    devices.clear();
    redemptions.clear();
    proofs.clear();
    box.clear();
    inbox.clear();
    cinema = undefined;
    quick = undefined;
    intent = undefined;
    state.wiping = false;
  }
  function evict(slot: string) {
    const seat = devices.get(slot);
    if (!seat) return false;
    for (const [id, user] of controls) if (user.proof === seat.proof && user.email === owner) controls.delete(id);
    redemptions.delete(slot);
    return devices.delete(slot);
  }
  function join(proof: string, kind: Device["kind"], mergeAllowed = false) {
    const existing = [...devices.values()].find(d => d.proof === proof);
    if (existing) {
      existing.ownerVerified = true;
      if (mergeAllowed) existing.mergeAllowed = true;
      redemptions.delete(existing.slot);
      return existing;
    }
    if (devices.size >= MAX_GROUP_DEVICES) return;
    const seat: Device = { proof, kind, ownerVerified: true, mergeAllowed, slot: nonce(), role: "viewer",
      createdAt: now(), lastSeenAt: now(), token: nonce() };
    devices.set(seat.slot, seat);
    return seat;
  }
  async function grant(d: Device, challenge: string, account?: CinemaAccount) {
    const snapshot = { ...cinema! };
    const { accountId, hostEpoch, incarnation } = snapshot;
    const { slot, role, token } = d;
    const serverTime = now(), sessionEnd = serverTime + MAX_DEVICE_LEASE_MS, passEnd = state.passEnd;
    d.lastSeenAt = serverTime;
    const payload = encode({ v: 1, kid: "fixture", aud: "sync-test", account: accountId, device: slot,
      role, epoch: hostEpoch, generation: incarnation, session: await sha256Hex(token), challenge,
      iat: serverTime, exp: Math.min(sessionEnd, passEnd), passEnd, sessionEnd } satisfies DeviceLeaseClaims);
    const signed = await crypto.subtle.sign("Ed25519", (await pair).privateKey, payload);
    return reply({ ...snapshot, deviceId: slot, slot, generation: incarnation, role, serverTime, sessionEnd, masterKey,
      vaultId: (await keys).vaultId, deviceSessionToken: token, account,
      lease: { payload: bytesToBase64Url(payload), signature: bytesToBase64Url(new Uint8Array(signed)) } });
  }

  const transport: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    const { pathname, search, searchParams, origin: target } = new URL(request.url);
    if (target !== origin || !pathname.startsWith("/v2/")) return reject(404, "not_found");
    if (request.redirect !== "error" || request.credentials !== "omit") throw new Error("Unexpected test transport");
    const { method, headers } = request;
    const route = method + " " + pathname;
    routes.push(route);
    const header = (key: string) => headers.get("X-Mediary-" + key) ?? "";
    const proof = header("Client-Proof"), challenge = header("Challenge");
    const serverTime = now();
    const auth = headers.get("Authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    const login = controls.get(token);
    const control = login?.proof === proof && login.sessionExpiresAt > serverTime ? login : undefined;
    const unauthorized = () => reject(401, "unauthorized");
    const full = () => reject(409, "device_limit_reached");
    const expired = () => reject(402, "payment_required");
    const forbidden = () => reject(403, "forbidden");
    const stale = () => reject(409, "assignment_changed");
    if (route === "GET /v2/account/deletion") {
      return receipt && auth === "Receipt " + receipt ? reply({ state: pending ? "queued" : "done" }) : unauthorized();
    }
    if (!proof) return unauthorized();
    if (route === "POST /v2/devices/challenge") {
      const value = header("Nonce");
      if (search || !/^[\w-]{43}$/.test(value)) return reject(400, "bad_request");
      return reply(issueChallenge(proof, value));
    }
    const bytes = await request.arrayBuffer();
    const body = headers.get("Content-Type") === "application/json" ? JSON.parse(new TextDecoder().decode(bytes)) : {};
    const account = (user: Login, sessionToken: string) => ({
      surface: user.surface, sessionToken, email: user.email, sessionExpiresAt: user.sessionExpiresAt,
      rights: { mayBill: user.surface !== "mobile", mayRequestOwnDeletion: true },
      serverTime, revision: 1, actionChallenge: nonce(), ...(user.email === owner && cinema ? { cinema } : {}),
      passEnd: state.passEnd, accountState: state.passEnd > serverTime ? "active" : "inactive",
    });
    const issueControl = (email: string, surface: Login["surface"], sessionExpiresAt = serverTime + controlTtl) => {
      const user = { proof, email, surface, sessionExpiresAt };
      const id = "ms2_" + nonce();
      controls.set(id, user);
      return account(user, id);
    };
    if (route === "POST /v2/otp/send") {
      if (!["nas", "desktop", "mobile"].includes(body.surface)) return forbidden();
      if (body.clientProof !== proof || (body.purpose !== "login" && !control)) return unauthorized();
      const challengeId = nonce();
      const expiresAt = serverTime + 10 * minute;
      state.code = String(nextCode++);
      challenges.set(challengeId, { email: control?.email ?? body.email, surface: body.surface, proof,
        purpose: body.purpose, code: state.code, expiresAt });
      return reply({ challengeId, expiresAt, resendAt: serverTime + minute }, 202);
    }
    if (route === "POST /v2/otp/verify") {
      const sent = challenges.get(body.challengeId);
      if (!sent || sent.proof !== proof || sent.purpose !== body.purpose || !header("Signature")) {
        return reject(400, "invalid_code");
      }
      if (sent.expiresAt <= serverTime) {
        challenges.delete(body.challengeId);
        return reject(410, "otp_expired");
      }
      if (sent.code !== body.code) return reject(400, "invalid_code");
      challenges.delete(body.challengeId);
      if (sent.purpose === "login") {
        accounts.add(sent.email);
        return reply(issueControl(sent.email, sent.surface));
      }
      if (!control) return unauthorized();
      const expiresAt = serverTime + 5 * minute;
      intent = { id: nonce(), receipt: nonce(), purpose: sent.purpose, expiresAt, proof };
      return sent.purpose === "delete_account"
        ? reply({ deletionIntent: intent.id, receipt: intent.receipt, operationId: nonce(), revision: 1, expiresAt })
        : reply({ cinemaIntent: intent.id, purpose: intent.purpose, expiresAt });
    }
    if (route === "GET /v2/me") {
      if (!control) return unauthorized();
      if (serverTime + controlTtl - control.sessionExpiresAt >= minute) control.sessionExpiresAt = serverTime + controlTtl;
      return reply(account(control, token));
    }
    const extra = options.controlRoute?.(route, headers, !!control);
    if (extra) return extra;
    if (route === "POST /v2/logout") {
      if (!control) return unauthorized();
      controls.delete(token);
      const seat = [...devices.values()].find(d => d.proof === proof);
      if (seat && control.email === owner) evict(seat.slot);
      if (seat?.role === "host" && cinema && control.email === owner) {
        cinema.ownerSlot = null;
        cinema.hostEpoch++;
        quick = undefined;
      }
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    const confirmed = (purpose: string, id: string) => control && intent && intent.purpose === purpose &&
      intent.id === id && intent.proof === proof && intent.expiresAt > serverTime;
    if (route === "DELETE /v2/account") {
      if (!confirmed("delete_account", header("Deletion-Intent"))) return reject(409, "intent_expired");
      receipt = intent!.receipt;
      state.wiping = true;
      pending = () => {
        accounts.delete(control!.email);
        controls.clear();
        state.passEnd = 0;
        owner = undefined;
        reset();
      };
      return reply({ receipt, acceptedAt: serverTime }, 202);
    }

    // The production client must sign the exact path, body and bearer sent to this fixture.
    const issued = proofs.get(challenge);
    if (!issued || issued.proof !== proof || header("Digest") !== await sha256Hex(new Uint8Array(bytes))) return unauthorized();
    if (issued.accountId !== undefined || issued.slot !== undefined) {
      if (route !== "GET /v2/changes" || header("Account") !== issued.accountId || header("Device") !== issued.slot) {
        return unauthorized();
      }
    }
    const fields = await cinemaProofFields(method, pathname + search, headers);
    const key = await crypto.subtle.importKey("raw", base64UrlToBytes(proof), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, base64UrlToBytes(header("Signature")),
      encode(["mediary-sync-v2", origin, ...fields]))) return reject(403, "invalid_signature");
    if (issued.expiresAt <= now() || !proofs.delete(challenge)) return unauthorized();

    if (route === "POST /v2/cinema/start") {
      if (!control) return unauthorized();
      if (state.passEnd <= serverTime) return expired();
      if (cinema) {
        if (control.email !== owner) return unauthorized();
        if (state.wiping) return reject(409, "cinema_wiping");
        const currentOwner = cinema.ownerSlot ? devices.get(cinema.ownerSlot) : undefined;
        if (currentOwner?.proof === proof) return grant(currentOwner, challenge);
        return reply({ ...cinema, existing: true });
      }
      owner = control.email;
      masterKey = nonce();
      keys = deriveCinemaKeys(base64UrlToBytes(masterKey));
      const host = join(proof, control.surface, control.surface === "desktop")!;
      host.role = "host";
      cinema = { accountId: nonce(), ownerSlot: host.slot, ready: false, incarnation: nonce(), hostEpoch: 1 };
      return grant(host, challenge);
    }
    if (!cinema || (control && control.email !== owner)) return unauthorized();
    if (state.wiping) return reject(409, "cinema_wiping");
    if (route === "DELETE /v2/cinema/data") {
      if (!confirmed("wipe_cinema", body.cinemaIntent)) return reject(409, "intent_expired");
      state.wiping = true;
      pending = reset;
      return reply({ state: "wiping", acceptedAt: serverTime }, 202);
    }
    if (route === "POST /v2/host/switch") {
      if (!control || !confirmed("switch_host", body.cinemaIntent)) return reject(409, "intent_expired");
      if (body.expectedHostEpoch !== cinema.hostEpoch || body.expectedIncarnation !== cinema.incarnation ||
          body.expectedOwnerSlot !== cinema.ownerSlot) return stale();
      const old = devices.get(cinema.ownerSlot ?? "");
      const existing = [...devices.values()].find(d => d.proof === proof);
      const freeingOld = !!(old && old.slot !== existing?.slot && (old.kind === "nas" || body.replaceHost));
      if (!existing && devices.size - (freeingOld ? 1 : 0) >= MAX_GROUP_DEVICES) return full();
      const next: Device = existing ?? { proof, kind: control.surface, ownerVerified: true, slot: nonce(),
        role: "viewer", createdAt: serverTime, lastSeenAt: serverTime, token: nonce() };
      if (freeingOld && old) evict(old.slot);
      else if (old && old.slot !== next.slot) old.role = "viewer";
      next.ownerVerified = true;
      next.role = "host";
      devices.set(next.slot, next);
      for (const [id, user] of controls) if (user.proof === old?.proof || user.proof === proof) controls.delete(id);
      cinema.hostEpoch++;
      cinema.ownerSlot = next.slot;
      quick = undefined;
      intent = undefined;
      return grant(next, challenge);
    }
    if (route === "POST /v2/devices/join" || route === "POST /v2/quick-logins/redeem") {
      if (state.passEnd <= serverTime) return expired();
      if (!cinema.ready) return reject(409, "cinema_not_ready");
      if (body.expectedIncarnation && body.expectedIncarnation !== cinema.incarnation) return stale();
      if (route.endsWith("/redeem")) {
        if (auth || !owner || (body.kind !== "desktop" && body.kind !== "mobile")) return forbidden();
        if (typeof body.ticket !== "string") return reject(400, "bad_request");
        const ticketHash = await sha256Hex(body.ticket);
        let seat = [...devices.values()].find(d => d.proof === proof);
        let expiresAt: number, controlEnd: number | undefined;
        if (quick && quick.ticket === body.ticket && quick.expiresAt > serverTime) {
          if (seat) return reject(409, "conflict");
          seat = join(proof, body.kind);
          if (!seat) return full();
          expiresAt = quick.expiresAt;
          quick = undefined;
        } else {
          const receipt = seat && redemptions.get(seat.slot);
          const previous = receipt && [...controls].find(([, user]) => user === receipt.login);
          if (!seat || seat.kind !== body.kind || seat.role !== "viewer" || !seat.ownerVerified || seat.mergeAllowed ||
              !receipt || receipt.ticketHash !== ticketHash || receipt.expiresAt <= serverTime ||
              receipt.epoch !== cinema.hostEpoch || receipt.passEnd !== state.passEnd ||
              !previous || receipt.login.sessionExpiresAt <= serverTime) return reject(410, "ticket_expired");
          expiresAt = receipt.expiresAt;
          controlEnd = receipt.login.sessionExpiresAt;
          controls.delete(previous[0]);
          seat.token = nonce();
        }
        const session = issueControl(owner, body.kind, controlEnd);
        redemptions.set(seat.slot, { ticketHash, expiresAt, login: controls.get(session.sessionToken)!,
          epoch: cinema.hostEpoch, passEnd: state.passEnd });
        return grant(seat, challenge, session);
      }
      if (!control) return unauthorized();
      const seat = join(proof, control.surface, control.surface === "desktop" && body.library === "merge");
      return seat ? grant(seat, challenge) : full();
    }
    const device = devices.get(header("Device")) ?? (body.accountId === cinema.accountId
      ? [...devices.values()].find(d => d.proof === proof) : undefined);
    if (!control && (!device || device.proof !== proof)) return reject(403, "device_evicted");
    if (route === "GET /v2/devices") {
      return reply({ serverTime, maxDevices: MAX_GROUP_DEVICES, hostEpoch: cinema.hostEpoch, ownerSlot: cinema.ownerSlot,
        devices: [...devices.values()].map(({ proof: _proof, token: _token, mergeAllowed: _merge, ownerVerified, ...view }) =>
          control ? { ...view, ownerVerified } : view) });
    }
    if (method === "DELETE" && pathname.startsWith("/v2/devices/")) {
      const slot = pathname.split("/").pop()!;
      if (!control && device?.slot !== slot) return forbidden();
      if (slot === cinema.ownerSlot || devices.get(slot)?.role === "host") return reject(409, "release_host_first");
      return reply({ evicted: evict(slot) });
    }
    if (!device) return unauthorized();
    if (route === "POST /v2/devices/refresh") {
      redemptions.delete(device.slot);
      if (state.passEnd <= serverTime || !cinema.ownerSlot) {
        return reply({ ...cinema, role: device.role, serverTime, passEnd: state.passEnd,
          accountState: cinema.ownerSlot ? "expired" : "needs_host" });
      }
      return grant(device, challenge);
    }
    if (state.passEnd <= serverTime) return expired();
    if (token !== device.token) return unauthorized();
    if (header("Host-Epoch") !== String(cinema.hostEpoch) || header("Incarnation") !== cinema.incarnation) return stale();
    device.lastSeenAt = serverTime;
    const host = device.role === "host";
    if (route === "POST /v2/cinema/ready") {
      if (!host) return forbidden();
      cinema.ready = true;
      return reply({ readyAt: serverTime });
    }
    if (pathname === "/v2/quick-logins") {
      if (!host || !device.ownerVerified) return forbidden();
      if (!cinema.ready) return reject(409, "cinema_not_ready");
      if (method === "DELETE") { quick = undefined; return reply({ revoked: true }); }
      if (devices.size >= MAX_GROUP_DEVICES) return full();
      quick = { ticket: nonce(), expiresAt: Math.min(serverTime + 2 * minute, state.passEnd) };
      return reply(quick);
    }

    const { incarnation } = cinema;
    const canMerge = device.ownerVerified && device.kind === "desktop" && device.mergeAllowed;
    const common = { exists: true, serverTime, incarnation };
    if (route === "GET /v2/status") return reply({ ...common, subtitleVersion: 1, subtitleInteractionVersion: 1, orderScopeVersion: 1, cueMovieVersion: 1, copyRepairVersion: 1, cuePreferenceVersion: 1, nextSeq: box.nextSeq, recordCount: box.records.size,
      blobBytes: [...box.blobs.values()].reduce((n, b) => n + b.byteLength, 0),
      quota: { maxRecords: 50000, maxBlobBytes: 536870912 } });
    if (route === "GET /v2/changes") {
      const nextNonce = headers.get("X-Mediary-Next-Nonce");
      if (nextNonce !== null && !/^[\w-]{43}$/.test(nextNonce)) return reject(400, "bad_request");
      const page = box.page(searchParams, device.kind);
      return page ? reply({ ...common, ...page, device: "live",
        ...(page.hasMore && nextNonce ? { nextChallenge: issueChallenge(proof, nextNonce, { accountId: cinema.accountId, slot: device.slot }).challenge } : {}),
        devices: [...devices.values()].map(({ slot, createdAt, lastSeenAt }) => ({ slot, createdAt, lastSeenAt, evictedAt: null })),
      }) : reject(400, "bad_request");
    }
    const subtitleHost = { v: 1 as const, hostId: cinema.ownerSlot!, hostEpoch: cinema.hostEpoch, incarnation };
    if (pathname.startsWith("/v2/subtitle-inbox/")) {
      pruneInbox(serverTime);
      const id = pathname.split("/").pop()!;
      if (method === "GET") {
        if (!host) return forbidden();
        const file = inbox.get(id);
        if (!file) return reject(404, "not_found");
        if (box.records.get("setting/" + file.record.ek)?.ct !== file.record.ct) {
          inbox.delete(id);
          return reject(404, "not_found");
        }
        inbox.delete(id);
        return new Response(new Uint8Array(file.wire), { headers: { "Cache-Control": "no-store" } });
      }
      const frame = readSubtitleUploadFrame(new Uint8Array(bytes));
      if (method !== "PUT" || !frame || host || device.kind === "tv") return forbidden();
      if (inbox.has(id)) return reject(409, "conflict");
      const record = frame.record;
      let row;
      try {
        row = await openSyncRecord(await keys, { ...record, rev: record.expectedRev + 1 });
      } catch {
        return reject(400, "bad_request");
      }
      const q = parseSubtitleQuery(row.payload, subtitleHost, device.slot, serverTime);
      if (row.coll !== "setting" || row.logicalKey !== subtitleQueryKey(device.slot) || row.deviceId !== device.slot ||
          q?.op !== "upload" || q.requestId !== id || frame.ciphertext.length !== q.sizeBytes + SYNC_ENVELOPE_OVERHEAD) return forbidden();
      const result = box.cas(record);
      if (!result.ok) return reply({ ...common, ...result }, 409);
      for (const [key, entry] of inbox) {
        if (entry.q.slot === device.slot && key !== id) inbox.delete(key);
      }
      inbox.set(id, { q, wire: frame.ciphertext, record });
      return reply({ ...common, ...result });
    }
    if (pathname.startsWith("/v2/blobs/")) {
      const id = pathname.split("/").pop()!;
      if (!host && (method === "DELETE" || (method === "PUT" && (!canMerge || box.blobs.has(id))))) return forbidden();
      return box.blob(method, id, bytes, serverTime);
    }
    if (body.expectedIncarnation && body.expectedIncarnation !== incarnation) return reject(409, "vault_reset");
    const batch = route === "POST /v2/records:batch";
    const single = /^\/v2\/records\/([^/]+)\/([\w-]{43})$/.exec(pathname);
    let items: SyncBatchWrite[];
    if (batch) items = body.items;
    else if (route === "POST /v2/requests") {
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          body.coll !== "lease" || body.deleted !== false || body.device !== device.slot) return forbidden();
      if (body.expectedRev !== 0 || typeof body.ek !== "string" || typeof body.ct !== "string" ||
          typeof body.hlc !== "string") return reject(400, "bad_request");
      let row;
      try {
        row = await openSyncRecord<Record<string, unknown>>(await keys, { ...body, rev: 1 });
      } catch {
        return reject(400, "bad_request");
      }
      const payload = row.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
          payload.v !== 1 || payload.kind !== "request" || payload.requestedBy !== device.slot ||
          typeof payload.requestId !== "string" || !/^[\w-]{43}$/.test(payload.requestId) ||
          row.logicalKey !== cinemaRequestKey(device.slot, payload.requestId)) return forbidden();
      items = [{ coll: "lease", ek: body.ek, expectedRev: 0, deleted: false, hlc: body.hlc, device: device.slot, ct: body.ct }];
    }
    else if (single && (method === "PUT" || method === "DELETE")) {
      if (!host && (single[1] !== "setting" || method !== "PUT" || body.deleted)) return forbidden();
      items = [{ ...body, coll: single[1] as SyncCollection, ek: single[2]!, deleted: method === "DELETE" || body.deleted }];
    } else return reject(404, "not_found");
    if (!host && (batch || single)) {
      for (const item of items) {
        if (canMerge && !item.deleted && !item.expectedRev &&
            ["title", "season", "episode", "copy", "subtitle", "workspace", "drive"].includes(item.coll)) continue;
        if (item.coll !== "setting" && item.coll !== "progress") return forbidden();
        let row;
        try {
          row = await openSyncRecord<{ value: string }>(await keys, { ...item, rev: item.expectedRev + 1 });
        } catch {
          return reject(400, "bad_request");
        }
        if (row.logicalKey.startsWith(COPY_CHECK_PREFIX)) {
          if (row.deleted || row.coll !== "setting" || row.deviceId !== device.slot ||
              !readCopyCheck(row.payload, row.logicalKey, device.slot, cinema.ownerSlot, cinema.hostEpoch, serverTime)) return forbidden();
        } else if (single) return forbidden();
        else if (row.logicalKey === subtitleQueryKey(device.slot) || row.logicalKey === subtitleActivityKey(device.slot)) {
          if (row.coll !== "setting") return forbidden();
          const q = parseSubtitleQuery(row.payload, subtitleHost, device.slot, serverTime);
          if (row.deviceId !== device.slot || (!row.deleted && (!q || q.op === "upload" ||
              (q.op === "wake") !== (row.logicalKey === subtitleActivityKey(device.slot))))) return forbidden();
        } else if (row.logicalKey === cueQueryKey(device.slot)) {
          if (!row.deleted && !parseCueQuery(row.payload?.value, cinema.ownerSlot!, serverTime, { strictKeys: true })) return forbidden();
        } else if (!row.logicalKey.startsWith("personal:" + device.slot + ":")) return forbidden();
      }
    }
    return box.write(items, batch, serverTime, incarnation);
  };
  return {
    transport, publicKeys, routes, state, accounts, devices, box, blobs: box.blobs, flush,
    get hasCinema() { return !!cinema; },
    get hasTicket() { return !!quick && quick.expiresAt > now(); },
    close() { flush(); reset(); controls.clear(); accounts.clear(); challenges.clear(); },
  };
}
