// SQLite persistence store for conversation sticky bindings (fingerprintBindings).
// Survives kRouter restarts so active conversations keep their upstream prompt
// cache warm instead of flipping accounts under round-robin.
import { getAdapter, getAdapterSync, registerPreCloseHook } from "../driver.js";
import { TABLES, buildCreateTableSql } from "../schema.js";
import {
  setFingerprintPersistence,
  hydrateFingerprintBindings,
  flushFingerprintBindingsSync,
} from "../../../../open-sse/services/sessionManager.js";

const _ensuredAdapters = new WeakSet();

export function ensureStickyBindingsTable(db) {
  if (!db || _ensuredAdapters.has(db)) return;
  const def = TABLES.stickyBindings;
  db.exec(buildCreateTableSql("stickyBindings", def));
  for (const idx of def.indexes || []) {
    try { db.exec(idx); } catch { /* ignore */ }
  }
  _ensuredAdapters.add(db);
}

function applyBatchOnDb(db, batch) {
  ensureStickyBindingsTable(db);
  const upserts = batch?.upserts || [];
  const deletes = batch?.deletes || [];
  const pruneCutoffMs = batch?.pruneCutoffMs;
  const maxEntries = batch?.maxEntries;

  db.transaction(() => {
    for (const row of upserts) {
      db.run(
        `INSERT INTO stickyBindings(fingerprint, connectionId, lastUsed, useCount)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET
           connectionId = excluded.connectionId,
           lastUsed = excluded.lastUsed,
           useCount = excluded.useCount`,
        [row.fingerprint, row.connectionId, row.lastUsed, row.useCount],
      );
    }
    for (const fp of deletes) {
      db.run(`DELETE FROM stickyBindings WHERE fingerprint = ?`, [fp]);
    }
    if (Number.isFinite(pruneCutoffMs)) {
      db.run(`DELETE FROM stickyBindings WHERE lastUsed < ?`, [pruneCutoffMs]);
    }
    if (Number.isFinite(maxEntries) && maxEntries >= 0) {
      if (maxEntries === 0) {
        db.run(`DELETE FROM stickyBindings`);
      } else {
        db.run(
          `DELETE FROM stickyBindings
           WHERE fingerprint NOT IN (
             SELECT fingerprint FROM stickyBindings ORDER BY lastUsed DESC LIMIT ?
           )`,
          [Math.floor(maxEntries)],
        );
      }
    }
  });
}

/**
 * Build a persistence store backed by a SQLite adapter (or async getter).
 * Unit tests can pass a temporary SQLite adapter directly without touching
 * DATA_DIR or the live database.
 */
export function createStickyBindingsStore(adapterOrGetter, options = {}) {
  const isFn = typeof adapterOrGetter === "function";
  const resolveAsync = async () => (isFn ? await adapterOrGetter() : adapterOrGetter);
  const resolveSync = () => {
    if (!isFn) return adapterOrGetter;
    if (typeof options.getAdapterSync === "function") return options.getAdapterSync();
    return null;
  };

  return {
    async loadActive(cutoffMs, maxEntries) {
      const db = await resolveAsync();
      ensureStickyBindingsTable(db);
      const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : 2000;
      if (Number.isFinite(cutoffMs)) {
        db.run(`DELETE FROM stickyBindings WHERE lastUsed < ?`, [cutoffMs]);
      }
      const rows = Number.isFinite(cutoffMs)
        ? db.all(
            `SELECT fingerprint, connectionId, lastUsed, useCount
             FROM stickyBindings
             WHERE lastUsed >= ?
             ORDER BY lastUsed DESC
             LIMIT ?`,
            [cutoffMs, limit],
          )
        : db.all(
            `SELECT fingerprint, connectionId, lastUsed, useCount
             FROM stickyBindings
             ORDER BY lastUsed DESC
             LIMIT ?`,
            [limit],
          );
      return rows || [];
    },

    async flushBatch(batch) {
      const db = await resolveAsync();
      applyBatchOnDb(db, batch);
    },

    flushBatchSync(batch) {
      const db = resolveSync();
      if (!db) return false;
      applyBatchOnDb(db, batch);
      return true;
    },
  };
}

export const defaultStickyBindingsStore = createStickyBindingsStore(getAdapter, { getAdapterSync });

function isTestRuntime() {
  return Boolean(
    process.env.VITEST ||
    process.env.NODE_TEST_CONTEXT ||
    process.env.NODE_ENV === "test",
  );
}

/**
 * Wire the live SQLite store into sessionManager and hydrate active sticky
 * bindings once per process (HMR-safe via global singleton).
 *
 * Skips auto-wiring in unit-test runtimes so tests never leak state into the
 * live DATA_DIR SQLite database unless they pass `{ force: true }` or attach
 * their own temp adapter via `setFingerprintPersistence`.
 */
export async function ensureStickyBindingsHydrated(options = {}) {
  if (!options.force && isTestRuntime()) {
    return { hydrated: 0, skipped: true };
  }
  const g = global.__stickyBindingsInit ??= { wired: false, initPromise: null };
  if (!g.wired) {
    g.wired = true;
    setFingerprintPersistence(defaultStickyBindingsStore);
    registerPreCloseHook(flushFingerprintBindingsSync);
  }
  if (!g.initPromise) {
    g.initPromise = hydrateFingerprintBindings()
      .then((res) => {
        if (res?.error) {
          console.warn(`[StickyBindings] hydration skipped: ${res.error?.message || res.error}`);
          g.initPromise = null;
        }
        return res;
      })
      .catch((e) => {
        console.warn(`[StickyBindings] hydration skipped: ${e?.message || e}`);
        g.initPromise = null;
        return { hydrated: 0, error: e };
      });
  }
  return g.initPromise;
}
