// Service worker entry.
//
// Responsibilities:
//
//   1. Snapshot building. The popup asks for a snapshot; we answer
//      from the cached session probes (no network on the open path)
//      and re-probe in the background when a cache entry is stale.
//
//   2. Capture dispatch. The popup tells us to capture a site; we own
//      the run so it survives popup-close. Progress streams back over
//      the port. Cancel is a flag read by the capture loop's
//      shouldStop hook.
//
//   3. Badge animation while a run is in flight.
//
//   4. Miyo Desktop sync (src/miyo-link.ts). When enabled, session
//      cookies are pushed to the local Miyo service on init, on a
//      periodic alarm, and on cookie changes.

import { ADAPTERS, getAdapter } from '../adapters/index.js';
import { disableMiyoSync, enableMiyoSync, initMiyoLink } from '../miyo-link.js';
import { captureToStore } from '../framework/capture.js';
import { IdbStore } from '../framework/capture-store.js';
import { clearItems } from '../framework/store.js';
import {
  clearPendingRun,
  readPendingRun,
  updatePendingRun,
  writePendingRun,
} from '../framework/run-state.js';
import type {
  PopupSnapshot,
  SiteAdapter,
  SiteId,
  SiteRow,
  SiteSession,
  TimeRange,
} from '../framework/types.js';
import { DEFAULT_TIME_RANGE } from '../framework/types.js';
import {
  isProbeFresh,
  parseProbeCache,
  type ProbeCacheEntry,
} from '../framework/probe-cache.js';

// Convert a TimeRange to an epoch-ms window [sinceMs, untilMs) for
// capture filtering. Either bound may be null for open-ended.
//
// Presets are now-relative: untilMs is open-ended (null) so newly
// arrived items are included. Custom uses an inclusive end date:
// untilMs is set to the day *after* `untilISODate` at 00:00 local, so
// the user-picked end date is fully included in the window.
function rangeToWindow(range: TimeRange): {
  sinceMs: number | null;
  untilMs: number | null;
} {
  const DAY_MS = 86_400_000;
  if (range.kind === 'custom') {
    const sinceMs = Date.parse(`${range.sinceISODate}T00:00`);
    const untilStart = new Date(`${range.untilISODate}T00:00`);
    const untilMs = Number.isFinite(untilStart.getTime())
      ? untilStart.getTime() + DAY_MS // exclusive upper = start of next day
      : null;
    return {
      sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
      untilMs,
    };
  }
  const now = Date.now();
  let sinceMs: number | null;
  switch (range.preset) {
    case '24h':
      sinceMs = now - DAY_MS;
      break;
    case '7d':
      sinceMs = now - 7 * DAY_MS;
      break;
    case '30d':
      sinceMs = now - 30 * DAY_MS;
      break;
    case '90d':
      sinceMs = now - 90 * DAY_MS;
      break;
    case 'all':
      sinceMs = null;
      break;
  }
  return { sinceMs, untilMs: null };
}

// ──────────────────────────────────────────────────────────────────
// Snapshot
// ──────────────────────────────────────────────────────────────────

async function probeSession(adapter: SiteAdapter): Promise<SiteSession> {
  try {
    return await adapter.probeSession();
  } catch {
    return { signedIn: false, email: null };
  }
}

// Probing a site is a network round trip — for Gemini, fetching the
// whole app page — far too slow to sit on the popup-open path,
// especially from a cold service worker. So snapshots answer from
// this cache (storage.local, survives SW death and browser restarts)
// and the popup requests a background re-probe only when a cached
// answer is stale. See probe-cache.ts for the TTL policy.
const PROBE_CACHE_KEY = 'session_probes';

async function readProbeCache(): Promise<Record<string, ProbeCacheEntry>> {
  try {
    const obj = await chrome.storage.local.get(PROBE_CACHE_KEY);
    return parseProbeCache(obj[PROBE_CACHE_KEY]);
  } catch {
    return {};
  }
}

async function writeProbeCache(
  entries: Record<string, boolean>
): Promise<void> {
  try {
    const cache = await readProbeCache();
    const now = Date.now();
    for (const [siteId, signedIn] of Object.entries(entries)) {
      cache[siteId] = { signedIn, checked_at: now };
    }
    await chrome.storage.local.set({ [PROBE_CACHE_KEY]: cache });
  } catch {
    // Non-fatal: next open just re-probes.
  }
}

function buildRow(
  adapter: SiteAdapter,
  session: SiteSession | null,
  sessionStale: boolean
): SiteRow {
  return {
    id: adapter.id,
    label: adapter.label,
    home_url: adapter.home_url,
    brand_color: adapter.brand_color ?? null,
    // The account email never enters the popup snapshot — it is
    // sensitive, unused by the UI, and the snapshot is persisted to
    // chrome.storage.local.
    session: session ? { signedIn: session.signedIn, email: null } : null,
    session_stale: sessionStale,
  };
}

function persistSnapshot(
  sites: SiteRow[],
  pendingRun: PopupSnapshot['pending_run']
): PopupSnapshot {
  const snapshot: PopupSnapshot = { sites, pending_run: pendingRun };
  void chrome.storage.local.set({ last_snapshot: snapshot });
  return snapshot;
}

// Fast path: no network. Session state comes from the probe cache;
// session_stale tells the popup to ask for a background re-probe.
async function buildSnapshot(): Promise<PopupSnapshot> {
  const [cache, pendingRun] = await Promise.all([
    readProbeCache(),
    readPendingRun(),
  ]);
  const now = Date.now();
  const sites = ADAPTERS.map((adapter) => {
    const entry = cache[adapter.id] ?? null;
    const session: SiteSession | null = entry
      ? { signedIn: entry.signedIn, email: null }
      : null;
    return buildRow(adapter, session, !isProbeFresh(entry, now));
  });
  return persistSnapshot(sites, pendingRun);
}

// Slow path: real probes, then a fresh snapshot. Concurrent requests
// share one probe round so popup init + refresh can't double-fetch.
let probeInFlight: Promise<PopupSnapshot> | null = null;

function probeAndSnapshot(): Promise<PopupSnapshot> {
  probeInFlight ??= (async () => {
    const [sessions, pendingRun] = await Promise.all([
      Promise.all(ADAPTERS.map((a) => probeSession(a))),
      readPendingRun(),
    ]);
    await writeProbeCache(
      Object.fromEntries(ADAPTERS.map((a, i) => [a.id, sessions[i]!.signedIn]))
    );
    return persistSnapshot(
      ADAPTERS.map((a, i) => buildRow(a, sessions[i] ?? null, false)),
      pendingRun
    );
  })().finally(() => {
    probeInFlight = null;
  });
  return probeInFlight;
}

// ──────────────────────────────────────────────────────────────────
// Toolbar badge — capture-in-progress indicator
// ──────────────────────────────────────────────────────────────────

const BADGE_FRAMES = ['•', '• •', '• • •'];
const BADGE_FRAME_MS = 450;
const BADGE_COLOR = '#0f766e';

let badgeAnimationTimer: ReturnType<typeof setInterval> | null = null;

function showBadge(label: string): void {
  void chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  void chrome.action.setTitle({ title: `Miyo Capture — capturing ${label}…` });
  let frame = 0;
  void chrome.action.setBadgeText({ text: BADGE_FRAMES[frame]! });
  if (badgeAnimationTimer !== null) clearInterval(badgeAnimationTimer);
  badgeAnimationTimer = setInterval(() => {
    frame = (frame + 1) % BADGE_FRAMES.length;
    void chrome.action.setBadgeText({ text: BADGE_FRAMES[frame]! });
  }, BADGE_FRAME_MS);
}

function clearBadge(): void {
  if (badgeAnimationTimer !== null) {
    clearInterval(badgeAnimationTimer);
    badgeAnimationTimer = null;
  }
  void chrome.action.setBadgeText({ text: '' });
  void chrome.action.setTitle({ title: 'Miyo Capture' });
}

// Defensive: on SW wake-up, runningRun is null but the badge state
// is owned by the browser and may have survived a previous instance's
// death. Clear it once at module load.
clearBadge();

// Miyo Desktop sync listeners — must register at module load so they
// survive SW restarts.
initMiyoLink();

// ──────────────────────────────────────────────────────────────────
// Capture run dispatch
// ──────────────────────────────────────────────────────────────────

interface RunningRun {
  siteId: SiteId;
  subscribers: Set<chrome.runtime.Port>;
  progress: { phase: 'listing' | 'fetching'; completed: number; total: number | null };
  cancelRequested: boolean;
}

let runningRun: RunningRun | null = null;

function broadcast(entry: RunningRun, msg: unknown): void {
  for (const port of entry.subscribers) {
    try {
      port.postMessage(msg);
    } catch {
      // Subscriber gone; cleanup happens via onDisconnect.
    }
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'snapshot') {
        // Fast, cache-only — never blocks popup open on a probe.
        sendResponse(await buildSnapshot());
        return;
      }
      if (msg?.type === 'probe-session') {
        // Background re-probe requested after first paint.
        sendResponse(await probeAndSnapshot());
        return;
      }
      if (msg?.type === 'miyo-sync-set') {
        if (msg.enabled === true) await enableMiyoSync();
        else await disableMiyoSync();
        sendResponse({ ok: true });
        return;
      }
      sendResponse({ error: 'unknown_message' });
    } catch (err) {
      sendResponse({ error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'capture') return;

  const safePost = (msg: unknown): void => {
    try {
      port.postMessage(msg);
    } catch {
      // already gone
    }
  };

  port.onDisconnect.addListener(() => {
    if (runningRun) runningRun.subscribers.delete(port);
  });

  port.onMessage.addListener((msg) => {
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as {
      type?: string;
      site?: string;
      range?: TimeRange;
    };

    if (m.type === 'cancel' && typeof m.site === 'string') {
      if (runningRun && runningRun.siteId === m.site) {
        runningRun.cancelRequested = true;
      }
      return;
    }

    if (m.type === 'discard') {
      void (async () => {
        if (runningRun) {
          runningRun.cancelRequested = true;
        }
        const run = await readPendingRun();
        if (run) {
          await clearItems(run.siteId);
          await clearPendingRun();
        }
      })();
      return;
    }

    if (m.type === 'attach' && typeof m.site === 'string') {
      if (runningRun && runningRun.siteId === m.site) {
        runningRun.subscribers.add(port);
        safePost({
          type: 'progress',
          site: m.site,
          phase: runningRun.progress.phase,
          completed: runningRun.progress.completed,
          total: runningRun.progress.total,
        });
      } else {
        safePost({ type: 'not_running', site: m.site });
      }
      return;
    }

    const isStart = m.type === 'start' && typeof m.site === 'string';
    const isResume = m.type === 'resume';
    if (!isStart && !isResume) return;

    void (async () => {
      let siteId: SiteId;
      let range: TimeRange | null;

      if (isResume) {
        const run = await readPendingRun();
        if (!run) {
          safePost({
            type: 'done',
            site: '',
            result: { kind: 'aborted', reason: 'no_pending_run' },
          });
          return;
        }
        siteId = run.siteId;
        range = run.range;
        await writePendingRun({ ...run, status: 'capturing' });
      } else {
        siteId = m.site as SiteId;
        range = m.range ?? null;
      }

      const adapter = getAdapter(siteId);
      if (!adapter) {
        safePost({
          type: 'done',
          site: siteId,
          result: { kind: 'aborted', reason: 'unknown_site' },
        });
        return;
      }

      // Reattach if this site is already running.
      if (runningRun && runningRun.siteId === adapter.id) {
        runningRun.subscribers.add(port);
        safePost({
          type: 'progress',
          site: adapter.id,
          phase: runningRun.progress.phase,
          completed: runningRun.progress.completed,
          total: runningRun.progress.total,
        });
        return;
      }

      if (runningRun) {
        safePost({
          type: 'done',
          site: adapter.id,
          result: { kind: 'aborted', reason: 'busy' },
        });
        return;
      }

      if (!isResume) {
        const existing = await readPendingRun();
        if (existing) {
          safePost({
            type: 'done',
            site: adapter.id,
            result: { kind: 'aborted', reason: 'pending_run_exists' },
          });
          return;
        }
        const usedRange: TimeRange = range ?? DEFAULT_TIME_RANGE;
        await writePendingRun({
          siteId: adapter.id,
          range: usedRange,
          started_at: Date.now(),
          status: 'capturing',
          written: 0,
          errors: 0,
          cursor: null,
        });
        range = usedRange;
      }

      const resumeFrom = isResume ? (await readPendingRun())?.written ?? 0 : 0;
      const entry: RunningRun = {
        siteId: adapter.id,
        subscribers: new Set([port]),
        progress: {
          phase: 'listing',
          completed: resumeFrom,
          total: null,
        },
        cancelRequested: false,
      };
      runningRun = entry;
      showBadge(adapter.label);

      // MV3 kills an idle service worker after ~30s; paced capture
      // requests can leave gaps longer than that, which surfaced as
      // an interrupted run offering Resume on next popup open. A
      // periodic extension-API call resets the idle timer (Chrome
      // 116+) for the duration of the run.
      const keepAlive = setInterval(() => {
        void chrome.storage.local.get('pending_run');
      }, 20_000);

      try {
        const callbacks = {
          onProgress: ({
            phase,
            completed,
            total,
            note,
          }: {
            phase: 'listing' | 'fetching';
            completed: number;
            total: number | null;
            note?: string;
          }) => {
            entry.progress = { phase, completed, total };
            broadcast(entry, {
              type: 'progress',
              site: adapter.id,
              phase,
              completed,
              total,
              note,
            });
          },
          shouldStop: () => (entry.cancelRequested ? 'cancelled' : null),
        };

        const usedRange: TimeRange = range ?? DEFAULT_TIME_RANGE;
        const { sinceMs, untilMs } = rangeToWindow(usedRange);

        const store = new IdbStore(adapter.id);
        const result = await captureToStore(adapter, store, sinceMs, untilMs, callbacks);

        // 'ready' is the popup's signal to zip the buffer + clear.
        // User-Stop wipes everything; other aborts (e.g. signed_out)
        // leave the record so the user can Resume.
        if (result.kind === 'completed') {
          await updatePendingRun({
            status: 'ready',
            written: result.written,
            errors: result.errors,
          });
        } else if (result.reason === 'cancelled') {
          await clearItems(adapter.id);
          await clearPendingRun();
        }

        if (result.kind === 'completed') {
          void writeProbeCache({ [adapter.id]: true });
        } else if (result.reason === 'signed_out') {
          void writeProbeCache({ [adapter.id]: false });
        }
        broadcast(entry, { type: 'done', site: adapter.id, result });
      } catch (err) {
        broadcast(entry, {
          type: 'done',
          site: adapter.id,
          result: {
            kind: 'aborted',
            reason: err instanceof Error ? err.message : String(err),
          },
        });
      } finally {
        clearInterval(keepAlive);
        if (runningRun === entry) runningRun = null;
        clearBadge();
      }
    })();
  });
});
