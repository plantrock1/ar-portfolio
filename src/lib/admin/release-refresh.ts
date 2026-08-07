// Client-side callers for the two release-mode data pulls, shared by the
// admin dashboard's refresh bar. Each returns a human-readable summary line
// and throws on failure, so the caller can run both and report each
// outcome independently.

export type AirtableSyncResult = {
  /** Summary line for the success banner. */
  summary: string;
  /** First row-level skip reason, if the sync partially failed. */
  rowError: string | null;
};

export async function syncAirtable(): Promise<AirtableSyncResult> {
  const res = await fetch("/api/admin/airtable/sync", { method: "POST" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "sync failed");

  let summary = `Synced. Fetched ${data.fetched}, upserted ${data.upserted}, removed ${data.removed}, skipped ${data.skipped}.`;
  if (data.diagnostic) {
    const d = data.diagnostic;
    const skipReasonStr = Object.entries(d.skipReasonCounts)
      .map(([r, n]) => `${n}× ${r}`)
      .join("; ");
    summary +=
      `\n\nSkipped past-date rows: ${d.skippedPastDates}. Row-error skips: ${skipReasonStr || "(none)"}.` +
      `\n\nAll Airtable columns seen (${d.allFieldNames.length}): ${d.allFieldNames.join(", ")}`;
  } else if (data.errors?.length && data.upserted < data.fetched) {
    summary += ` First skip reason: ${data.errors[0].reason}`;
  }

  return {
    summary,
    rowError: data.errors?.length ? data.errors[0].reason : null,
  };
}

export async function refreshLatestReleases(): Promise<string> {
  const res = await fetch("/api/cron/refresh-releases", { method: "POST" });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "refresh failed");
  return `Refreshed ${data.updated}/${data.total} artists' latest releases. ${data.skipped} skipped.`;
}
