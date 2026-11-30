import { getProviderConnections, validateApiKey, updateProviderConnection, updateProviderConnectionAtomic, getSettings } from "@/lib/localDb";
import { getCachedConnections, lockAccountInMemory } from "@/shared/services/healthCache.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil } from "open-sse/services/accountFallback.js";
import { ensureQuotaCache, isAccountAboveThreshold, isModelFamilyServedByAccount, isModelServedByAccount, warmQuotaCache, invalidateQuotaCache, recordQuotaCacheHit } from "open-sse/services/quotaPreflight.js";
import { selectAccount, getRoundRobinState } from "open-sse/services/accountSelector.js";
import { getEffectiveFallbackStrategy } from "open-sse/config/providerStrategy.js";
import { scoreOf } from "@/shared/services/connectionHealth";
import { MAX_QUOTA_RESET_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { resolveProviderId, FREE_PROVIDERS, ANTHROPIC_COMPATIBLE_PREFIX } from "@/shared/constants/providers.js";
import * as log from "../utils/logger.js";

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

// 0.5.122 (upstream 3292dfc1) — GitHub Copilot's "additional usage limit" 402 is a
// MONTHLY premium-request cap, not a per-model rate limit. Hold the whole account
// until 00:00 UTC on the 1st of next month instead of the 2-min model cooldown. Other
// GitHub 402s keep the model-scoped cooldown. Additive to the 0.5.119 resetsAtMs
// parking, which is 6h-capped and never covers a month-long hold.
const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";
export function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

// 0.5.164 — Anthropic spend limits are monthly holds, not rate limits. The tier
// cap answers 429 rate_limit_error + details.error_code "enforced_spend_limit_reached"
// with NO retry-after; a limit the user set answers 400 "You have reached your
// specified (workspace) API usage limits". Both name the date access returns and
// fail until then, so the generic 429 backoff (<=5 min) / 30s default re-tried the
// dead account all month. Hold the WHOLE account until that date, else 00:00 UTC on
// the 1st of next month (the documented reset). Checked before resetsAtMs: the cap
// 429 may still carry anthropic-ratelimit-*-reset headers seconds away. A successful
// Test connection clears the hold early (e.g. after the limit is raised).
// https://platform.claude.com/docs/en/api/rate-limits#reaching-your-spend-cap
const ANTHROPIC_SPEND_CAP = /enforced_spend_limit_reached|you have reached your api usage limits/i;
const ANTHROPIC_USER_SPEND_LIMIT = /you have reached your specified (?:workspace )?api usage limits/i;
const ANTHROPIC_REGAIN_ACCESS = /regain access on (\d{4})-(\d{2})-(\d{2})(?:\s+at\s+(\d{2}):(\d{2})\s*UTC)?/i;
const MAX_SPEND_LIMIT_HOLD_MS = 32 * 24 * 60 * 60 * 1000; // a monthly reset is never further out

function isAnthropicProvider(provider) {
  const id = String(resolveProviderId(provider) || "");
  return id === "anthropic" || id === "claude" || id.startsWith(ANTHROPIC_COMPATIBLE_PREFIX);
}

// Date from "You will regain access on 2026-11-01 at 00:00 UTC", or null when it
// is missing or not a real calendar date/time.
function parseRegainAccessMs(text) {
  const m = text.match(ANTHROPIC_REGAIN_ACCESS);
  if (!m) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4] || 0, m[5] || 0].map(Number);
  if (h > 23 || mi > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(ms);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d ? ms : null;
}

/**
 * @returns {{resetAtMs: number, reason: string}|null} null = not a spend limit
 *   (or its date already passed), so ordinary error handling applies.
 */
export function anthropicSpendLimitHold(status, errorText, provider, now = Date.now()) {
  if (!provider || !isAnthropicProvider(provider)) return null;
  const text = String(errorText || "");
  const code = Number(status);
  const isCap = code === 429 && ANTHROPIC_SPEND_CAP.test(text);
  if (!isCap && !(code === 400 && ANTHROPIC_USER_SPEND_LIMIT.test(text))) return null;

  let resetAtMs = parseRegainAccessMs(text);
  if (resetAtMs !== null && resetAtMs <= now) return null; // access is already due back
  if (resetAtMs === null || resetAtMs - now > MAX_SPEND_LIMIT_HOLD_MS) {
    const d = new Date(now);
    resetAtMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  const until = `${new Date(resetAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const reason = isCap
    ? `Anthropic monthly spend cap reached — paused until ${until} (raise the cap in Claude Console, then Test connection)`
    : `Anthropic spend limit you set was reached — paused until ${until} (raise it in Claude Console, then Test connection)`;
  return { resetAtMs, reason };
}

// 0.5.164 — OpenRouter's free-model DAILY cap ("Rate limit exceeded: free-models-per-day",
// limit_source "openrouter_free_tier_daily") is per account per UTC day, shared by
// every ":free" model. It fell into the TPM downgrade below (no OpenRouter quota
// fetcher, so "daily quota healthy" fails open) and was re-tried every ~90s until
// midnight. Hold THAT model until metadata.headers X-RateLimit-Reset (epoch ms in
// the body), else the next 00:00 UTC. Per-model only: paid models on the same key
// still work. The per-minute cap ("free-models-per-min") keeps the TPM path.
// https://openrouter.ai/docs/api/reference/limits#rate-limits
const OPENROUTER_FREE_DAILY_CAP = /free-models-per-day|openrouter_free_tier_daily/i;
const OPENROUTER_RESET = /x-ratelimit-reset["']?\s*:\s*["']?(\d{13}|\d{10})(?!\d)/i;
const MAX_FREE_DAILY_HOLD_MS = 25 * 60 * 60 * 1000; // a UTC-day reset is never further out
const PAST_RESET_RETRY_MS = 60 * 1000; // a reset already passed = the day rolled over (clock skew)
// Accounts with 10+ credits get "free-models-per-day-high-balance" (1000/day); credits cannot raise it.
const OPENROUTER_HIGH_BALANCE = /free-models-per-day-high-balance/i;

/**
 * @returns {{resetAtMs: number, reason: string}|null} null = not the daily cap,
 *   so ordinary error handling applies.
 */
export function openrouterFreeDailyCapHold(status, errorText, provider, now = Date.now()) {
  if (!provider || resolveProviderId(provider) !== "openrouter" || Number(status) !== 429) return null;
  const text = String(errorText || "");
  if (!OPENROUTER_FREE_DAILY_CAP.test(text)) return null;

  const m = text.match(OPENROUTER_RESET);
  let resetAtMs = m ? Number(m[1]) * (m[1].length === 10 ? 1000 : 1) : null;
  if (resetAtMs !== null && resetAtMs <= now) resetAtMs = now + PAST_RESET_RETRY_MS;
  if (resetAtMs === null || resetAtMs - now > MAX_FREE_DAILY_HOLD_MS) {
    const d = new Date(now);
    resetAtMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  }
  const until = `${new Date(resetAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return {
    resetAtMs,
    reason: `OpenRouter free-model daily limit reached — this model paused until ${until} (paid models still work; ${
      OPENROUTER_HIGH_BALANCE.test(text) ? "the 1,000-a-day free limit cannot be raised" : "10 credits raise it to 1,000 a day"})`,
  };
}

/**
 * 0.5.119 — Pure reason-derivation for the "nothing selectable" failure path.
 * Given the FULL active account list (including the locked/banned accounts the
 * normal picker filter removes), decide what to tell the caller instead of a
 * bare null → the unhelpful "No active credentials" 503:
 *   - all rate-limited  → { allRateLimited, retryAfter, retryAfterHuman, ... }
 *                         so the client shows "retry in Xm" and can back off
 *   - all banned        → allRateLimited with a re-verify hint (403)
 *   - genuinely none    → null (the real "add an account" case)
 * Pure (no I/O) so it is unit-testable with synthetic connections.
 * @returns {{allRateLimited:true, retryAfter, retryAfterHuman, lastError, lastErrorCode}|null}
 */
export function deriveUnavailableResult(allConns, provider, model) {
  if (!Array.isArray(allConns) || allConns.length === 0) return null;
  const lockedConns = allConns.filter(c => isModelLockActive(c, model));
  const earliest = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean).sort()[0] || null;
  if (earliest) {
    const earliestConn = lockedConns[0];
    return {
      allRateLimited: true,
      retryAfter: earliest,
      retryAfterHuman: formatRetryAfter(earliest),
      lastError: earliestConn?.lastError || null,
      lastErrorCode: earliestConn?.errorCode || null,
    };
  }
  if (allConns.some(c => c.isPermanentlyBanned)) {
    return {
      allRateLimited: true,
      retryAfter: null,
      retryAfterHuman: null,
      lastError: `All ${provider} accounts need re-verification — re-auth in the dashboard or add a fresh account.`,
      lastErrorCode: 403,
    };
  }
  return null;
}

/**
 * I/O wrapper around deriveUnavailableResult — fetches the full active list
 * (bypassing the lock/ban filter) on the failure path only. Skipped for
 * bypassModelLock (Test-connection), which wants the raw null.
 */
async function buildUnavailableResult(providerId, provider, excludeSet, model, bypassModelLock) {
  if (bypassModelLock) return null;
  const allConns = await getCachedConnections(providerId, excludeSet, null, true);
  const result = deriveUnavailableResult(allConns, provider, model);
  if (!result) {
    log.warn("AUTH", `No credentials for ${provider}`);
  } else if (result.retryAfter) {
    log.warn("AUTH", `${provider} | all ${allConns.length} accounts rate-limited (${result.retryAfterHuman}) | lastError=${(result.lastError || "").slice(0, 50)}`);
  } else {
    log.warn("AUTH", `${provider} | all ${allConns.length} accounts unavailable (banned — need re-verification)`);
  }
  return result;
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: override.proxyPoolId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          // 0.5.166 — chatCore reads this to enforce a strict pool on chat requests (upstream cfd8c618).
          strictProxy: resolvedProxy.strictProxy === true,
        },
      };
    }

    // 0.5.75 — Read from Zenith in-memory LRU cache (RAM) instead of SQLite DB.
    // The previous `await getProviderConnections()` call forced a disk read on
    // every chat request and every fallback iteration. When a user had 6 accounts
    // and 5 were dead, the loop hit the disk 6 times in a row, adding 50ms+ of
    // latency. The RAM cache fetches the state instantly.
    const connections = await getCachedConnections(providerId, excludeSet, options.bypassModelLock ? null : model, options.bypassModelLock);

    log.debug("AUTH", `${provider} | total active: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      // All accounts are locked/banned (or none exist). Surface WHY + a
      // retry-after instead of a bare "No active credentials" 503.
      return await buildUnavailableResult(providerId, provider, excludeSet, model, options.bypassModelLock);
    }

    // Warm the quota cache for all this provider's connections so the
    // synchronous threshold check below has fresh data on subsequent requests.
    // Fire-and-forget — first request after restart still proceeds without
    // gating (we fail open when cache is cold).
    warmQuotaCache(connections);
    await ensureQuotaCache(connections);

    // Filter out model-locked and excluded connections.
    // bypassModelLock=true is used by "Test Connection" flows — we want to actually
    // call upstream to discover the current state of a model, not show cached locks.
    // Quota preflight (0.5.27): also skip connections whose remaining quota for
    // this model is at or below the threshold. Pure cache-lookup, no I/O.
    const quotaSkipped = [];
    // 0.5.166 — a Codex connection whose enabledModels leave the model out cannot
    // serve it (its ChatGPT plan rejects the model with a 400), so skip it
    // (upstream 9f41ee75). requestedModel lets a caller pass a marked id.
    const requestedModel = options?.requestedModel || model;
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      const enabledModels = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && requestedModel && Array.isArray(enabledModels) && enabledModels.length > 0
        && !enabledModels.includes(requestedModel)) return false;
      // Note: isModelLockActive check was moved inside getCachedConnections
      if (!options.bypassModelLock && model && !isAccountAboveThreshold(c.provider, c.id, model)) {
        quotaSkipped.push(c.id);
        return false;
      }
      return true;
    });
    // Skip accounts whose plan does not serve the model (learned from each account's
    // own model list). Exact match first; otherwise "serves any enabled model of the
    // same family", because Google serves some ids it never lists.
    // If NO account in the whole pool (ignoring locks and the retry exclude list)
    // serves the model, keep everyone and let upstream answer. If some account does
    // serve it, never route to one that does not: a busy or locked serving account
    // must surface as "unavailable, retry later", not as a 404 from the wrong plan.
    if (model) {
      const servesModel = c => isModelServedByAccount(c.provider, c.id, requestedModel);
      const servesFamily = c => isModelFamilyServedByAccount(c.provider, c.id, requestedModel);
      const pool = await getCachedConnections(providerId, new Set(), null, true);
      const pickServing = list => {
        const exact = list.filter(servesModel);
        return exact.length > 0 ? exact : list.filter(servesFamily);
      };
      if (pickServing(pool).length > 0) {
        const serving = pickServing(availableConnections);
        if (serving.length < availableConnections.length) {
          log.debug("AUTH", `${provider} | skipped ${availableConnections.length - serving.length} account(s) whose plan does not serve ${requestedModel}`);
          availableConnections.splice(0, availableConnections.length, ...serving);
        }
      }
    }
    if (quotaSkipped.length > 0) {
      log.debug("AUTH", `${provider} | quota-preflight skipped ${quotaSkipped.length} (below threshold): ${quotaSkipped.map(id => id.slice(0,8)).join(",")}`);
    }

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        // 0.5.41 — distinguish per-model lock from account-wide lock. The
        // previous formatter always said "modelLocked(<model>)" which made
        // it look like only one model was locked when in reality the WHOLE
        // account was verify-locked or monthly-quota-locked.
        const allLocked = !!c.modelLock___all && new Date(c.modelLock___all).getTime() > Date.now();
        const lockLabel = locked
          ? (allLocked ? `ACCOUNT-LOCKED until ${lockUntil}` : `modelLocked(${model}) until ${lockUntil}`)
          : "";
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${lockLabel}`);
      }
    });

    if (availableConnections.length === 0) {
      // Everything that passed the lock/ban filter was quota-preflight-skipped.
      // Re-derive the reason from the FULL list (getCachedConnections already
      // dropped the locked accounts, so the old in-place filter here always saw
      // an empty set and could never surface a retry-after — 0.5.119 fix).
      return await buildUnavailableResult(providerId, provider, excludeSet, model, options.bypassModelLock);
    }

    const settings = await getSettings();
    // Per-provider explicit override > per-provider smart default (e.g.
    // antigravity→round-robin to dodge its per-minute limit) > global > fill-first.
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = getEffectiveFallbackStrategy(settings, providerId);

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // 0.5.75 — Unified Strategy Routing
      // Delegates all other strategies (fill-first, p2c, random, zenith) to
      // the central accountSelector.js engine. The default 'fill-first' is now
      // upgraded to 'zenith' inside selectAccount(), applying latency + quota
      // scoring to pick the absolute healthiest account.
      const { account } = selectAccount(availableConnections, strategy, getRoundRobinState(providerId), model);
      connection = account;
      if (connection) {
        // We only write lastUsedAt asynchronously here since it's just for stats
        // and doesn't affect the critical path.
        updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1,
        }).catch(() => {});
      }
    }

    // 0.5.33 — record hot-path read so the background quota daemon knows
    // this account is in active use and deserves periodic refresh.
    recordQuotaCacheHit(connection.provider, connection.id);

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
          // 0.5.166 — chatCore reads this to enforce a strict pool on chat requests (upstream cfd8c618).
          strictProxy: resolvedProxy.strictProxy === true,
      },
      connectionId: connection.id,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
// Extract a Google verification URL from a 403 "Verify your account" response
// body. When set on the connection's lastError, the dashboard surfaces it as
// a clickable badge so the user knows EXACTLY which URL to click to fix the
// account (instead of staring at "Verify your account to continue." with no
// link). Best-effort regex — degrades to null on parse failure.
function extractVerificationUrl(errorText) {
  if (typeof errorText !== "string" || !errorText.includes("accounts.google.com")) return null;
  const match = errorText.match(/https:\/\/accounts\.google\.com\/signin\/continue\?[^\s"'\\)]+/);
  return match ? match[0] : null;
}

export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 100) : "Provider error";
  const verifyUrl = extractVerificationUrl(typeof errorText === "string" ? errorText : "");

  // Captured by the atomic compute callback so we can return them to the caller.
  let outcome = { shouldFallback: false, cooldownMs: 0 };
  let lockKey = null;
  let connName = connectionId.slice(0, 8);

  const merged = await updateProviderConnectionAtomic(connectionId, (existing) => {
    // Read backoffLevel inside the transaction — fixes the read-modify-write race
    // where two concurrent failures both read level N and both wrote level N+1.
    const backoffLevel = existing?.backoffLevel || 0;
    connName = existing?.displayName || existing?.name || existing?.email || connName;

    let shouldFallback, cooldownMs, newBackoffLevel, accountLock, permanent;
    // 0.5.122 — GitHub monthly premium-request exhaustion: hold the WHOLE account
    // (modelLock___all) until next UTC month, uncapped, with NO banCount escalation
    // (it's a quota, not abuse). Checked first so it wins over the resetsAtMs cap.
    const githubMonthlyResetAtMs = githubMonthlyResetMs(status, errorText, provider);
    // 0.5.164 — Anthropic spend cap / user-set spend limit: same whole-account hold.
    const spendLimitHold = githubMonthlyResetAtMs ? null : anthropicSpendLimitHold(status, errorText, provider);
    const monthlyResetAtMs = githubMonthlyResetAtMs || spendLimitHold?.resetAtMs || null;
    // 0.5.164 — OpenRouter free-model daily cap: per-MODEL hold until the UTC-day
    // reset. Checked before resetsAtMs: the 13-digit X-RateLimit-Reset header is
    // misread there as a seconds duration.
    const freeDailyHold = (monthlyResetAtMs || !model) ? null : openrouterFreeDailyCapHold(status, errorText, provider);
    if (monthlyResetAtMs) {
      shouldFallback = true;
      cooldownMs = monthlyResetAtMs - Date.now();
      newBackoffLevel = 0;
      permanent = false;
    } else if (freeDailyHold) {
      shouldFallback = true;
      cooldownMs = freeDailyHold.resetAtMs - Date.now();
      newBackoffLevel = 0;
      permanent = false;
    } else if (resetsAtMs && resetsAtMs > Date.now()) {
      shouldFallback = true;
      // 0.5.119 — Park the exhausted MODEL until its real reset (bounded 6h),
      // not the old 30-min rate-limit cap. A daily/weekly-exhausted account
      // (e.g. Antigravity "Resets in 104h") must stay out of rotation so the
      // picker uses fresh accounts instead of re-selecting the dead one every
      // 30 min. 0.5.166 — the TPM (per-minute) downgrade below no longer
      // overrides a precise reset; a real minute window carries a short one.
      cooldownMs = Math.min(resetsAtMs - Date.now(), MAX_QUOTA_RESET_COOLDOWN_MS);
      newBackoffLevel = 0;
      permanent = false;
    } else {
      // 0.5.166 — pass the provider so provider-scoped rules (Codex plan rejection) apply (upstream 9f41ee75).
      ({ shouldFallback, cooldownMs, newBackoffLevel, accountLock, permanent } = checkFallbackError(status, errorText, backoffLevel, provider));
    }

    // 0.5.49 — TPM vs daily-quota disambiguation. Google's `fetchAvailableModels`
    // quota tracker reports DAILY budget. Their chat endpoint enforces a
    // SEPARATE per-minute (TPM) rate limit and, frustratingly, sends back the
    // same "Individual quota reached" 429 body for both. When the quota cache
    // says the account is healthy on its daily budget for this model but we
    // STILL got a 429, we are almost certainly hitting the TPM window —
    // which resets in ~1-3 min, not 30 min. Downgrade the cooldown so the
    // account comes back into rotation fast instead of being parked for half
    // an hour with a misleading "quota exhausted" message.
    const TPM_COOLDOWN_MS = 90 * 1000;
    const TPM_HEALTHY_QUOTA_THRESHOLD = 10;
    const errorTextLower = typeof errorText === "string" ? errorText.toLowerCase() : "";
    const looksLikeQuotaError = errorTextLower.includes("quota reached")
      || errorTextLower.includes("rate limit")
      || errorTextLower.includes("too many requests");

    // 0.5.69 — refuse to downgrade to TPM if Google's message explicitly tells
    // us the reset window is hours/days away. TPM windows reset in seconds-
    // to-minutes; if the upstream says "Resets in 2h27m" it's the daily/weekly
    // bucket, not TPM. Without this guard, stale quota-cache reads kept
    // re-classifying real daily exhaustion as 90-second TPM, so the picker
    // re-tried the dead account every 90 s and spammed the log.
    const hasHoursOrDaysReset = /resets?\s+in\s+\d+h/i.test(errorText || "")
      || /resets?\s+in\s+\d+\s*(?:hour|day)/i.test(errorText || "");

    // 0.5.166 — never cut a precise upstream reset (Codex resets_at, Retry-After,
    // Google retryDelay) to the 90s TPM lock. The quota cache fails open when cold,
    // so a "rate limit" 429 with a reset hours out was re-tried every 90s.
    const hasPreciseReset = !!(resetsAtMs && resetsAtMs > Date.now());

    let isTpmRateLimit = false;
    if (status === 429 && looksLikeQuotaError && provider && model && connectionId && !hasHoursOrDaysReset && !hasPreciseReset && !monthlyResetAtMs && !freeDailyHold) {
      // Re-check the cached daily quota for THIS model. If it's well above the
      // skip threshold, the 429 isn't about daily budget — it's TPM.
      const dailyOk = isAccountAboveThreshold(provider, connectionId, model, TPM_HEALTHY_QUOTA_THRESHOLD);
      if (dailyOk) {
        isTpmRateLimit = true;
        cooldownMs = TPM_COOLDOWN_MS;
        shouldFallback = true;
        accountLock = false;
        permanent = false;
        newBackoffLevel = 0;
      }
    }

    // 0.5.69 — when we detect an hours/days reset, force-invalidate the cached
    // quota for this account+model so subsequent picks see fresh data and
    // don't trip the TPM downgrade on the next request to a different model.
    if (hasHoursOrDaysReset && provider && connectionId) {
      try { invalidateQuotaCache(provider, connectionId); } catch { /* ignore */ }
    }

    var _tpmRateLimit_for_reason = isTpmRateLimit;

    // Even on shouldFallback:false, the rule may still set a cooldown so the same
    // broken model isn't re-tried on the next request. Skip the DB write only when
    // no cooldown was specified (legacy default for transient errors).
    if (!shouldFallback && (!cooldownMs || cooldownMs <= 0)) {
      outcome = { shouldFallback: false, cooldownMs: 0 };
      return null; // no DB write
    }

    // accountLock=true (e.g. "Verify your account" 403) → lock ALL models on this
    // account for the cooldown period. No point trying any model — the whole account
    // needs human intervention. Uses modelLock___all which isModelLockActive() checks
    // as a fallback for any model, so the account is skipped entirely by the picker.
    //
    // 0.5.93 — Exponential backoff on repeat account-locks. Google's abuse
    // detection often stays hot for days once tripped; recycling the account
    // every 24h just wastes a real request. Multiplier: 1x, 2x, 4x, 7x, then
    // 14x for anything above. Also mark chronicallyBanned at 3+ so the UI can
    // surface a persistent warning even after the cooldown expires.
    let newBanCount = existing?.banCount || 0;
    let chronicallyBanned = existing?.chronicallyBanned || false;
    if (accountLock) {
      newBanCount = newBanCount + 1;
      const multipliers = [1, 2, 4, 7, 14];
      const mult = multipliers[Math.min(newBanCount - 1, multipliers.length - 1)];
      cooldownMs = cooldownMs * mult;
      if (newBanCount >= 3) chronicallyBanned = true;
    }
    // Account-wide lock for a verify-ban (accountLock) OR a monthly hold (GitHub,
    // Anthropic spend limit) — only accountLock escalates banCount above (a quota).
    const lockUpdate = (accountLock || monthlyResetAtMs)
      ? buildModelLockUpdate(null, cooldownMs)   // null → modelLock___all
      : buildModelLockUpdate(model, cooldownMs);
    lockKey = Object.keys(lockUpdate)[0];
    // Preserve shouldFallback from the rule — deterministic upstream errors
    // (e.g. model 404 NOT_FOUND) set shouldFallback:false so chat.js exits the
    // fallback loop immediately instead of burning every other account.
    outcome = { shouldFallback: shouldFallback === false ? false : true, cooldownMs, accountLock: accountLock || false, permanent: permanent || false };

    // 0.5.47 — wire the permanent flag through. When the upstream signal
    // is a permanent-ban text (verify your account, account suspended,
    // service disabled), set testStatus to "banned" instead of the generic
    // "unavailable". Connection card UI surfaces banned status as a hard
    // red badge with "ACTION REQUIRED" instead of a cooldown countdown.
    const testStatusValue = permanent ? "banned" : "unavailable";

    return {
      ...lockUpdate,
      testStatus: testStatusValue,
      ...(accountLock ? { banCount: newBanCount, chronicallyBanned } : {}),
      ...(permanent ? { isPermanentlyBanned: true, bannedAt: new Date().toISOString() } : {}),
      // For Google "Verify your account" 403s, embed the clickable verification
      // URL right in lastError so the dashboard Connection card can render it
      // as a "Verify on Google" link. Without this the user just sees the
      // truncated error and has no idea what to do.
      lastError: accountLock && verifyUrl
        ? `Verify your account: ${verifyUrl}`
        : (spendLimitHold?.reason || freeDailyHold?.reason || (_tpmRateLimit_for_reason ? `TPM rate-limited (per-minute window) — daily quota healthy, retries in ~90s` : reason)),
      errorCode: status,
      lastErrorAt: new Date().toISOString(),
      backoffLevel: newBackoffLevel ?? backoffLevel,
    };
  });

  // Zenith Port Step 1: Write the lock into the fast in-memory cache instantly
  // so the very next loop iteration (which reads from RAM) sees the lock
  // immediately without having to wait for the SQLite transaction to settle.
  if (merged) {
    lockAccountInMemory(connectionId, provider, merged);
  }

  if (merged && outcome.shouldFallback) {
    // Invalidate the quota preflight cache for this connection so the next
    // request re-fetches fresh upstream numbers instead of waiting up to 60s
    // for the cache to expire. After a 429, the cached "X% remaining" is
    // certainly wrong.
    if (provider) invalidateQuotaCache(provider, connectionId);

    const lockLabel = outcome.accountLock ? "WHOLE ACCOUNT" : lockKey;
    log.warn("AUTH", `${connName} locked ${lockLabel} for ${Math.round(outcome.cooldownMs / 1000)}s [${status}]`);
    // Extra-loud notice for account-level locks — these need human action
    // (clicking Google's verification link), unlike per-model quota locks
    // which auto-clear when the quota resets.
    if (outcome.accountLock) {
      log.warn("AUTH", `🔒 ACCOUNT ${connName} needs verification → ${verifyUrl || "(URL not parsable from error body)"}`);
    }
    if (provider && status && reason) {
      console.error(`❌ ${provider} [${status}]: ${reason}`);
    }
  }

  return outcome;
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    // 0.5.93 — a successful response ends the ban streak. Also clears the
    // chronicallyBanned flag so the account can rejoin the rotation cleanly.
    Object.assign(clearObj, { testStatus: "active", lastError: null, lastErrorAt: null, backoffLevel: 0, isPermanentlyBanned: false, bannedAt: null, banCount: 0, chronicallyBanned: false });
  } else if (model) {
    // 0.5.100 — Fix "working but error still showing" (user report on Grok).
    // If the account previously accumulated per-model locks for other models
    // but the current request just succeeded, the ACCOUNT-LEVEL badge should
    // reflect health regardless of those unrelated locks. Clear only the
    // account-scoped signals; keep the per-model locks intact so other-model
    // requests still respect their cooldowns.
    Object.assign(clearObj, { testStatus: "active", lastError: null, lastErrorAt: null, backoffLevel: 0, isPermanentlyBanned: false, bannedAt: null, banCount: 0, chronicallyBanned: false });
  }

  await updateProviderConnection(connectionId, clearObj);
  // Also push clearance to RAM instantly
  lockAccountInMemory(connectionId, conn.provider, clearObj);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
