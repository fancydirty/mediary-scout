import type { D1Database, D1PreparedStatement } from "./d1-store.js";

// Always adjacent to the guarded write. Checking meta.changes after batch()
// returns would already be too late to roll back the other statements.
export function guard(db: D1Database) {
  return db.prepare("INSERT INTO sync_guard SELECT changes()");
}

export async function batch(db: D1Database, statements: D1PreparedStatement[]) {
  const result = await db.batch<unknown>(statements);
  if (result.length !== statements.length || result.some(r => !r.success)) throw new Error("D1 batch failed");
  return result;
}

// Only this particular CHECK is a lost compare-and-swap. Storage faults must
// reach the caller, never count as successful or as an ordinary stale request.
// Walk error.cause because Cloudflare D1 wraps SQLite errors in D1_ERROR.
export function guardMiss(error: unknown) {
  let cur: unknown = error;
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    if (/CHECK constraint failed: n\s*=\s*1\b/i.test(cur.message)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export async function conditionalBatch(db: D1Database, statements: D1PreparedStatement[]) {
  try {
    await batch(db, statements);
    return true;
  } catch (error) {
    if (guardMiss(error)) return false;
    throw error;
  }
}
