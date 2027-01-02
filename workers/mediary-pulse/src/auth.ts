import { createHash, timingSafeEqual } from "node:crypto";

export function verifyAdminBearer(request: Request, adminToken: string | undefined): boolean {
  const secret = adminToken?.trim();
  if (!secret) return false; // Fail-closed when PULSE_ADMIN_TOKEN is unset or blank
  const header = request.headers.get("authorization");
  if (!header) return false;
  const expectedDigest = createHash("sha256").update(`Bearer ${secret}`, "utf8").digest();
  const actualDigest = createHash("sha256").update(header, "utf8").digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}
