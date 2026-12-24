import { base64UrlToBytes, bytesToBase64Url, sha256Hex } from "./key.js";

export interface InstallationProof {
  clientProof: string;
  privateKey: CryptoKey;
}

export interface NativeInstallationSigner {
  readonly kind: "native";
  readonly clientProof: string;
  /** Sign the supplied message with P-256/SHA-256 and return raw r||s, not DER. */
  signBytes(message: Uint8Array): Promise<Uint8Array>;
}

export async function createInstallationProof(): Promise<InstallationProof> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { privateKey, clientProof: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey))) };
}

function installationMessage(origin: string, fields: (number | string)[]) {
  return new TextEncoder().encode(JSON.stringify(["mediary-sync-v2", origin, ...fields]));
}

/** Matches the control plane's S1 installation identity and r||s wire encoding. */
export async function signInstallation(proof: InstallationProof, origin: string, ...fields: (number | string)[]) {
  if (proof.privateKey.extractable || proof.privateKey.type !== "private" ||
      (proof.privateKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256") throw new TypeError("Invalid installation key");
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, proof.privateKey, installationMessage(origin, fields))));
}

/** Bind the proof used by unsigned requests and the signer to the same installation and origin. */
export function bindInstallation(proof: InstallationProof | NativeInstallationSigner, origin: string) {
  const { clientProof } = proof;
  if (!("kind" in proof)) {
    const installation: InstallationProof = { clientProof, privateKey: proof.privateKey };
    return {
      clientProof,
      verify: () => Promise.resolve(),
      sign: (...fields: (number | string)[]) => signInstallation(installation, origin, ...fields),
    };
  }
  // Canonical unpadded base64url of an uncompressed P-256 point (04 || X || Y).
  if (proof.kind !== "native" || typeof proof.signBytes !== "function" || typeof clientProof !== "string" ||
      clientProof.length !== 87) throw new TypeError("Invalid installation proof");
  const decoded = base64UrlToBytes(clientProof);
  if (decoded.byteLength !== 65 || decoded[0] !== 4) throw new TypeError("Invalid installation proof");
  const { signBytes } = proof;
  let verified: Promise<void> | undefined;
  const verify = () => (verified ??= (async () => {
    try {
      await crypto.subtle.importKey("raw", decoded, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    } catch {
      throw new TypeError("Invalid installation proof");
    }
  })());
  return {
    clientProof,
    verify,
    async sign(...fields: (number | string)[]) {
      await verify();
      const signature = await signBytes.call(proof, installationMessage(origin, fields));
      if (!(signature instanceof Uint8Array) || signature.byteLength !== 64) throw new TypeError("Invalid installation signature");
      return bytesToBase64Url(signature);
    },
  };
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
