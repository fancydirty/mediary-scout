import { bytesToBase64Url, sha256Hex } from "./key.js";

export interface InstallationProof {
  clientProof: string;
  privateKey: CryptoKey;
}

export async function createInstallationProof(): Promise<InstallationProof> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { privateKey, clientProof: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey))) };
}

/** Matches the control plane's S1 installation identity and r||s wire encoding. */
export async function signInstallation(proof: InstallationProof, origin: string, ...fields: (number | string)[]) {
  if (proof.privateKey.extractable || proof.privateKey.type !== "private" ||
      (proof.privateKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256") throw new TypeError("Invalid installation key");
  const message = new TextEncoder().encode(JSON.stringify(["mediary-sync-v2", origin, ...fields]));
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, proof.privateKey, message)));
}

export interface CinemaIdentity {
  accountId: string; slot: string; incarnation: string; hostEpoch: number;
}
export function installationNonce() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Sign the exact path including the cursor, the bearer digest and body bytes.
 * The nonce in the server challenge is chosen independently for each request. */
export async function cinemaProofFields(method: string, path: string, headers: Pick<Headers, "get">) {
  return ["cinema", method, path, await sha256Hex(headers.get("Authorization") ?? ""),
    ...["Account", "Device", "Incarnation", "Host-Epoch", "Digest", "Scope", "Platform", "Challenge"]
      .map(name => headers.get("X-Mediary-" + name) ?? "")];
}
