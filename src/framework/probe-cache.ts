// Session-probe cache policy.
//
// Probing a site means a network round trip — for Gemini, fetching
// the whole app page to look for a session token. The popup must
// never wait on that, so the background caches the last probe result
// per site in chrome.storage.local and answers snapshots from it,
// re-probing in the background only when a cached answer is stale.
//
// A signed-in result is trusted for a while (sign-out mid-window is
// caught by the capture itself, which probes for real). A signed-out
// result goes stale almost immediately so signing in and reopening
// the popup re-checks right away.

export interface ProbeCacheEntry {
  signedIn: boolean;
  checked_at: number; // epoch ms
}

export const PROBE_SIGNED_IN_TTL_MS = 10 * 60_000;
export const PROBE_SIGNED_OUT_TTL_MS = 30_000;

export function isProbeFresh(
  entry: ProbeCacheEntry | null | undefined,
  now: number
): boolean {
  if (!entry || typeof entry.checked_at !== 'number') return false;
  const ttl = entry.signedIn
    ? PROBE_SIGNED_IN_TTL_MS
    : PROBE_SIGNED_OUT_TTL_MS;
  return now - entry.checked_at < ttl;
}

export function parseProbeCacheEntry(raw: unknown): ProbeCacheEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as { signedIn?: unknown; checked_at?: unknown };
  if (typeof r.signedIn !== 'boolean') return null;
  if (typeof r.checked_at !== 'number' || !Number.isFinite(r.checked_at)) {
    return null;
  }
  return { signedIn: r.signedIn, checked_at: r.checked_at };
}

// The stored shape is a map keyed by site id; malformed entries are
// dropped rather than failing the whole cache.
export function parseProbeCache(
  raw: unknown
): Record<string, ProbeCacheEntry> {
  if (typeof raw !== 'object' || raw === null) return {};
  const out: Record<string, ProbeCacheEntry> = {};
  for (const [siteId, value] of Object.entries(raw)) {
    const entry = parseProbeCacheEntry(value);
    if (entry) out[siteId] = entry;
  }
  return out;
}
