import os from "os";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { cleanupProviderConnections, getSettings, updateSettings, getApiKeys, getProviderConnections } from "@/lib/localDb";
import {
  enableTunnel, enableTailscale,
  isTunnelManuallyDisabled, isTunnelReconnecting, isTailscaleReconnecting,
  getTunnelService, getTailscaleService, setTunnelUnexpectedExitCallback,
  killCloudflared, isCloudflaredRunning, ensureCloudflared,
  isTailscaleRunning, isTailscaleRunningStrict, isDaemonAlive, startFunnel,
  checkInternet,
  RESTART_COOLDOWN_MS, NETWORK_SETTLE_MS,
  WATCHDOG_INTERVAL_MS, NETWORK_CHECK_INTERVAL_MS, VIRTUAL_IFACE_REGEX,
} from "@/lib/tunnel";
import { getMitmStatus, startMitm, loadEncryptedPassword, initDbHooks, restoreToolDNS, removeAllDNSEntriesSync, removeAllDNSEntries, getProxyCaptureStatus, startProxyCapture } from "@/mitm/manager";
import { TOOL_HOSTS } from "@/mitm/dns/dnsConfig";
import { startQuotaAutoPing } from "@/shared/services/quotaAutoPing";
import { consumeMitmRecoveryMarker } from "@/shared/services/mitmRecovery";
import { startTokenWarmer } from "@/shared/services/tokenWarmer";
import { syncToJson as syncMitmAliasCache } from "@/lib/mitmAliasCache";
import { ensureStickyBindingsHydrated } from "@/lib/db/repos/stickyBindingsRepo.js";
import { startBackgroundQuotaRefresh } from "open-sse/services/quotaPreflight";
import { flushFingerprintBindingsSync } from "open-sse/services/sessionManager.js";

// Inject correct paths and DB hooks into manager.js (CJS) from ESM context
(function bootstrapMitm() {
  if (!process.env.MITM_SERVER_PATH) {
    try {
      const thisFile = fileURLToPath(import.meta.url);
      const appSrc = dirname(dirname(thisFile));
      const candidate = join(appSrc, "mitm", "server.js");
      if (existsSync(candidate)) process.env.MITM_SERVER_PATH = candidate;
    } catch { /* ignore */ }
  }
  try { initDbHooks(getSettings, updateSettings); } catch { /* ignore */ }
})();

// 0.5.68 — raised from 20 → 50. The HTTP/2 connection pool (0.5.67) keeps
// multiplexed sessions alive for 30s of idle time. Each session attaches
// SIGTERM + exit + beforeExit listeners to process. With 6+ Antigravity
// accounts and parallel IDE requests, 20+ sessions can be alive at once
// and Node's default limit triggers a false-positive memory-leak warning.
process.setMaxListeners(50);

// Survive Next.js hot reload
const g = global.__appSingleton ??= {
  signalHandlersRegistered: false,
  watchdogInterval: null,
  networkMonitorInterval: null,
  lastNetworkFingerprint: null,
  lastWatchdogTick: Date.now(),
  lastOnline: null,
  mitmStartInProgress: false,
  proxyStartInProgress: false,
  tunnelAutoResumed: false,
  tailscaleAutoResumed: false,
};

export async function initializeApp() {
  try {
    await cleanupProviderConnections();
    await ensureStickyBindingsHydrated();
    const settings = await getSettings();

    // Auto-resume tunnel (once per process)
    if (settings.tunnelEnabled && !g.tunnelAutoResumed) {
      g.tunnelAutoResumed = true;
      console.log("[InitApp] Tunnel was enabled, auto-resuming...");
      safeRestartTunnel("startup").catch((e) => console.log("[InitApp] Tunnel resume failed:", e.message));
    }

    // Auto-resume tailscale (once per process)
    if (settings.tailscaleEnabled && !g.tailscaleAutoResumed) {
      g.tailscaleAutoResumed = true;
      console.log("[InitApp] Tailscale was enabled, auto-resuming...");
      safeRestartTailscale("startup").catch((e) => console.log("[InitApp] Tailscale resume failed:", e.message));
    }

    if (!g.signalHandlersRegistered) {
      const cleanup = () => {
        try { flushFingerprintBindingsSync(); } catch { /* best effort */ }
        try { removeAllDNSEntriesSync(); } catch { /* best effort */ }
        killCloudflared();
        process.exit();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      process.on("exit", () => {
        try { flushFingerprintBindingsSync(); } catch { /* ignore */ }
        try { removeAllDNSEntriesSync(); } catch { /* ignore */ }
      });
      g.signalHandlersRegistered = true;
    }

    ensureCloudflared().catch(() => {});

    // Sync mitmAlias DB → JSON cache so standalone MITM server can read it
    syncMitmAliasCache().catch(() => {});

    // Auto-respawn tunnel when cloudflared exits unexpectedly (e.g. network change drop)
    setTunnelUnexpectedExitCallback(() => {
      safeRestartTunnel("unexpected-exit").catch(() => {});
    });

    startWatchdog();
    startNetworkMonitor();
    autoStartMitm();
    // Separate from autoStartMitm on purpose: the two capture transports are
    // independent. Proxy capture needs no password, touches no system state and
    // is useful on its own, so it must not sit behind `mitmEnabled`.
    autoStartProxyCapture();
    // 0.5.113 (upstream 27b37705) — don't spin up the auto-ping scheduler's
    // recurring interval unless a connection actually opted in. On a fresh
    // install (nothing enabled) this was a pure no-op timer every 60s.
    if (hasQuotaAutoPingEnabled(settings)) startQuotaAutoPing();
    startTokenWarmer();
    // 0.5.33 — background quota refresh for accounts in active use.
    // Reads getProviderConnections() each tick so newly added accounts pick up
    // refresh automatically; only fires for accounts whose hot-path read was
    // recent (recordQuotaCacheHit is called by auth.js after every pick).
    startBackgroundQuotaRefresh(async () => {
      try { return await getProviderConnections(); } catch { return []; }
    });

    // 0.5.54 — background token backfill. Walks any historical requestDetails
    // rows where tokens.prompt_tokens=0 but providerResponse.response.usageMetadata
    // carries the real Gemini-shape numbers (the bug shipped in <=0.5.50). Runs
    // ONCE per process start, fully async so startup isn't blocked. Replaces the
    // need for users to run `krouter backfill-tokens` manually.
    if (!g.tokenBackfillRan) {
      g.tokenBackfillRan = true;
      autoBackfillTokensIfNeeded().catch((e) => console.log("[InitApp] Token backfill skipped:", e.message));
    }
  } catch (error) {
    console.error("[InitApp] Error:", error);
  }
}

// True when any connection has claude/codex auto-ping turned on. Mirrors the
// shape quotaAutoPing itself reads: settings.{claudeAutoPing,codexAutoPing}.connections.
function hasQuotaAutoPingEnabled(settings) {
  return [settings?.claudeAutoPing, settings?.codexAutoPing]
    .some((config) => Object.values(config?.connections || {}).some(Boolean));
}

async function autoBackfillTokensIfNeeded() {
  // Use the same DB adapter the app already loads — no spawning sqlite3,
  // no shell-quoting risk. Atomic transaction in a single setImmediate so
  // we don't block the event loop on a cold start.
  const { getAdapter } = await import("@/lib/db/driver.js");
  const db = await getAdapter();
  const candidates = db.all(
    `SELECT id, data FROM requestDetails
       WHERE json_extract(data, '$.tokens.prompt_tokens') = 0
         AND (json_extract(data, '$.providerResponse.response.usageMetadata.promptTokenCount') IS NOT NULL
              OR json_extract(data, '$.providerResponse.usageMetadata.promptTokenCount') IS NOT NULL)`
  );
  if (!candidates || candidates.length === 0) return;
  let updated = 0;
  db.transaction(() => {
    for (const row of candidates) {
      try {
        const d = JSON.parse(row.data);
        const um = d.providerResponse?.response?.usageMetadata || d.providerResponse?.usageMetadata;
        if (!um) continue;
        const promptTokens = um.promptTokenCount || 0;
        const completionTokens = um.candidatesTokenCount || 0;
        const reasoningTokens = um.thoughtsTokenCount;
        if (promptTokens === 0 && completionTokens === 0) continue;
        d.tokens = { ...(d.tokens || {}), prompt_tokens: promptTokens, completion_tokens: completionTokens };
        if (reasoningTokens !== undefined) d.tokens.reasoning_tokens = reasoningTokens;
        db.run(`UPDATE requestDetails SET data = ? WHERE id = ?`, [JSON.stringify(d), row.id]);
        updated++;
      } catch { /* skip malformed row */ }
    }
  })();
  if (updated > 0) console.log(`[InitApp] Token backfill: lifted real Gemini token counts into ${updated} historical rows`);
}

/**
 * Bring proxy capture back if it was on.
 *
 * It had no auto-start at all. The only reason a long-lived proxy appeared to
 * survive restarts is that it is spawned detached and unref'd, so it outlives
 * the app and gets reparented to launchd — one still running here had been up
 * since a session months earlier. Kill it once and it stayed dead, silently,
 * because nothing recorded that it had been enabled.
 *
 * Nothing here is privileged: no sudo, no hosts file, no port 443. A failure is
 * therefore a plain log line, not a state anything has to heal.
 */
async function autoStartProxyCapture() {
  if (g.proxyStartInProgress) return;
  g.proxyStartInProgress = true;
  try {
    const settings = await getSettings();
    const status = await getProxyCaptureStatus();

    // Upgrade path: a proxy running from before this setting existed is proof
    // the user turned it on, so adopt it rather than making them press the
    // button again to become restartable.
    if (settings.proxyCaptureEnabled === undefined) {
      if (!status.running) return;
      // The port is already accepting, so this takes startProxyCapture's
      // already-running path: it records the intent and spawns nothing, which
      // is why passing no key here is safe.
      await startProxyCapture("");
      console.log("[InitApp] Proxy capture was already running — recorded so it restarts on the next boot");
      return;
    }

    if (!settings.proxyCaptureEnabled) return;
    if (status.running) return;

    const keys = await getApiKeys();
    const activeKey = keys.find((k) => k.isActive !== false);

    console.log("[InitApp] Proxy capture was enabled, auto-starting...");
    const started = await startProxyCapture(activeKey?.key || "sk_krouter");
    console.log(`[InitApp] Proxy capture auto-started on ${started.proxyUrl}`);
  } catch (e) {
    console.log("[InitApp] Proxy capture auto-start failed:", e.message);
  } finally {
    g.proxyStartInProgress = false;
  }
}

async function autoStartMitm() {
  if (g.mitmStartInProgress) return;
  g.mitmStartInProgress = true;
  try {
    // Before reading settings, so a pending recovery request is reflected in
    // what we read one line below rather than taking effect a boot late.
    await consumeMitmRecoveryMarker();
    const settings = await getSettings();
    const mitmStatus = await getMitmStatus();

    // 0.5.134 — Check for the orphaned-DNS blackhole BEFORE the enabled/running
    // early-returns. Turning MITM off also fails to clean /etc/hosts when sudo is
    // password-gated (the cleanup is best-effort), so the redirects outlive the
    // setting: mitmEnabled=false, server down, yet the provider hosts still resolve
    // to 127.0.0.1 and every request to them dies as a bare "fetch failed".
    if (!mitmStatus.running && mitmStatus.staleDns) {
      console.warn(
        `[InitApp] ⚠️  MITM is DOWN but DNS redirects are still active for: ${mitmStatus.staleDnsTools.join(", ")}. ` +
        "Those providers resolve to 127.0.0.1 with nothing listening — ALL their requests will fail. Attempting cleanup..."
      );
      // removeAllDNSEntries swallows per-tool failures (it only logs them), so a
      // successful return proves NOTHING — /etc/hosts edits need root and quietly
      // no-op when sudo is password-gated. VERIFY by re-reading the DNS state and
      // only claim success when the redirects are actually gone.
      // 0.5.171 — pass the stored sudo password. Without it this call needs a
      // passwordless sudo, which most machines do not have, so the "cleanup" was a
      // no-op on exactly the machines that get stuck: the entries stayed, every one
      // of those hosts kept resolving to 127.0.0.1 with nothing listening, and the
      // user was told to run a sed command by hand. The password is already on disk
      // (the same one that started MITM in the first place).
      const healPwd = await loadEncryptedPassword().catch(() => null);
      try { await removeAllDNSEntries(healPwd || undefined); } catch { /* verified below */ }
      const after = await getMitmStatus();
      if (!after.staleDns) {
        console.warn("[InitApp] ✓ Stale MITM DNS entries removed — provider traffic restored.");
      } else {
        // The manual command was macOS-only -- `sed -i ''` is a BSD-ism that GNU sed
        // rejects, and neither the hosts path nor the cache flush is right on Windows,
        // so the one instruction offered to a stuck user did not work on two of three
        // platforms. The host list is derived from TOOL_HOSTS so it cannot drift from
        // what the router actually writes.
        const stale = after.staleDnsTools;
        const hosts = [...new Set(stale.flatMap((t) => TOOL_HOSTS[t] || []))];
        const pattern = hosts.map((h) => h.replace(/\./g, "\\.")).join("|");
        let manualFix;
        if (process.platform === "win32") {
          manualFix =
            "  Open an elevated PowerShell and run:\n" +
            `    $h="$env:SystemRoot\\System32\\drivers\\etc\\hosts"; ` +
            `(Get-Content $h) | Where-Object { $_ -notmatch '${pattern}' } | Set-Content $h; ipconfig /flushdns`;
        } else if (process.platform === "darwin") {
          manualFix =
            `  sudo sed -i '' -E '/(${pattern})/d' /etc/hosts && sudo dscacheutil -flushcache`;
        } else {
          manualFix =
            `  sudo sed -i -E '/(${pattern})/d' /etc/hosts` +
            " && (sudo resolvectl flush-caches 2>/dev/null || sudo systemd-resolve --flush-caches 2>/dev/null || true)";
        }
        console.warn(
          `[InitApp] ✗ Could NOT remove the stale DNS entries automatically (needs root; still active for: ${stale.join(", ")}). ` +
          "Requests to those providers WILL keep failing until this is fixed. " +
          "FIX: toggle MITM on in the dashboard (it will prompt for your sudo password), or run:\n" +
          manualFix
        );
      }
    }

    if (!settings.mitmEnabled) return;
    if (mitmStatus.running) return;

    const password = await loadEncryptedPassword();
    if (!password && process.platform !== "win32") {
      // 0.5.134 — Do NOT return silently. If DNS redirects are still active from a
      // previous session, the intercepted provider hosts resolve to 127.0.0.1 with
      // nothing listening on :443 — every Antigravity/Kiro request then dies as a
      // bare "fetch failed" that looks like a network fault. /etc/hosts cleanup on
      // exit is best-effort and fails without sudo, which is exactly how we get here.
      // Try to self-heal (works when sudo is passwordless); otherwise warn LOUDLY
      // with the exact fix instead of leaving a silent blackhole.
      console.log("[InitApp] MITM was enabled but no saved password found, skipping auto-start");
      return;
    }

    const keys = await getApiKeys();
    const activeKey = keys.find(k => k.isActive !== false);

    console.log("[InitApp] MITM was enabled, auto-starting...");
    await startMitm(activeKey?.key || "sk_krouter", password);
    console.log("[InitApp] MITM auto-started");
    try {
      await restoreToolDNS(password);
      console.log("[InitApp] DNS restored from saved state");
    } catch (e) {
      console.log("[InitApp] DNS restore failed:", e.message);
    }
  } catch (err) {
    console.log("[InitApp] MITM auto-start failed:", err.message);
  } finally {
    g.mitmStartInProgress = false;
  }
}

// Cooldown only applies to repeating watchdog ticks (anti hammer-loop).
// Network/exit events are one-shot transitions → bypass to recover fast.
const FORCE_RESTART_REASONS = /^(startup|netchange|sleep|sleep\+netchange|online|unexpected-exit)$/;

// ─── Safe restart (4 guards: spawn / cooldown / alive / internet) ────────────

async function safeRestartTunnel(reason) {
  const svc = getTunnelService();
  const settings = await getSettings();
  if (!settings.tunnelEnabled) return;
  if (svc.cancelToken.cancelled) return;
  if (svc.spawnInProgress) return;

  const force = FORCE_RESTART_REASONS.test(reason);

  // Process alive = trust cloudflared (self-reconnects via --retries 99, keeps same URL).
  // Killing a live process on network change drops the tunnel and rotates the quick-tunnel URL.
  if (isCloudflaredRunning()) return;

  if (!force && Date.now() - svc.lastRestartAt < RESTART_COOLDOWN_MS) {
    console.log(`[Tunnel] degraded but cooldown active, skip (${reason})`);
    return;
  }
  if (!await checkInternet()) return;

  console.log(`[Tunnel] safeRestart (${reason}) — tunnel unreachable${force ? " [force]" : ""}`);
  try {
    await enableTunnel();
    svc.lastRestartAt = Date.now();
    console.log("[Tunnel] restart success");
  } catch (err) {
    if (!/cloudflared killed|tunnel cancelled/.test(err.message)) {
      console.log("[Tunnel] restart failed:", err.message);
    }
  }
}

async function safeRestartTailscale(reason) {
  const svc = getTailscaleService();
  const settings = await getSettings();
  if (!settings.tailscaleEnabled) return;
  if (svc.cancelToken.cancelled) return;
  if (svc.spawnInProgress) return;

  // Tailscale daemon is OS-level with built-in reconnect; trust it when running (even on netchange).
  // Startup uses strict probe — cached state is cold after process/dev reload.
  const running = reason === "startup" ? await isTailscaleRunningStrict() : isTailscaleRunning();
  if (running) return;

  // Daemon alive but funnel dropped → recover funnel only; never full-restart (preserves login/daemon).
  if (isDaemonAlive() && svc.activeLocalPort) {
    try {
      await startFunnel(svc.activeLocalPort);
      svc.lastRestartAt = Date.now();
      console.log("[Tailscale] funnel re-established (daemon alive)");
    } catch (err) {
      console.log("[Tailscale] funnel recovery failed:", err.message);
    }
    return;
  }

  const force = FORCE_RESTART_REASONS.test(reason);
  if (!force && Date.now() - svc.lastRestartAt < RESTART_COOLDOWN_MS) {
    console.log(`[Tailscale] degraded but cooldown active, skip (${reason})`);
    return;
  }
  if (!await checkInternet()) return;

  console.log(`[Tailscale] safeRestart (${reason}) — daemon not running${force ? " [force]" : ""}`);
  try {
    await enableTailscale();
    svc.lastRestartAt = Date.now();
    console.log("[Tailscale] restart success");
  } catch (err) {
    console.log("[Tailscale] restart failed:", err.message);
  }
}

// ─── Stale MITM DNS: the blackhole that outlives the server ──────────────────
//
// 0.5.171 — the DNS redirects are what make MITM work, and they are also what breaks
// the machine when the server is not there to answer them. A clean stop removes them
// (server.js shutdown -> removeAllDNSEntriesSync, which can do it because the server
// runs as root). A SIGKILL, a crash, a force-quit or a power cut does not, and then
// every redirected host resolves to 127.0.0.1 with nothing on :443. Reproduced:
//
//   kill -9 <mitm pid>
//   :443 listener        0
//   hosts entries left   5
//   curl daily-cloudcode-pa.googleapis.com -> Couldn't connect to server
//   curl runtime.us-east-1.kiro.dev        -> Couldn't connect to server
//
// Until now the only repair ran at app startup, so a crash meant no provider traffic
// until the user noticed and restarted kRouter. This runs it on the watchdog tick as
// well, so the window is one tick instead of unbounded.
async function healStaleMitmDns(where) {
  const status = await getMitmStatus();
  if (status.running || !status.staleDns) return false;
  console.warn(
    `[${where}] MITM is down but DNS redirects are still active for: ${status.staleDnsTools.join(", ")}. ` +
    "Those hosts resolve to 127.0.0.1 with nothing listening — removing the redirects.",
  );
  const pwd = await loadEncryptedPassword().catch(() => null);
  try { await removeAllDNSEntries(pwd || undefined); } catch { /* verified below */ }
  const after = await getMitmStatus();
  if (after.staleDns) {
    console.warn(`[${where}] Could NOT remove them (needs root): ${after.staleDnsTools.join(", ")}`);
    return false;
  }
  console.warn(`[${where}] Stale MITM DNS removed — provider traffic restored.`);
  return true;
}

// ─── Watchdog: 60s tick check both services ──────────────────────────────────

function startWatchdog() {
  if (g.watchdogInterval) return;
  g.watchdogInterval = setInterval(() => {
    safeRestartTunnel("watchdog").catch(() => {});
    safeRestartTailscale("watchdog").catch(() => {});
    healStaleMitmDns("watchdog").catch(() => {});
  }, WATCHDOG_INTERVAL_MS);
  if (g.watchdogInterval.unref) g.watchdogInterval.unref();
}

// ─── Network monitor: detect IPv4 fingerprint change + sleep/wake ────────────

function getNetworkFingerprint() {
  const interfaces = os.networkInterfaces();
  const active = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    if (VIRTUAL_IFACE_REGEX.test(name)) continue;
    for (const addr of addrs) {
      if (!addr.internal && addr.family === "IPv4") {
        active.push(`${name}:${addr.address}`);
      }
    }
  }
  return active.sort().join("|");
}

function startNetworkMonitor() {
  if (g.networkMonitorInterval) return;

  g.lastNetworkFingerprint = getNetworkFingerprint();
  g.lastWatchdogTick = Date.now();
  g.lastOnline = null;

  g.networkMonitorInterval = setInterval(async () => {
    try {
      const now = Date.now();
      const elapsed = now - g.lastWatchdogTick;
      g.lastWatchdogTick = now;

      const currentFingerprint = getNetworkFingerprint();
      const networkChanged = currentFingerprint !== g.lastNetworkFingerprint;
      const wasSleep = elapsed > NETWORK_CHECK_INTERVAL_MS * 6;
      if (networkChanged) g.lastNetworkFingerprint = currentFingerprint;

      // Real reachability check (TCP 1.1.1.1:443) — not just interface presence
      const online = await checkInternet();
      const wasOffline = g.lastOnline === false;
      g.lastOnline = online;

      if (!online) return; // no internet → idle, don't restart

      const onlineEdge = wasOffline; // offline → online transition
      if (!networkChanged && !wasSleep && !onlineEdge) return;

      // Wait for DHCP/DNS to settle before probing
      await new Promise((r) => setTimeout(r, NETWORK_SETTLE_MS));

      const reason = onlineEdge ? "online"
        : wasSleep && networkChanged ? "sleep+netchange"
        : wasSleep ? "sleep" : "netchange";
      safeRestartTunnel(reason).catch(() => {});
      safeRestartTailscale(reason).catch(() => {});
    } catch (err) {
      console.log("[NetworkMonitor] error:", err.message);
    }
  }, NETWORK_CHECK_INTERVAL_MS);

  if (g.networkMonitorInterval.unref) g.networkMonitorInterval.unref();
}

export default initializeApp;
