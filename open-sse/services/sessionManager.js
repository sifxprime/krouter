// sessionManager (0.5.29) — distilled from OmniRoute's sessionManager + sessionPool.
//
// Two distinct concepts:
//   1. SESSION ID — a stable fingerprint that identifies a "conversation"
//      based on (model, system prompt, tool list, first user message) +
//      provider + connection. Same conversation continuing from the same
//      account → same session id. Enables prompt caching on upstream and
//      sticky routing on our side. This is the high-value pure function.
//
//   2. SESSION POOL — in-memory state about active sessions (last used,
//      request count, connection bound). Used by the dashboard's "Active
//      sessions" view and by the API-key throttler to limit concurrent
//      sessions per key. Capped at MAX_SESSIONS (LRU eviction).
//
// Session pool state is in-memory and rebuilt within a few minutes of restart.
// Conversation sticky bindings (`fingerprintBindings`) stay in-memory on the hot
// path and can optionally persist to SQLite via `setFingerprintPersistence()` so
// active conversations keep their upstream prompt cache warm across restarts.

import { createHash } from "node:crypto";

const _sm = (globalThis.__krouterSessionManager ??= {
  sessions: new Map(), // sessionId -> { createdAt, lastActive, requestCount, connectionId, lastToolFinishAt? }
  activeSessionsByKey: new Map(), // apiKeyId -> Set<sessionId>
  fingerprintBindings: new Map(), // fingerprint -> { connectionId, lastUsed, useCount }
  persistenceStore: null,
  flushDebounceMs: 250,
  hydrated: false,
  hydratePromise: null,
  flushTimer: null,
  flushInFlight: null,
  shutdownHookRegistered: false,
  pendingUpserts: new Map(), // fingerprint -> { connectionId, lastUsed, useCount }
  pendingDeletes: new Set(), // fingerprint
  pendingPruneCutoffMs: null,
  pendingMaxEntries: null,
  preHydrationDeletes: new Set(), // fingerprint deleted before/during hydration
  cleanupTimer: null,
});

const sessions = _sm.sessions;
const activeSessionsByKey = _sm.activeSessionsByKey;
const fingerprintBindings = _sm.fingerprintBindings;

const MAX_SESSIONS = 200;
export const MAX_FINGERPRINT_BINDINGS = 2000;
export const SESSION_TTL_MS = 15 * 60 * 1000; // 15 min

// Optional persistence adapter for fingerprintBindings (fail-open, non-blocking).
// Adapter shape:
//   {
//     loadActive(cutoffMs, maxEntries) -> Promise<Array<{ fingerprint, connectionId, lastUsed, useCount }>>,
//     flushBatch({ upserts, deletes, pruneCutoffMs, maxEntries }) -> Promise<void>,
//     flushBatchSync?({ upserts, deletes, pruneCutoffMs, maxEntries }) -> boolean,
//   }
const _pendingUpserts = _sm.pendingUpserts;
const _pendingDeletes = _sm.pendingDeletes;
const _preHydrationDeletes = _sm.preHydrationDeletes;

function hasPendingPersistence() {
  return (
    _pendingUpserts.size > 0 ||
    _pendingDeletes.size > 0 ||
    _sm.pendingPruneCutoffMs !== null ||
    _sm.pendingMaxEntries !== null
  );
}

function takePendingBatch() {
  if (!hasPendingPersistence()) return null;
  const upserts = [];
  for (const [fingerprint, entry] of _pendingUpserts) {
    upserts.push({
      fingerprint,
      connectionId: entry.connectionId,
      lastUsed: entry.lastUsed,
      useCount: entry.useCount,
    });
  }
  const deletes = [..._pendingDeletes];
  const pruneCutoffMs = _sm.pendingPruneCutoffMs;
  const maxEntries = _sm.pendingMaxEntries;

  _pendingUpserts.clear();
  _pendingDeletes.clear();
  _sm.pendingPruneCutoffMs = null;
  _sm.pendingMaxEntries = null;

  return { upserts, deletes, pruneCutoffMs, maxEntries };
}

function requeuePendingBatch(batch) {
  if (!batch) return;
  for (const row of batch.upserts || []) {
    if (_pendingUpserts.has(row.fingerprint) || _pendingDeletes.has(row.fingerprint)) continue;
    _pendingUpserts.set(row.fingerprint, {
      connectionId: row.connectionId,
      lastUsed: row.lastUsed,
      useCount: row.useCount,
    });
  }
  for (const fp of batch.deletes || []) {
    if (_pendingUpserts.has(fp) || _pendingDeletes.has(fp)) continue;
    _pendingDeletes.add(fp);
  }
  if (Number.isFinite(batch.pruneCutoffMs)) {
    _sm.pendingPruneCutoffMs = _sm.pendingPruneCutoffMs === null
      ? batch.pruneCutoffMs
      : Math.max(_sm.pendingPruneCutoffMs, batch.pruneCutoffMs);
  }
  if (Number.isFinite(batch.maxEntries) && batch.maxEntries >= 0 && _sm.pendingMaxEntries === null) {
    _sm.pendingMaxEntries = batch.maxEntries;
  }

  // Bound pending queues so a permanently broken DB cannot leak memory
  if (_pendingUpserts.size > MAX_FINGERPRINT_BINDINGS) {
    const excess = _pendingUpserts.size - MAX_FINGERPRINT_BINDINGS;
    const byAge = [..._pendingUpserts.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (let i = 0; i < excess; i++) {
      _pendingUpserts.delete(byAge[i][0]);
    }
  }
  if (_pendingDeletes.size > MAX_FINGERPRINT_BINDINGS) {
    for (const fp of _pendingDeletes) {
      _pendingDeletes.delete(fp);
      if (_pendingDeletes.size <= MAX_FINGERPRINT_BINDINGS) break;
    }
  }
}

function scheduleFlush() {
  if (!_sm.persistenceStore) return;
  if (_sm.flushTimer) return;
  _sm.flushTimer = setTimeout(() => {
    _sm.flushTimer = null;
    flushFingerprintBindings().catch(() => { /* fail-open */ });
  }, _sm.flushDebounceMs);
  _sm.flushTimer.unref?.();
}

function queueUpsert(fingerprint, entry) {
  _preHydrationDeletes.delete(fingerprint);
  if (!_sm.persistenceStore) return;
  _pendingDeletes.delete(fingerprint);
  _pendingUpserts.set(fingerprint, {
    connectionId: entry.connectionId,
    lastUsed: entry.lastUsed,
    useCount: entry.useCount,
  });
  scheduleFlush();
}

function queueDelete(fingerprint) {
  if (!_sm.hydrated) {
    _preHydrationDeletes.add(fingerprint);
  }
  if (!_sm.persistenceStore) return;
  _pendingUpserts.delete(fingerprint);
  _pendingDeletes.add(fingerprint);
  scheduleFlush();
}

function queuePrune(cutoffMs, maxEntries) {
  if (!_sm.persistenceStore) return;
  if (Number.isFinite(cutoffMs)) {
    _sm.pendingPruneCutoffMs = _sm.pendingPruneCutoffMs === null
      ? cutoffMs
      : Math.max(_sm.pendingPruneCutoffMs, cutoffMs);
  }
  if (Number.isFinite(maxEntries) && maxEntries >= 0) {
    _sm.pendingMaxEntries = maxEntries;
  }
  scheduleFlush();
}

export function setFingerprintPersistence(store, options = {}) {
  if (_sm.flushTimer) {
    clearTimeout(_sm.flushTimer);
    _sm.flushTimer = null;
  }
  _sm.persistenceStore = store || null;
  _sm.hydrated = false;
  _sm.hydratePromise = null;
  if (Number.isFinite(options.flushDebounceMs) && options.flushDebounceMs >= 0) {
    _sm.flushDebounceMs = options.flushDebounceMs;
  } else if (!store) {
    _sm.flushDebounceMs = 250;
  }
  if (_sm.persistenceStore && !_sm.shutdownHookRegistered && typeof process !== "undefined" && typeof process.on === "function") {
    _sm.shutdownHookRegistered = true;
    process.on("beforeExit", () => {
      flushFingerprintBindingsSync();
    });
  }
}

export async function flushFingerprintBindings() {
  if (_sm.flushTimer) {
    clearTimeout(_sm.flushTimer);
    _sm.flushTimer = null;
  }
  if (_sm.hydratePromise) {
    try { await _sm.hydratePromise; } catch { /* fail-open */ }
  }
  if (!_sm.persistenceStore || typeof _sm.persistenceStore.flushBatch !== "function") {
    return { flushed: false, upserts: 0, deletes: 0 };
  }
  if (_sm.flushInFlight) {
    await _sm.flushInFlight;
    if (!hasPendingPersistence()) {
      return { flushed: false, upserts: 0, deletes: 0 };
    }
  }

  let totalUpserts = 0;
  let totalDeletes = 0;
  let flushedAny = false;

  const runLoop = async () => {
    while (_sm.persistenceStore && typeof _sm.persistenceStore.flushBatch === "function") {
      const batch = takePendingBatch();
      if (!batch) break;
      try {
        await _sm.persistenceStore.flushBatch(batch);
        flushedAny = true;
        totalUpserts += batch.upserts.length;
        totalDeletes += batch.deletes.length;
      } catch {
        // Fail-open: re-queue failed mutations without overwriting newer writes
        requeuePendingBatch(batch);
        break;
      }
    }
  };

  _sm.flushInFlight = runLoop();
  try {
    await _sm.flushInFlight;
  } finally {
    _sm.flushInFlight = null;
  }
  return { flushed: flushedAny, upserts: totalUpserts, deletes: totalDeletes };
}

export function flushFingerprintBindingsSync() {
  if (_sm.flushTimer) {
    clearTimeout(_sm.flushTimer);
    _sm.flushTimer = null;
  }
  if (!_sm.persistenceStore || typeof _sm.persistenceStore.flushBatchSync !== "function") {
    return false;
  }
  const batch = takePendingBatch();
  if (!batch) return false;
  try {
    const ok = Boolean(_sm.persistenceStore.flushBatchSync(batch));
    if (!ok) {
      requeuePendingBatch(batch);
    }
    return ok;
  } catch {
    // Fail-open on shutdown: re-queue failed mutations so a subsequent flush can retry
    requeuePendingBatch(batch);
    return false;
  }
}

export async function hydrateFingerprintBindings(now = Date.now(), options = {}) {
  const store = _sm.persistenceStore;
  if (!store || typeof store.loadActive !== "function") {
    return { hydrated: 0, skipped: true };
  }
  if (_sm.hydrated && !options.force) {
    return { hydrated: 0, alreadyHydrated: true };
  }
  if (_sm.hydratePromise && !options.force) {
    return _sm.hydratePromise;
  }

  const doHydrate = async () => {
    const cutoffMs = now - SESSION_TTL_MS;
    let rows;
    try {
      rows = await store.loadActive(cutoffMs, MAX_FINGERPRINT_BINDINGS);
    } catch (err) {
      return { hydrated: 0, error: err };
    }

    let hydrated = 0;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row.fingerprint !== "string" || !row.fingerprint) continue;
        if (typeof row.connectionId !== "string" || !row.connectionId) continue;
        const lastUsed = Number(row.lastUsed);
        if (!Number.isFinite(lastUsed) || now - lastUsed > SESSION_TTL_MS) continue;
        if (_preHydrationDeletes.has(row.fingerprint) || _pendingDeletes.has(row.fingerprint)) {
          queueDelete(row.fingerprint);
          continue;
        }

        const useCount = Number.isFinite(Number(row.useCount)) && Number(row.useCount) >= 1
          ? Math.floor(Number(row.useCount))
          : 1;
        // Live in-memory mutations during async hydration take precedence over stale DB rows
        if (fingerprintBindings.has(row.fingerprint)) continue;

        fingerprintBindings.set(row.fingerprint, {
          connectionId: row.connectionId,
          lastUsed,
          useCount,
        });
        hydrated++;
      }
    }

    // Respect MAX_FINGERPRINT_BINDINGS if in-memory + hydrated exceeded cap
    if (fingerprintBindings.size > MAX_FINGERPRINT_BINDINGS) {
      const excess = fingerprintBindings.size - MAX_FINGERPRINT_BINDINGS;
      const byAge = [...fingerprintBindings.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (let i = 0; i < excess; i++) {
        const evictedFp = byAge[i][0];
        fingerprintBindings.delete(evictedFp);
        queueDelete(evictedFp);
      }
      queuePrune(cutoffMs, MAX_FINGERPRINT_BINDINGS);
    }

    _sm.hydrated = true;
    _preHydrationDeletes.clear();
    return { hydrated };
  };

  const promise = doHydrate();
  _sm.hydratePromise = promise;
  try {
    return await promise;
  } finally {
    if (_sm.hydratePromise === promise) _sm.hydratePromise = null;
  }
}

// Clear in-memory sticky bindings and pending write buffers without wiping
// persisted SQLite rows. Useful for simulating a process restart in tests.
export function resetFingerprintBindings() {
  if (_sm.flushTimer) {
    clearTimeout(_sm.flushTimer);
    _sm.flushTimer = null;
  }
  fingerprintBindings.clear();
  _pendingUpserts.clear();
  _pendingDeletes.clear();
  _preHydrationDeletes.clear();
  _sm.pendingPruneCutoffMs = null;
  _sm.pendingMaxEntries = null;
  _sm.hydrated = false;
  _sm.hydratePromise = null;
}

// Sweep expired conversation fingerprint bindings and enforce an LRU cap so
// unique one-shot requests cannot accumulate unboundedly in RAM.
export function sweepFingerprintBindings(now = Date.now(), maxEntries = MAX_FINGERPRINT_BINDINGS) {
  let evicted = 0;
  for (const [fp, entry] of fingerprintBindings) {
    if (now - entry.lastUsed > SESSION_TTL_MS) {
      fingerprintBindings.delete(fp);
      queueDelete(fp);
      evicted++;
    }
  }
  const cap = Number.isFinite(maxEntries) && maxEntries >= 0 ? maxEntries : MAX_FINGERPRINT_BINDINGS;
  if (fingerprintBindings.size > cap) {
    const excess = fingerprintBindings.size - cap;
    const byAge = [...fingerprintBindings.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (let i = 0; i < excess; i++) {
      fingerprintBindings.delete(byAge[i][0]);
      queueDelete(byAge[i][0]);
      evicted++;
    }
  }
  queuePrune(now - SESSION_TTL_MS, cap);
  return evicted;
}

// Background cleanup of expired sessions + LRU cap. Safe under unref so
// the process can exit normally if everything else is idle.
if (!_sm.cleanupTimer) {
  _sm.cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of sessions) {
      if (now - entry.lastActive > SESSION_TTL_MS) {
        sessions.delete(key);
        for (const set of activeSessionsByKey.values()) set.delete(key);
      }
    }
    while (sessions.size > MAX_SESSIONS) {
      let oldest = null;
      let oldestTime = Infinity;
      for (const [k, v] of sessions) {
        if (v.lastActive < oldestTime) { oldestTime = v.lastActive; oldest = k; }
      }
      if (!oldest) break;
      sessions.delete(oldest);
      for (const set of activeSessionsByKey.values()) set.delete(oldest);
    }
    sweepFingerprintBindings(now);
  }, 60_000);
  _sm.cleanupTimer.unref?.();
}

// Build a deterministic descriptor for a non-text content part (Gemini/Antigravity
// inlineData/fileData/functionCall/functionResponse, Claude image/document/tool,
// OpenAI image_url/input_image). Used as a fallback when a user turn contains no
// plain text so multimodal-only sessions never collapse to an empty string and
// collide on the same conversation fingerprint.
function describeNonTextPart(part) {
  if (!part || typeof part !== "object" || part.thought) return "";
  const inline = part.inlineData || part.inline_data;
  if (inline && typeof inline === "object") {
    const mime = inline.mimeType || inline.mime_type || "application/octet-stream";
    const data = typeof inline.data === "string" ? inline.data : "";
    const digest = createHash("sha256").update(data).digest("hex").slice(0, 16);
    return `inlineData:${mime}:${data.length}:${digest}`;
  }
  const file = part.fileData || part.file_data;
  if (file && typeof file === "object") {
    const mime = file.mimeType || file.mime_type || "";
    const uri = file.fileUri || file.file_uri || "";
    return `fileData:${mime}:${uri}`;
  }
  const fnCall = part.functionCall || part.function_call;
  if (fnCall && typeof fnCall === "object") {
    const name = fnCall.name || "";
    const argsDigest = createHash("sha256").update(JSON.stringify(fnCall.args ?? {})).digest("hex").slice(0, 16);
    return `functionCall:${name}:${argsDigest}`;
  }
  const fnResp = part.functionResponse || part.function_response;
  if (fnResp && typeof fnResp === "object") {
    const name = fnResp.name || "";
    const respDigest = createHash("sha256").update(JSON.stringify(fnResp.response ?? {})).digest("hex").slice(0, 16);
    return `functionResponse:${name}:${respDigest}`;
  }
  if (part.type === "image" || part.type === "document") {
    const src = part.source && typeof part.source === "object" ? part.source : {};
    const mime = src.media_type || src.mime_type || "";
    const raw = typeof src.data === "string"
      ? src.data
      : (typeof src.url === "string" ? src.url : JSON.stringify(src));
    const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
    return `${part.type}:${mime}:${raw.length}:${digest}`;
  }
  if (part.type === "image_url" || part.type === "input_image") {
    const url = typeof part.image_url === "string" ? part.image_url : (part.image_url?.url || "");
    const digest = createHash("sha256").update(String(url)).digest("hex").slice(0, 16);
    return `${part.type}:${url.length}:${digest}`;
  }
  if (part.type === "tool_use" || part.type === "tool_result") {
    const digest = createHash("sha256").update(JSON.stringify(part)).digest("hex").slice(0, 16);
    return `${part.type}:${part.name || part.tool_use_id || ""}:${digest}`;
  }
  if (typeof part.text === "string") return "";
  const fallbackDigest = createHash("sha256").update(JSON.stringify(part)).digest("hex").slice(0, 16);
  return `part:${fallbackDigest}`;
}

function extractFirstUserContent(firstUser) {
  if (typeof firstUser.content === "string") return firstUser.content;
  if (Array.isArray(firstUser.content)) {
    const text = firstUser.content.map(p => (typeof p?.text === "string" ? p.text : "")).join("");
    if (text.trim().length > 0) return text;
    const nonText = firstUser.content.map(describeNonTextPart).filter(Boolean).join("|");
    return nonText || text;
  }
  if (Array.isArray(firstUser.parts)) {
    const text = firstUser.parts.map(p => (!p?.thought && typeof p?.text === "string" ? p.text : "")).join("");
    if (text.trim().length > 0) return text;
    const nonText = firstUser.parts.map(describeNonTextPart).filter(Boolean).join("|");
    return nonText || text;
  }
  return "";
}

// Derive a deterministic session id from request body + (provider, connectionId).
// Same input → same id (sticky session for the same conversation). Pure.
export function generateSessionId(body, options = {}) {
  if (!body || typeof body !== "object") return null;
  const parts = [];

  // Antigravity / Cloud Code wraps the Gemini GenerateContent payload under
  // body.request; raw Gemini puts systemInstruction/tools/contents at top level.
  const req = (body.request && typeof body.request === "object") ? body.request : body;

  // Model
  if (typeof body.model === "string") parts.push(`m:${body.model}`);

  // System prompt (Claude has body.system; OpenAI puts it in messages[0];
  // Gemini/Antigravity uses systemInstruction)
  if (typeof body.system === "string") {
    parts.push(`s:${body.system.slice(0, 200)}`);
  } else if (Array.isArray(body.system)) {
    parts.push(`s:${JSON.stringify(body.system).slice(0, 200)}`);
  } else if (typeof req.systemInstruction === "string") {
    parts.push(`s:${req.systemInstruction.slice(0, 200)}`);
  } else if (req.systemInstruction && typeof req.systemInstruction === "object") {
    const sysText = Array.isArray(req.systemInstruction.parts)
      ? req.systemInstruction.parts.map(p => (typeof p?.text === "string" ? p.text : "")).join("")
      : JSON.stringify(req.systemInstruction);
    if (sysText) parts.push(`s:${sysText.slice(0, 200)}`);
  }

  // Tools (just names, sorted, so order doesn't matter; supports OpenAI/Claude
  // and Gemini/Antigravity functionDeclarations)
  const rawTools = Array.isArray(body.tools) ? body.tools
    : Array.isArray(req.tools) ? req.tools
    : [];
  if (rawTools.length > 0) {
    const names = [];
    for (const t of rawTools) {
      const direct = t?.name || t?.function?.name;
      if (direct) names.push(direct);
      if (Array.isArray(t?.functionDeclarations)) {
        for (const decl of t.functionDeclarations) {
          if (decl?.name) names.push(decl.name);
        }
      }
    }
    if (names.length > 0) {
      names.sort();
      parts.push(`t:${names.join(",")}`);
    }
  }

  // First user message (defines the conversation start)
  const messages = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : Array.isArray(req.contents) ? req.contents
    : [];
  const firstUser = messages.find(m => m?.role === "user");
  if (firstUser) {
    const content = extractFirstUserContent(firstUser);
    // Hash the full first user message when longer than 500 chars so
    // conversations sharing a long boilerplate instruction prefix (e.g. IDE/ACP
    // instructions >9KB) still get distinct fingerprints instead of colliding.
    if (content.length <= 500) {
      parts.push(`u:${content}`);
    } else {
      parts.push(`u:sha256:${createHash("sha256").update(content).digest("hex")}`);
    }
  }

  // Provider + connection scope
  if (options.provider) parts.push(`p:${options.provider}`);
  if (options.connectionId) parts.push(`c:${options.connectionId}`);

  if (parts.length === 0) return null;
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

// Touch a session as recently active. Idempotent. Also registers the
// (apiKey, session) link for per-key concurrency tracking.
export function touchSession(sessionId, connectionId = null, apiKeyId = null) {
  if (!sessionId) return;
  const now = Date.now();
  let entry = sessions.get(sessionId);
  if (!entry) {
    entry = { createdAt: now, lastActive: now, requestCount: 0, connectionId };
    sessions.set(sessionId, entry);
  } else {
    entry.lastActive = now;
    if (connectionId && !entry.connectionId) entry.connectionId = connectionId;
  }
  entry.requestCount++;
  if (apiKeyId) {
    let set = activeSessionsByKey.get(apiKeyId);
    if (!set) { set = new Set(); activeSessionsByKey.set(apiKeyId, set); }
    set.add(sessionId);
  }
}

// Mark a tool call as finishing — used by latency tracker to know when the
// next request from this session is a tool-result follow-up.
export function markToolFinish(sessionId) {
  if (!sessionId) return;
  const entry = sessions.get(sessionId);
  if (entry) entry.lastToolFinishAt = Date.now();
}

// Consume + clear the tool-finish timestamp (one-shot read).
export function consumeToolFinishTime(sessionId) {
  if (!sessionId) return null;
  const entry = sessions.get(sessionId);
  if (!entry || !entry.lastToolFinishAt) return null;
  const t = entry.lastToolFinishAt;
  entry.lastToolFinishAt = undefined;
  return t;
}

export function getSessionInfo(sessionId) {
  if (!sessionId) return null;
  const entry = sessions.get(sessionId);
  return entry ? { ...entry } : null;
}

export function getSessionConnection(sessionId) {
  return getSessionInfo(sessionId)?.connectionId || null;
}

// 0.5.32 — Cross-account conversation stickiness
// ----------------------------------------------
// generateSessionId() bakes connectionId INTO the hash, which means switching
// accounts mid-conversation produces a fresh sessionId — defeating the whole
// point of sticky routing across account rotation. We need a separate
// account-AGNOSTIC fingerprint so the auth picker can ask "which account did
// this conversation use last time?" BEFORE picking the next one.
//
// Bound entries expire on the same SESSION_TTL_MS clock as the session pool
// and are periodically swept + LRU-capped by _cleanupTimer.

// Same shape inputs as generateSessionId, but never includes connectionId in
// the hash so multi-account conversations get a single stable fingerprint.
export function generateConversationFingerprint(body, options = {}) {
  if (!body || typeof body !== "object") return null;
  // Reuse generateSessionId's hashing but drop the connectionId from options.
  return generateSessionId(body, { provider: options.provider });
}

// Record which account handled this conversation. Called after a successful
// upstream response so we only bind to accounts that actually worked.
// Increments useCount while the conversation stays on the same connectionId
// (resetting to 1 when expired or switched to a different account) so
// round-robin stickyRoundRobinLimit can be enforced per conversation.
export function bindConversationConnection(fingerprint, connectionId) {
  if (!fingerprint || !connectionId) return;
  const now = Date.now();
  const existing = fingerprintBindings.get(fingerprint);
  if (
    existing &&
    existing.connectionId === connectionId &&
    now - existing.lastUsed <= SESSION_TTL_MS
  ) {
    existing.lastUsed = now;
    existing.useCount = (existing.useCount || 1) + 1;
    queueUpsert(fingerprint, existing);
    return;
  }
  const entry = { connectionId, lastUsed: now, useCount: 1 };
  fingerprintBindings.set(fingerprint, entry);
  queueUpsert(fingerprint, entry);
}

// Lookup the previously-bound account for this conversation, or null if
// either the fingerprint has no binding, the binding has expired, or the
// optional maxUses sticky limit has been reached (triggering rotation).
// Passing maxUses <= 0 or omitting options means unlimited until SESSION_TTL_MS.
export function getStickyConnection(fingerprint, options = {}) {
  if (!fingerprint) return null;
  const entry = fingerprintBindings.get(fingerprint);
  if (!entry) return null;
  const now = Date.now();
  if (now - entry.lastUsed > SESSION_TTL_MS) {
    fingerprintBindings.delete(fingerprint);
    queueDelete(fingerprint);
    return null;
  }
  const maxUses = Number(options?.maxUses);
  if (Number.isFinite(maxUses) && maxUses > 0 && (entry.useCount || 1) >= maxUses) {
    fingerprintBindings.delete(fingerprint);
    queueDelete(fingerprint);
    return null;
  }
  // Touch the binding so an active conversation keeps its account
  entry.lastUsed = now;
  queueUpsert(fingerprint, entry);
  return entry.connectionId;
}

export function getStickyBindingInfo(fingerprint) {
  if (!fingerprint) return null;
  const entry = fingerprintBindings.get(fingerprint);
  if (!entry) return null;
  if (Date.now() - entry.lastUsed > SESSION_TTL_MS) {
    fingerprintBindings.delete(fingerprint);
    queueDelete(fingerprint);
    return null;
  }
  return { ...entry };
}

export function clearStickyConnection(fingerprint) {
  if (!fingerprint) return;
  fingerprintBindings.delete(fingerprint);
  queueDelete(fingerprint);
}

export function getStickyBindingCount() {
  return fingerprintBindings.size;
}

export function getActiveSessionCount() {
  return sessions.size;
}

export function getActiveSessions() {
  const now = Date.now();
  const result = [];
  for (const [id, entry] of sessions) {
    if (now - entry.lastActive <= SESSION_TTL_MS) {
      result.push({ sessionId: id, ...entry, ageMs: now - entry.createdAt });
    }
  }
  return result;
}

export function clearSessions() {
  sessions.clear();
  activeSessionsByKey.clear();
}

export function getActiveSessionCountForKey(apiKeyId) {
  return activeSessionsByKey.get(apiKeyId)?.size || 0;
}

export function getAllActiveSessionCountsByKey() {
  const out = {};
  for (const [k, set] of activeSessionsByKey) out[k] = set.size;
  return out;
}

export function registerKeySession(apiKeyId, sessionId) {
  if (!apiKeyId || !sessionId) return;
  let set = activeSessionsByKey.get(apiKeyId);
  if (!set) { set = new Set(); activeSessionsByKey.set(apiKeyId, set); }
  set.add(sessionId);
}

export function isSessionRegisteredForKey(apiKeyId, sessionId) {
  return activeSessionsByKey.get(apiKeyId)?.has(sessionId) || false;
}

export function unregisterKeySession(apiKeyId, sessionId) {
  const set = activeSessionsByKey.get(apiKeyId);
  if (!set) return;
  set.delete(sessionId);
  if (set.size === 0) activeSessionsByKey.delete(apiKeyId);
}
