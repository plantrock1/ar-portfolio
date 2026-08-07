"use client";

import { useEffect, useState } from "react";

// Admin UI for release-mode deployments (SITE_MODE=releases).
//
// One "Refresh all" button runs both data pulls, plus "Airtable only" /
// "Spotify only" escape hatches for re-running a single side:
//
//   - Airtable sync — /api/admin/airtable/sync, pulling upcoming_releases
//     from the configured base + table. Runs FIRST in "Refresh all"
//     because it finishes in a couple of seconds, so the slow Spotify pass
//     never delays it.
//   - Spotify refresh — /api/cron/refresh-releases (dual-authed to accept
//     the admin cookie), populating latest_releases for the roster.
//
// The two are independent, so "Refresh all" runs the second even if the
// first fails, and reports both outcomes.
//
// Airtable also needs a one-time "Connect Airtable" OAuth handshake plus a
// base/table selection before it can sync.
//
// Only rendered when siteMode === "releases" in the parent dashboard.

export type AirtableStatus = {
  connected: boolean;
  baseId: string | null;
  tableName: string | null;
  syncStatus: string;
  lastSyncedAt: string | null;
  lastError: string | null;
};

type Base = { id: string; name: string };
type Table = { id: string; name: string };

// Which of the three refresh buttons is mid-flight. Only one runs at a
// time — "all" drives both fetches sequentially.
type RunKind = "all" | "airtable" | "spotify";

export function ReleaseModePanel({
  initialStatus,
}: {
  initialStatus: AirtableStatus | null;
}) {
  const [status, setStatus] = useState<AirtableStatus | null>(initialStatus);
  const [bases, setBases] = useState<Base[] | null>(null);
  const [tables, setTables] = useState<Table[] | null>(null);
  const [loadingBases, setLoadingBases] = useState(false);
  const [loadingTables, setLoadingTables] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [running, setRunning] = useState<RunKind | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Airtable can only sync once it's connected AND pointed at a base/table.
  const airtableReady = Boolean(
    status?.connected && status.baseId && status.tableName,
  );

  // Callback flag from ?airtable=connected/error after the OAuth round trip.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const flag = params.get("airtable");
    if (flag === "connected") {
      setMessage("Airtable connected.");
      refreshStatus();
    } else if (flag === "error") {
      setError(params.get("message") ?? "OAuth failed");
    }
    if (flag) {
      // Clean up so a hard refresh doesn't retrigger the banner.
      params.delete("airtable");
      params.delete("message");
      const qs = params.toString();
      window.history.replaceState(
        {},
        "",
        window.location.pathname + (qs ? `?${qs}` : ""),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function refreshStatus() {
    // Cheap round-trip: fetch bases returns 401 if disconnected. We keep
    // status in local state instead of re-fetching from a dedicated
    // endpoint since the parent server component already gave us the
    // initial snapshot; on connect we optimistically flip it and a
    // background sync will fix any drift.
    if (!status?.connected) {
      setStatus((s) => (s ? { ...s, connected: true } : s));
    }
  }

  async function loadBases() {
    setLoadingBases(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/airtable/config", {
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "load failed");
      setBases(data.bases ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "load bases failed");
    } finally {
      setLoadingBases(false);
    }
  }

  async function loadTables(baseId: string) {
    setLoadingTables(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/admin/airtable/config?tablesFor=${encodeURIComponent(baseId)}`,
        { cache: "no-store" },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "load failed");
      setTables(data.tables ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "load tables failed");
    } finally {
      setLoadingTables(false);
    }
  }

  async function saveConfig(baseId: string | null, tableName: string | null) {
    setSavingConfig(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch("/api/admin/airtable/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseId, tableName }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "save failed");
      setStatus((s) => (s ? { ...s, baseId, tableName } : s));
      setMessage("Config saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "save failed");
    } finally {
      setSavingConfig(false);
    }
  }

  async function disconnect() {
    if (!confirm("Disconnect Airtable? Upcoming releases will stop syncing.")) {
      return;
    }
    setError(null);
    setMessage(null);
    const res = await fetch("/api/admin/airtable/disconnect", {
      method: "POST",
    });
    if (res.ok) {
      setStatus({
        connected: false,
        baseId: null,
        tableName: null,
        syncStatus: "idle",
        lastSyncedAt: null,
        lastError: null,
      });
      setBases(null);
      setTables(null);
      setMessage("Airtable disconnected.");
    } else {
      setError("Disconnect failed.");
    }
  }

  // Both runners return their success line and throw on failure, so run()
  // can compose them and report each side's outcome independently.

  async function syncAirtable(): Promise<string> {
    try {
      const res = await fetch("/api/admin/airtable/sync", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "sync failed");
      let msg = `Synced. Fetched ${data.fetched}, upserted ${data.upserted}, removed ${data.removed}, skipped ${data.skipped}.`;
      if (data.diagnostic) {
        const d = data.diagnostic;
        const skipReasonStr = Object.entries(d.skipReasonCounts)
          .map(([r, n]) => `${n}× ${r}`)
          .join("; ");
        msg +=
          `\n\nSkipped past-date rows: ${d.skippedPastDates}. Row-error skips: ${skipReasonStr || "(none)"}.` +
          `\n\nAll Airtable columns seen (${d.allFieldNames.length}): ${d.allFieldNames.join(", ")}`;
      } else if (data.errors?.length && data.upserted < data.fetched) {
        msg += ` First skip reason: ${data.errors[0].reason}`;
      }
      setStatus((s) =>
        s
          ? {
              ...s,
              syncStatus: "done",
              lastSyncedAt: new Date().toISOString(),
              lastError: data.errors?.length ? data.errors[0].reason : null,
            }
          : s,
      );
      return msg;
    } catch (e) {
      const message = e instanceof Error ? e.message : "sync failed";
      setStatus((s) =>
        s ? { ...s, syncStatus: "error", lastError: message } : s,
      );
      throw new Error(message);
    }
  }

  async function refreshSpotify(): Promise<string> {
    const res = await fetch("/api/cron/refresh-releases", { method: "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? "refresh failed");
    return `Refreshed ${data.updated}/${data.total} artists' latest releases. ${data.skipped} skipped.`;
  }

  async function run(kind: RunKind) {
    setRunning(kind);
    setError(null);
    setMessage(null);
    const results: string[] = [];
    const errors: string[] = [];
    try {
      // Airtable first: it takes seconds, where the Spotify pass walks the
      // whole roster. Doing it first means upcoming releases land promptly
      // even when the Spotify half runs long or fails.
      if (kind !== "spotify") {
        if (airtableReady) {
          try {
            results.push(`Airtable — ${await syncAirtable()}`);
          } catch (e) {
            errors.push(
              `Airtable — ${e instanceof Error ? e.message : "sync failed"}`,
            );
          }
        } else if (kind === "all") {
          results.push("Airtable — skipped (not connected/configured).");
        }
      }
      if (kind !== "airtable") {
        try {
          results.push(`Spotify — ${await refreshSpotify()}`);
        } catch (e) {
          errors.push(
            `Spotify — ${e instanceof Error ? e.message : "refresh failed"}`,
          );
        }
      }
      setMessage(results.length ? results.join("\n\n") : null);
      setError(errors.length ? errors.join("\n\n") : null);
    } finally {
      setRunning(null);
    }
  }

  return (
    <section className="rounded-xl border border-white/5 bg-white/[0.02] p-6 mb-8">
      <div className="flex items-baseline justify-between mb-4">
        <h2 className="display text-xl text-white">Releases</h2>
        <span className="text-xs text-white/40">Release-mode deployment</span>
      </div>

      {/* Refresh controls ---------------------------------------------- */}
      <div className="border-b border-white/5 pb-5 mb-5">
        <p className="text-xs text-white/50 mb-3">
          Refresh all runs the Airtable sync first (it takes seconds), then
          the Spotify latest-release pass across the roster. Both also run
          daily via cron — use these to force an update now.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => run("all")}
            disabled={running !== null}
            className="rounded-lg bg-white px-4 py-2 text-sm font-medium text-black hover:bg-white/90 disabled:opacity-50"
          >
            {running === "all" ? "Refreshing…" : "Refresh all"}
          </button>
          <button
            type="button"
            onClick={() => run("airtable")}
            disabled={running !== null || !airtableReady}
            className="rounded-lg border border-white/15 px-4 py-2 text-sm text-white hover:bg-white/5 disabled:opacity-50"
          >
            {running === "airtable" ? "Syncing…" : "Airtable only"}
          </button>
          <button
            type="button"
            onClick={() => run("spotify")}
            disabled={running !== null}
            className="rounded-lg border border-white/15 px-4 py-2 text-sm text-white hover:bg-white/5 disabled:opacity-50"
          >
            {running === "spotify" ? "Refreshing…" : "Spotify only"}
          </button>
        </div>
      </div>

      {/* Spotify latest-release refresh -------------------------------- */}
      <div className="border-b border-white/5 pb-5 mb-5">
        <div className="text-[10px] uppercase tracking-widest text-white/40 mb-2">
          Latest release · Spotify
        </div>
        <p className="text-xs text-white/50">
          Pulls each artist&apos;s most recent album/single from Spotify and
          caches it for the artist page.
        </p>
      </div>

      {/* Airtable connection ------------------------------------------- */}
      <div>
        <div className="flex items-baseline justify-between mb-2">
          <div className="text-[10px] uppercase tracking-widest text-white/40">
            Upcoming releases · Airtable
          </div>
          <div className="text-[10px] text-white/40">
            {status?.connected ? (
              <span className="text-green-400">Connected</span>
            ) : (
              <span className="text-white/40">Not connected</span>
            )}
          </div>
        </div>
        <p className="text-xs text-white/50 mb-3">
          Reads upcoming release rows from an Airtable base with Title,
          Release Date, and Spotify Artist ID columns.
        </p>

        {!status?.connected ? (
          <a
            href="/api/admin/airtable/authorize"
            className="inline-block rounded-lg bg-white px-4 py-2 text-sm font-medium text-black hover:bg-white/90"
          >
            Connect Airtable
          </a>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end">
              <div>
                <label className="text-[10px] uppercase tracking-widest text-white/40">
                  Base
                </label>
                {bases ? (
                  <select
                    value={status.baseId ?? ""}
                    onChange={(e) => {
                      const id = e.target.value || null;
                      setStatus((s) => (s ? { ...s, baseId: id } : s));
                      setTables(null);
                      if (id) loadTables(id);
                    }}
                    className="mt-1 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white focus:outline-none focus:border-white/30"
                  >
                    <option value="">— Choose a base —</option>
                    {bases.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <button
                    type="button"
                    onClick={loadBases}
                    disabled={loadingBases}
                    className="mt-1 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white/70 text-left hover:text-white disabled:opacity-50"
                  >
                    {loadingBases
                      ? "Loading bases…"
                      : status.baseId
                        ? status.baseId
                        : "Click to load bases…"}
                  </button>
                )}
              </div>
              <div>
                <label className="text-[10px] uppercase tracking-widest text-white/40">
                  Table
                </label>
                {tables ? (
                  <select
                    value={status.tableName ?? ""}
                    onChange={(e) => {
                      const t = e.target.value || null;
                      setStatus((s) => (s ? { ...s, tableName: t } : s));
                    }}
                    className="mt-1 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white focus:outline-none focus:border-white/30"
                  >
                    <option value="">— Choose a table —</option>
                    {tables.map((t) => (
                      <option key={t.id} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    value={status.tableName ?? ""}
                    onChange={(e) =>
                      setStatus((s) =>
                        s ? { ...s, tableName: e.target.value || null } : s,
                      )
                    }
                    placeholder={
                      loadingTables ? "Loading tables…" : "Table name"
                    }
                    disabled={loadingTables}
                    className="mt-1 w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white placeholder:text-white/30 focus:outline-none focus:border-white/30"
                  />
                )}
              </div>
              <button
                type="button"
                onClick={() =>
                  saveConfig(status.baseId, status.tableName)
                }
                disabled={
                  savingConfig || !status.baseId || !status.tableName
                }
                className="rounded-lg bg-white px-4 py-2 text-sm font-medium text-black hover:bg-white/90 disabled:opacity-50"
              >
                {savingConfig ? "Saving…" : "Save"}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-white/50">
              {status.lastSyncedAt ? (
                <span>
                  Last synced{" "}
                  {new Date(status.lastSyncedAt).toLocaleString()}
                </span>
              ) : (
                <span>Never synced</span>
              )}
              {status.syncStatus === "error" && status.lastError ? (
                <span className="text-red-400">
                  Last error: {status.lastError}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={disconnect}
                className="rounded-lg border border-white/15 px-3 py-2 text-xs text-white/70 hover:text-white hover:bg-white/5"
              >
                Disconnect
              </button>
            </div>
          </div>
        )}

        {message ? (
          <div className="mt-3 text-xs text-green-400 whitespace-pre-wrap break-words">
            {message}
          </div>
        ) : null}
        {error ? (
          <div className="mt-3 text-xs text-red-400 whitespace-pre-wrap break-words">
            {error}
          </div>
        ) : null}
      </div>
    </section>
  );
}
