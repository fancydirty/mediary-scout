import {
  MAX_DEVICE_LEASE_MS, MAX_GROUP_DEVICES, base64UrlToBytes, bytesToBase64Url, cinemaProofFields, cinemaRequestKey,
  cueQueryKey, deriveCinemaKeys, installationNonce as nonce, openSyncRecord, parseCueQuery, resolveSyncOrigin, sha256Hex,
  type CinemaKeys, type CinemaRoster, type CinemaSnapshot, type DeviceLeaseClaims, type SyncBatchWrite, type SyncCollection,
} from "../sync/index.js";
import { MemoryMailbox, reject, reply } from "./mailbox.js";

const minute = 60_000;
const origin = resolveSyncOrigin("sync-test");
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
type Device = CinemaRoster["devices"][number] & { proof: string; token: string };
type Login = { email: string; surface: Exclude<Device["kind"], "tv">; proof: string; sessionExpiresAt: number };
type Challenge = Pick<Login, "email" | "surface" | "proof"> & { purpose: string; code: string; expiresAt: number };

/** One disposable test household. Only HTTP replies and observable client state
 * are modeled. All credentials and the lease signing key die with the fixture. */
export function createInProcessSyncWorker(options: { clock?: () => number } = {}) {
  const now = () => options.clock?.() ?? Date.now();
  const box = new MemoryMailbox();
  const pair = crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as Promise<CryptoKeyPair>;
  const publicKeys = pair.then(async key => ({
    fixture: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey))),
  }));
  const devices = new Map<string, Device>();
  const controls = new Map<string, Login>();
  const challenges = new Map<string, Challenge>();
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
    box.clear();
    cinema = undefined;
    quick = undefined;
    intent = undefined;
    state.wiping = false;
  }
  function join(proof: string, kind: Device["kind"], verified: boolean) {
    const existing = [...devices.values()].find(d => d.proof === proof);
    if (existing) {
      if (verified) existing.ownerVerified = true;
      return existing;
    }
    if (devices.size >= MAX_GROUP_DEVICES) return;
    const seat: Device = { proof, kind, ownerVerified: verified, slot: nonce(), role: "viewer",
      createdAt: now(), lastSeenAt: now(), token: nonce() };
    devices.set(seat.slot, seat);
    return seat;
  }
  async function grant(d: Device, challenge: string) {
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
      vaultId: (await keys).vaultId, deviceSessionToken: token,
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
    if (route === "POST /v2/devices/challenge") return reply({ challenge: "fixture." + header("Nonce") });
    const bytes = await request.arrayBuffer();
    const body = headers.get("Content-Type") === "application/json" ? JSON.parse(new TextDecoder().decode(bytes)) : {};
    const account = (user: Login, sessionToken: string) => reply({
      surface: user.surface, sessionToken, email: user.email, sessionExpiresAt: user.sessionExpiresAt,
      rights: { mayBill: user.surface !== "mobile", mayRequestOwnDeletion: true },
      serverTime, revision: 1, actionChallenge: nonce(), cinema: user.email === owner ? cinema : undefined,
      passEnd: state.passEnd, accountState: state.passEnd > serverTime ? "active" : "inactive",
    });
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
        const user = { proof, email: sent.email, surface: sent.surface, sessionExpiresAt: serverTime + 30 * minute };
        const id = "ms2_" + nonce();
        controls.set(id, user);
        return account(user, id);
      }
      if (!control) return unauthorized();
      const expiresAt = serverTime + 5 * minute;
      intent = { id: nonce(), receipt: nonce(), purpose: sent.purpose, expiresAt, proof };
      return sent.purpose === "delete_account"
        ? reply({ deletionIntent: intent.id, receipt: intent.receipt, operationId: nonce(), revision: 1, expiresAt })
        : reply({ cinemaIntent: intent.id, purpose: intent.purpose, expiresAt });
    }
    if (route === "GET /v2/me") return control ? account(control, token) : unauthorized();
    if (route === "POST /v2/checkout/handoff") {
      if (!control || !challenge || !header("Signature")) return unauthorized();
      return reply({ ticket: nonce(), expiresAt: serverTime + minute });
    }
    if (route === "POST /v2/logout") {
      if (!control) return unauthorized();
      controls.delete(token);
      const seat = [...devices.values()].find(d => d.proof === proof);
      if (seat?.role === "host" && cinema) {
        devices.delete(seat.slot);
        cinema.ownerSlot = null;
        cinema.hostEpoch++;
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
    if (!challenge.startsWith("fixture.") || header("Digest") !== await sha256Hex(new Uint8Array(bytes))) return unauthorized();
    const fields = await cinemaProofFields(method, pathname + search, headers);
    const key = await crypto.subtle.importKey("raw", base64UrlToBytes(proof), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, base64UrlToBytes(header("Signature")),
      encode(["mediary-sync-v2", origin, ...fields]))) return reject(403, "invalid_signature");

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
      const host = join(proof, control.surface, true)!;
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
      if (freeingOld && old) devices.delete(old.slot);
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
        if (body.kind !== "desktop" && body.kind !== "mobile") return forbidden();
        if (!quick || quick.ticket !== body.ticket || quick.expiresAt <= serverTime) return reject(410, "ticket_expired");
        quick = undefined;
      } else if (!control) return unauthorized();
      const seat = join(proof, control?.surface ?? body.kind, !!control);
      return seat ? grant(seat, challenge) : full();
    }
    const device = devices.get(header("Device")) ?? (body.accountId === cinema.accountId
      ? [...devices.values()].find(d => d.proof === proof) : undefined);
    if (!control && (!device || device.proof !== proof)) return reject(403, "device_evicted");
    if (route === "GET /v2/devices") {
      return reply({ serverTime, maxDevices: MAX_GROUP_DEVICES, hostEpoch: cinema.hostEpoch, ownerSlot: cinema.ownerSlot,
        devices: [...devices.values()].map(({ proof: _proof, token: _token, ...view }) => view) });
    }
    if (method === "DELETE" && pathname.startsWith("/v2/devices/")) {
      const slot = pathname.split("/").pop()!;
      if (!control && device?.slot !== slot) return forbidden();
      if (slot === cinema.ownerSlot || devices.get(slot)?.role === "host") return reject(409, "release_host_first");
      return reply({ evicted: devices.delete(slot) });
    }
    if (!device) return unauthorized();
    if (route === "POST /v2/devices/refresh") {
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
      if (!host) return forbidden();
      if (method === "DELETE") { quick = undefined; return reply({ revoked: true }); }
      if (devices.size >= MAX_GROUP_DEVICES) return full();
      quick = { ticket: nonce(), expiresAt: serverTime + 2 * minute };
      return reply(quick);
    }

    const { incarnation } = cinema;
    const common = { exists: true, serverTime, incarnation };
    if (route === "GET /v2/status") return reply({ ...common, nextSeq: box.nextSeq, recordCount: box.records.size,
      blobBytes: [...box.blobs.values()].reduce((n, b) => n + b.byteLength, 0),
      quota: { maxRecords: 50000, maxBlobBytes: 536870912 } });
    if (route === "GET /v2/changes") {
      const page = box.page(searchParams);
      return page ? reply({ ...common, ...page, device: "live",
        devices: [...devices.values()].map(({ slot, createdAt, lastSeenAt }) => ({ slot, createdAt, lastSeenAt, evictedAt: null })),
      }) : reject(400, "bad_request");
    }
    if (pathname.startsWith("/v2/blobs/")) {
      const id = pathname.split("/").pop()!;
      if (!host && (method === "DELETE" || (method === "PUT" && (!device.ownerVerified || box.blobs.has(id))))) return forbidden();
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
      if (!host) return forbidden();
      items = [{ ...body, coll: single[1] as SyncCollection, ek: single[2]!, deleted: method === "DELETE" || body.deleted }];
    } else return reject(404, "not_found");
    if (!host && batch) {
      for (const item of items) {
        if (device.ownerVerified && device.kind === "desktop" && !item.deleted && !item.expectedRev &&
            ["title", "season", "episode", "copy", "subtitle", "workspace", "drive"].includes(item.coll)) continue;
        if (item.coll !== "setting" && item.coll !== "progress") return forbidden();
        const row = await openSyncRecord<{ value: string }>(await keys, { ...item, rev: item.expectedRev + 1 });
        if (row.logicalKey === cueQueryKey(device.slot)) {
          if (!row.deleted && !parseCueQuery(row.payload?.value, cinema.ownerSlot!, serverTime)) return forbidden();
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
