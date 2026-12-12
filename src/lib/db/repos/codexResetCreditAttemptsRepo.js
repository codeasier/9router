import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const ACTIVE_STATUSES = ["planned", "dispatching", "unknown", "auth_required"];

function rowToAttempt(row) {
  if (!row) return null;
  return {
    ...row,
    result: parseJson(row.result, null),
  };
}

function findActive(db, accountIdentity) {
  const placeholders = ACTIVE_STATUSES.map(() => "?").join(", ");
  return rowToAttempt(db.get(
    `SELECT * FROM codexResetCreditAttempts WHERE accountIdentity = ? AND status IN (${placeholders}) ORDER BY createdAt DESC LIMIT 1`,
    [accountIdentity, ...ACTIVE_STATUSES],
  ));
}

export async function getActiveCodexResetCreditAttempt(accountIdentity) {
  return findActive(await getAdapter(), accountIdentity);
}

export async function getLatestCodexResetCreditAttempt(accountIdentity, creditFingerprint) {
  const db = await getAdapter();
  if (creditFingerprint === undefined) {
    return rowToAttempt(db.get(
      `SELECT * FROM codexResetCreditAttempts WHERE accountIdentity = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1`,
      [accountIdentity],
    ));
  }
  return rowToAttempt(db.get(
    `SELECT * FROM codexResetCreditAttempts WHERE accountIdentity = ? AND creditFingerprint = ? ORDER BY createdAt DESC LIMIT 1`,
    [accountIdentity, creditFingerprint],
  ));
}

export async function createCodexResetCreditAttempt(attempt, cooldownMs = 0) {
  const db = await getAdapter();
  let result;
  function findExisting() {
    const active = findActive(db, attempt.accountIdentity);
    if (active || cooldownMs <= 0) return active;
    const cutoff = new Date(Date.parse(attempt.createdAt) - cooldownMs).toISOString();
    return rowToAttempt(db.get(
      `SELECT * FROM codexResetCreditAttempts
       WHERE accountIdentity = ? AND status IN ('confirmed', 'reviewed_unused') AND updatedAt > ?
       ORDER BY updatedAt DESC LIMIT 1`,
      [attempt.accountIdentity, cutoff],
    ));
  }

  try {
    db.transaction(() => {
      result = findExisting();
      if (result) return;

      db.run(
        `INSERT INTO codexResetCreditAttempts(
          id, accountIdentity, connectionId, creditFingerprint, creditExpiresAt,
          availableCountBefore, redeemRequestId, status, result, createdAt, updatedAt
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          attempt.id,
          attempt.accountIdentity,
          attempt.connectionId,
          attempt.creditFingerprint,
          attempt.creditExpiresAt || null,
          attempt.availableCountBefore,
          attempt.redeemRequestId,
          attempt.status,
          stringifyJson(attempt.result ?? null),
          attempt.createdAt,
          attempt.updatedAt,
        ],
      );
      result = { ...attempt };
    });
  } catch (error) {
    // A competing process may have committed after our initial SELECT. Query
    // again after rollback so this connection no longer holds a stale snapshot.
    for (const delayMs of [0, 10, 30]) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const winner = findExisting();
      if (winner) return winner;
    }
    throw error;
  }
  db.flush?.();
  return result;
}

export async function updateCodexResetCreditAttempt(id, updates, expected = null) {
  const db = await getAdapter();
  const allowed = ["connectionId", "status", "result", "updatedAt"];
  const entries = Object.entries(updates).filter(([key]) => allowed.includes(key));
  if (entries.length === 0) return null;
  const values = entries.map(([key, value]) => key === "result" ? stringifyJson(value ?? null) : value);
  const guard = expected ? " AND accountIdentity = ? AND status = ? AND updatedAt = ?"
    : " AND status NOT IN ('confirmed', 'reviewed_unused')";
  const { changes } = db.run(
    `UPDATE codexResetCreditAttempts SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?${guard}`,
    [...values, id, ...(expected ? [expected.accountIdentity, expected.status, expected.updatedAt] : [])],
  );
  if (expected && !changes) return null;
  const attempt = rowToAttempt(db.get(`SELECT * FROM codexResetCreditAttempts WHERE id = ?`, [id]));
  db.flush?.();
  return attempt;
}
