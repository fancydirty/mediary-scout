import { DirectPlayError, type DirectPlayErrorCode } from "./types.js";

// Keep the trusted fields outside the public Error object, which callbacks
// can construct or mutate. Never forward an untrusted stack or cause either.
const safeErrors = new WeakMap<DirectPlayError, { code: DirectPlayErrorCode; message: string }>();

export function safePlayError(code: DirectPlayErrorCode, message: string): DirectPlayError {
  const error = new DirectPlayError(code, message);
  safeErrors.set(error, { code, message });
  return error;
}

export function publicPlayError(error: DirectPlayError): DirectPlayError {
  const safe = safeErrors.get(error);
  if (safe) return new DirectPlayError(safe.code, safe.message);
  switch (error.code) {
    case "auth": return new DirectPlayError("auth", "Drive rejected its credential");
    case "file_not_found": return new DirectPlayError("file_not_found", "Drive file no longer exists");
    case "transport": return new DirectPlayError("transport", "Drive request failed or was interrupted");
    default: return new DirectPlayError("protocol", "Could not resolve a playable drive link");
  }
}
