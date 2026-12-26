// 0.5.119 — Per-provider default account-selection strategy.
//
// Antigravity enforces a per-MINUTE (TPM) rate limit per account ON TOP OF the
// daily quota. The default `fill-first` strategy pins traffic to ONE account
// until it dies, so a burst trips that account's minute-window almost
// immediately; the picker then moves to the next account and trips ITS window,
// cascading every account into a short lock at once → "No active credentials /
// all accounts locked" 503s while sibling accounts sit idle and the daily quota
// never drains. `round-robin` spreads the burst across all accounts, keeping
// each under its per-minute window, so more of the daily quota is actually used
// and the pool rarely goes fully cold.
//
// Precedence (see getEffectiveFallbackStrategy): an explicit per-provider
// override the user set in the dashboard ALWAYS wins; this default only applies
// when the user hasn't chosen a strategy for the provider, and it sits ABOVE the
// global default so Antigravity round-robins even when the global is fill-first.
export const PROVIDER_DEFAULT_STRATEGY = {
  antigravity: "round-robin",
};

// Default per-provider sticky round-robin limit when no explicit per-provider
// override is configured. `0` pins active conversations to their warm account
// for their full lifetime (until 15m idle TTL or failover) while rotating new
// conversations 1-per-account across the pool so implicit prefix caches stay
// warm. Positive integers N >= 1 cap stickiness at N consecutive calls per
// account before rotating.
export const PROVIDER_DEFAULT_STICKY_LIMIT = {
  antigravity: 0,
};

/**
 * Resolve the effective fallback strategy for a provider.
 * @param {object|null} settings - app settings (may be null)
 * @param {string} providerId - canonical provider id (e.g. "antigravity")
 * @returns {string} one of: "round-robin" | "fill-first" | "p2c" | "random" | "zenith"
 */
export function getEffectiveFallbackStrategy(settings, providerId) {
  const providerOverride = (settings?.providerStrategies || {})[providerId] || {};
  return (
    providerOverride.fallbackStrategy ||
    PROVIDER_DEFAULT_STRATEGY[providerId] ||
    settings?.fallbackStrategy ||
    "fill-first"
  );
}

/**
 * Resolve the effective stickyRoundRobinLimit for a provider.
 * Precedence: explicit provider override (including 0) > PROVIDER_DEFAULT_STICKY_LIMIT
 * > global settings.stickyRoundRobinLimit (including 0) > 3.
 *
 * Semantics under round-robin:
 *   - 0      : pin active conversations for their full lifetime (cache-preserving);
 *              new/unpinned conversations rotate 1-per-account.
 *   - N >= 1 : keep an account/conversation pinned for up to N calls, then rotate.
 *
 * @param {object|null} settings - app settings (may be null)
 * @param {string} providerId - canonical provider id
 * @returns {number} non-negative integer limit
 */
export function getEffectiveStickyRoundRobinLimit(settings, providerId) {
  const providerOverride = (settings?.providerStrategies || {})[providerId] || {};
  if (providerOverride.stickyRoundRobinLimit !== undefined && providerOverride.stickyRoundRobinLimit !== null) {
    const n = Number(providerOverride.stickyRoundRobinLimit);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  if (providerId && Object.prototype.hasOwnProperty.call(PROVIDER_DEFAULT_STICKY_LIMIT, providerId)) {
    return PROVIDER_DEFAULT_STICKY_LIMIT[providerId];
  }
  if (settings?.stickyRoundRobinLimit !== undefined && settings?.stickyRoundRobinLimit !== null) {
    const n = Number(settings.stickyRoundRobinLimit);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return 3;
}
