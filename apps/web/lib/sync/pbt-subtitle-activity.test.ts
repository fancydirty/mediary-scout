import { afterEach, expect, it, vi } from "vitest";
import { deriveCinemaKeys, installationNonce, subtitlePokeProof } from "@media-track/workflow/sync";
import { SubtitleActivity, subtitlePokeOrigin, subtitlePokeOrigins, verifySubtitlePoke } from "./subtitle-activity";

afterEach(() => { vi.useRealTimers(); });

it("authenticates a small, non-authoritative wake hint for only the current epoch and active viewer", async () => {
  const keys = await deriveCinemaKeys(crypto.getRandomValues(new Uint8Array(32)));
  const host = { v: 1 as const, hostId: installationNonce(), incarnation: crypto.randomUUID(), hostEpoch: 4 };
  const slot = installationNonce(), id = installationNonce(), now = Date.now();
  const proof = await subtitlePokeProof(keys, host, slot, id, now);
  expect(JSON.stringify(proof).length).toBeLessThanOrEqual(110);
  expect(JSON.stringify(proof)).not.toContain(slot);
  expect(await verifySubtitlePoke(keys, host, [slot], proof, now)).toBe(id);
  for (const peers of [[], [installationNonce()]]) expect(await verifySubtitlePoke(keys, host, peers, proof, now)).toBeNull();
  expect(await verifySubtitlePoke(keys, host, [slot], proof, now + 35_000)).toBeNull();
  expect(await verifySubtitlePoke(keys, {...host, hostEpoch:5}, [slot], proof, now)).toBeNull();
  expect(await verifySubtitlePoke(keys, host, [slot], [installationNonce(), ...proof.slice(1)], now)).toBeNull();
  for (const bad of ["file:///etc", "http://127.0.0.1", "http://169.254.169.254", "https://a.test/?token=x",
    "http://user@10.0.0.5", "https://a.test/admin", "http://public.test", "http://[::1]"]) expect(subtitlePokeOrigin(bad)).toBeNull();
  expect(subtitlePokeOrigin("http://192.168.0.2:3300")).toBe("http://192.168.0.2:3300");
});

it("pokes immediately once, coalesces duplicate polling and returns to idle after two minutes", async () => {
  vi.useFakeTimers();
  const pull = vi.fn(async () => {});
  const activity = new SubtitleActivity(() => Date.now(), pull);
  const id = installationNonce();
  activity.poke(id);
  activity.poke(id);
  await vi.advanceTimersByTimeAsync(1);
  expect(pull).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(pull).toHaveBeenCalledTimes(1);
  const at = Date.now();
  activity.arm(at);
  await vi.advanceTimersByTimeAsync(1499);
  expect(pull).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(pull).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(118500);
  const end = pull.mock.calls.length;
  expect(end).toBe(80);
  activity.arm(at);
  await vi.advanceTimersByTimeAsync(90000);
  expect(pull).toHaveBeenCalledTimes(end);
  activity.arm(Date.now());
  activity.clear();
  await vi.advanceTimersByTimeAsync(3000);
  expect(pull).toHaveBeenCalledTimes(end);
});

it("subtitlePokeOrigins never throws even when optional remote/tailnet status fails", async () => {
  const prevRemote = process.env.MEDIA_TRACK_REMOTE_ACCESS;
  const prevTailnet = process.env.MEDIA_TRACK_TAILNET;
  process.env.MEDIA_TRACK_REMOTE_ACCESS = "1";
  process.env.MEDIA_TRACK_TAILNET = "1";
  try {
    const origins = await subtitlePokeOrigins();
    expect(Array.isArray(origins)).toBe(true);
  } finally {
    if (prevRemote === undefined) delete process.env.MEDIA_TRACK_REMOTE_ACCESS;
    else process.env.MEDIA_TRACK_REMOTE_ACCESS = prevRemote;
    if (prevTailnet === undefined) delete process.env.MEDIA_TRACK_TAILNET;
    else process.env.MEDIA_TRACK_TAILNET = prevTailnet;
  }
});
