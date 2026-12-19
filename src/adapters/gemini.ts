// Gemini (gemini.google.com) site adapter.
//
// Chat-shaped — returns ChatConversation; framework derives filename
// and renders markdown.
//
// Gemini has no public API. The web app talks to an internal
// `batchexecute` RPC endpoint authenticated by the user's Google
// session cookies plus an XSRF token (`SNlM0e`) embedded in the app
// page HTML. Two RPCs matter here:
//   • MaZiqc — conversation list (cursor-paginated)
//   • hNvQHb — one conversation's turns (newest-first)
// The RPC ids and payload shapes are undocumented and can rotate when
// Google redeploys; the parsers below fail loudly on a shape they
// don't recognize rather than silently truncating the user's history.

import type {
  ChatSiteAdapter,
  ItemListPage,
  SiteSession,
} from '../framework/types.js';
import { classifyHttp, paced } from '../framework/rate-limit.js';
import type { ChatConversation, ChatMessage } from '../framework/chat.js';

const APP_URL = 'https://gemini.google.com/app';
const BATCH_URL = 'https://gemini.google.com/_/BardChatUi/data/batchexecute';
const LIST_RPC = 'MaZiqc';
const CONTENT_RPC = 'hNvQHb';

// The list endpoint caps a page at 100 conversations; ask for the cap
// so a full-history walk makes as few requests as possible. Items are
// handed to the framework 50 at a time (see listItems).
const LIST_PAGE_SIZE = 100;
const EMIT_PAGE_SIZE = 50;
// Turn cap for one conversation fetch. Far above any real chat; if the
// server still returns a continuation cursor we error instead of
// silently dropping the oldest turns.
const CONTENT_TURN_LIMIT = 1000;
// Runaway guard for list pagination (a repeating cursor would
// otherwise loop forever). 500 pages × 100 = 50k conversations.
const MAX_LIST_PAGES = 500;

const TOKEN_CACHE_KEY = 'gemini:page-tokens';
const TOKEN_TTL_MS = 15 * 60_000;
const META_CACHE_KEY = 'gemini:meta';
const LIST_STATE_KEY = 'gemini:list-state';

export interface GeminiConversationMeta {
  id: string; // bare id, no `c_` prefix
  title: string;
  updated_at: string; // ISO 8601
}

interface PageTokens {
  at: string; // SNlM0e XSRF token
  bl: string | null; // cfb2h build label
  sid: string | null; // FdrFJe session id
  fetched_at: number;
}

// ---------------------------------------------------------------------------
// Pure parsing helpers (exported for unit tests)
// ---------------------------------------------------------------------------

function isRecordArray(v: unknown): v is unknown[] {
  return Array.isArray(v);
}

// Gemini timestamps are [seconds, nanoseconds] tuples.
function tupleToIso(v: unknown): string | null {
  if (!isRecordArray(v)) return null;
  const seconds = v[0];
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return null;
  // Sanity window: reject the [0, 0] placeholders some turns carry.
  if (seconds < 1_000_000_000 || seconds > 4_102_444_800) return null;
  const nanos = typeof v[1] === 'number' ? v[1] : 0;
  return new Date(seconds * 1000 + Math.floor(nanos / 1e6)).toISOString();
}

function leafString(root: unknown, path: number[]): string | null {
  let cur: unknown = root;
  for (const i of path) {
    if (!isRecordArray(cur)) return null;
    cur = cur[i];
  }
  return typeof cur === 'string' ? cur : null;
}

function normalizeTitle(raw: unknown): string {
  if (typeof raw !== 'string') return 'Untitled';
  const title = raw.replace(/\s+/g, ' ').trim();
  return title || 'Untitled';
}

// Pull the session values the frontend embeds in the app page HTML.
// `at` (SNlM0e) is required for every RPC and is absent for signed-out
// / guest sessions, which is how probeSession detects sign-in state.
export function extractPageTokens(html: string): Omit<PageTokens, 'fetched_at'> | null {
  const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
  if (!at) return null;
  return {
    at,
    bl: html.match(/"cfb2h":"([^"]+)"/)?.[1] ?? null,
    sid: html.match(/"FdrFJe":"([^"]+)"/)?.[1] ?? null,
  };
}

// Decode a batchexecute response envelope. The body starts with a
// `)]}'` anti-hijacking prefix, then length-prefixed JSON chunks;
// each chunk is an array of rows and the row we want looks like
// ["wrb.fr", "<rpcId>", "<json-string payload>", ...]. Returns the
// parsed payload, or null when no row for `rpcId` is present.
export function parseBatchExecuteResponse(raw: string, rpcId: string): unknown | null {
  const body = raw.replace(/^\)\]\}'[^\n]*\n?/, '');
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) continue;
    let chunk: unknown;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecordArray(chunk)) continue;
    for (const row of chunk) {
      if (!isRecordArray(row) || row[0] !== 'wrb.fr' || row[1] !== rpcId) continue;
      const payload = row[2];
      if (typeof payload === 'string') {
        try {
          return JSON.parse(payload) as unknown;
        } catch {
          return null;
        }
      }
      if (payload == null) throwRpcError(row[5]);
      return payload ?? null;
    }
  }
  return null;
}

// A refused RPC answers with a null payload and an error at row[5]:
// [status, null, [[typeUrl, [code, null, message]], ...]]. Google's own
// message tells the user what to fix (for example "Review the updated
// Terms of Service to keep using Gemini. (1040)"), so pass it through.
// Without a message, returns and leaves the caller's missing-payload
// error in charge.
function throwRpcError(error: unknown): void {
  const details = isRecordArray(error) && isRecordArray(error[2]) ? error[2] : [];
  for (const detail of details) {
    const message = leafString(detail, [1, 2]);
    if (message) throw new Error(`Gemini: ${message}`);
  }
}

// Parse one MaZiqc list page: payload[1] is the next-page cursor,
// payload[2] the entries ([0] = "c_<id>", [1] = title,
// [5] = [seconds, nanos] timestamp). An empty collection (no pinned
// chats, say) comes back as a bare [], which is the last page.
export function parseListPayload(payload: unknown): {
  items: GeminiConversationMeta[];
  next_cursor: string | null;
} {
  if (isRecordArray(payload) && payload.length === 0) {
    return { items: [], next_cursor: null };
  }
  if (!isRecordArray(payload) || !isRecordArray(payload[2])) {
    throw new Error('Gemini conversation list returned an unrecognized shape');
  }
  const entries = payload[2];
  const items: GeminiConversationMeta[] = [];
  for (const entry of entries) {
    if (!isRecordArray(entry)) continue;
    const rawId = entry[0];
    if (typeof rawId !== 'string' || !rawId.startsWith('c_')) continue;
    const id = rawId.slice(2);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
    items.push({
      id,
      title: normalizeTitle(entry[1]),
      updated_at: tupleToIso(entry[5]) ?? new Date(0).toISOString(),
    });
  }
  if (entries.length > 0 && items.length === 0) {
    throw new Error('Gemini conversation list entries were unrecognized');
  }
  const cursor = payload[1];
  return {
    items,
    next_cursor: typeof cursor === 'string' && cursor.length > 0 ? cursor : null,
  };
}

// Parse an hNvQHb conversation payload: payload[0] is the turn array
// (newest-first), payload[1] a continuation cursor when more turns
// exist than were requested. Per turn, the prompt text lives at
// turn[2][0][0] and the response markdown at turn[3][0][0][1][0];
// the turn timestamp is a [seconds, nanos] tuple at turn[4]
// (occasionally turn[1]).
export function parseConversationPayload(payload: unknown): {
  messages: ChatMessage[];
  truncated: boolean;
} {
  if (!isRecordArray(payload) || !isRecordArray(payload[0])) {
    throw new Error('Gemini conversation returned an unrecognized shape');
  }
  const truncated = typeof payload[1] === 'string' && payload[1].length > 0;
  const messages: ChatMessage[] = [];
  // Server returns newest-first; reverse into chronological order.
  for (const turn of [...payload[0]].reverse()) {
    if (!isRecordArray(turn)) continue;
    const prompt = leafString(turn, [2, 0, 0])?.trim() ?? '';
    const response = leafString(turn, [3, 0, 0, 1, 0])?.trim() ?? '';
    if (!prompt && !response) continue;
    const created_at = tupleToIso(turn[4]) ?? tupleToIso(turn[1]);
    if (prompt) messages.push({ role: 'user', text: prompt, created_at });
    if (response) {
      messages.push({ role: 'assistant', text: response, created_at });
    } else if (prompt) {
      // Image-generation and similar turns carry a render tree instead
      // of markdown. Keep the turn visible rather than dropping it.
      messages.push({ role: 'assistant', text: '_[non-text response]_', created_at });
    }
  }
  return { messages, truncated };
}


// Session-storage cache helpers. Every cache here is best-effort:
// a storage failure degrades to a refetch, never a failed capture.
async function sessionGet<T>(key: string): Promise<T | null> {
  try {
    const obj = await chrome.storage.session.get(key);
    return (obj[key] as T | undefined) ?? null;
  } catch {
    return null;
  }
}

async function sessionSet(key: string, value: unknown): Promise<void> {
  try {
    if (value === null) await chrome.storage.session.remove(key);
    else await chrome.storage.session.set({ [key]: value });
  } catch {
    // Non-fatal: the next call just refetches.
  }
}

const byNewest = (
  a: GeminiConversationMeta,
  b: GeminiConversationMeta
): number => (a.updated_at < b.updated_at ? 1 : -1);

// ---------------------------------------------------------------------------
// Session tokens
// ---------------------------------------------------------------------------

async function getCachedTokens(): Promise<PageTokens | null> {
  const cached = await sessionGet<PageTokens>(TOKEN_CACHE_KEY);
  if (cached && Date.now() - cached.fetched_at < TOKEN_TTL_MS) return cached;
  return null;
}

async function setCachedTokens(tokens: PageTokens | null): Promise<void> {
  await sessionSet(TOKEN_CACHE_KEY, tokens);
}

// Fetch the app page and extract its session tokens. Returns null when
// the page carries no SNlM0e token (signed out / guest session).
async function fetchPageTokens(): Promise<PageTokens | null> {
  const res = await fetch(APP_URL, {
    headers: { accept: 'text/html' },
    credentials: 'include',
  });
  await classifyHttp(res, 'GET /app');
  const extracted = extractPageTokens(await res.text());
  if (!extracted) {
    await setCachedTokens(null);
    return null;
  }
  const tokens: PageTokens = { ...extracted, fetched_at: Date.now() };
  await setCachedTokens(tokens);
  return tokens;
}

async function getPageTokens(forceRefresh = false): Promise<PageTokens> {
  if (!forceRefresh) {
    const cached = await getCachedTokens();
    if (cached) return cached;
  }
  const tokens = await fetchPageTokens();
  if (!tokens) {
    throw new Error('Gemini session token not found — not signed in?');
  }
  return tokens;
}

// The frontend sends a request id that starts random and steps by
// 100000 per call. Mirror that shape; exact values don't matter.
let reqid = Math.floor(10_000 + Math.random() * 90_000);
function nextReqid(): number {
  const current = reqid;
  reqid += 100_000;
  return current;
}

// One batchexecute RPC. Every call goes through the per-site pacer so
// multi-request list walks keep the framework's request floor. A
// 400/401/403 usually means the cached page tokens rotated, so retry
// once with freshly fetched tokens before surfacing the error.
async function rpc(rpcId: string, args: unknown[]): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const tokens = await getPageTokens(attempt > 0);
    const params = new URLSearchParams({
      rpcids: rpcId,
      'source-path': '/app',
      _reqid: String(nextReqid()),
      rt: 'c',
    });
    if (tokens.bl) params.set('bl', tokens.bl);
    if (tokens.sid) params.set('f.sid', tokens.sid);
    const body = new URLSearchParams({
      'f.req': JSON.stringify([[[rpcId, JSON.stringify(args), null, 'generic']]]),
      at: tokens.at,
    });
    const res = await paced('gemini', () =>
      fetch(`${BATCH_URL}?${params.toString()}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'x-same-domain': '1',
        },
        body: body.toString(),
        credentials: 'include',
      })
    );
    if ((res.status === 400 || res.status === 401 || res.status === 403) && attempt === 0) {
      await res.text().catch(() => '');
      continue;
    }
    await classifyHttp(res, `POST batchexecute ${rpcId}`);
    const payload = parseBatchExecuteResponse(await res.text(), rpcId);
    if (payload === null) {
      // A missing payload is a failed/rotated RPC, not an empty
      // result — erroring keeps a partial history from looking done.
      throw new Error(`Gemini ${rpcId} returned no payload`);
    }
    return payload;
  }
  throw new Error(`Gemini ${rpcId} failed after token refresh`);
}

// ---------------------------------------------------------------------------
// Conversation metadata cache
//
// fetchConversation only receives an id, but the title and updated_at
// live in the list response. Cache what listItems emits in session
// storage (survives service-worker death) for fetchConversation.
// ---------------------------------------------------------------------------

async function cacheMeta(items: GeminiConversationMeta[]): Promise<void> {
  if (!items.length) return;
  const meta =
    (await sessionGet<Record<string, GeminiConversationMeta>>(META_CACHE_KEY)) ?? {};
  for (const item of items) meta[item.id] = item;
  await sessionSet(META_CACHE_KEY, meta);
}

async function getCachedMeta(id: string): Promise<GeminiConversationMeta | null> {
  const meta =
    await sessionGet<Record<string, GeminiConversationMeta>>(META_CACHE_KEY);
  return meta?.[id] ?? null;
}

// ---------------------------------------------------------------------------
// List merging
//
// MaZiqc serves two collections selected by args[2][0]: 0 (recent) and
// 1 (pinned). Neither alone is the full history, and they overlap, so
// listItems merge-walks both newest-first streams, deduping by id.
// The merge state (per-stream cursor + buffer, seen ids) lives in
// session storage; the framework cursor is just the emitted count, so
// a lost state (browser restart mid-run) can be rebuilt by re-walking
// and discarding that many items.
// ---------------------------------------------------------------------------

interface ListStreamState {
  selector: number;
  cursor: string | null;
  done: boolean;
  buffer: GeminiConversationMeta[];
  pages: number;
}

interface ListState {
  streams: [ListStreamState, ListStreamState];
  seen: string[];
  emitted: number;
}

function freshListState(): ListState {
  const stream = (selector: number): ListStreamState => ({
    selector,
    cursor: null,
    done: false,
    buffer: [],
    pages: 0,
  });
  return { streams: [stream(0), stream(1)], seen: [], emitted: 0 };
}

async function loadListState(): Promise<ListState | null> {
  return sessionGet<ListState>(LIST_STATE_KEY);
}

async function saveListState(state: ListState): Promise<void> {
  await sessionSet(LIST_STATE_KEY, state);
}

async function fetchStreamPage(stream: ListStreamState): Promise<void> {
  if (stream.pages >= MAX_LIST_PAGES) {
    throw new Error('Gemini conversation list exceeded the page limit');
  }
  const payload = await rpc(LIST_RPC, [
    LIST_PAGE_SIZE,
    stream.cursor,
    [stream.selector, null, 1],
  ]);
  const page = parseListPayload(payload);
  stream.pages += 1;
  if (page.items.length === 0 && page.next_cursor !== null) {
    // Cursor with no entries means an incomplete page, not the end.
    throw new Error('Gemini conversation list page was incomplete');
  }
  if (page.next_cursor !== null && page.next_cursor === stream.cursor) {
    throw new Error('Gemini conversation list cursor did not advance');
  }
  stream.cursor = page.next_cursor;
  stream.done = page.next_cursor === null;
  // Page-local newest-first sort; the merge assumes each stream is
  // ordered, and the server's per-page order isn't guaranteed.
  const sorted = page.items
    .slice()
    .sort(byNewest);
  stream.buffer.push(...sorted);
}

// Emit up to `limit` merged, deduped items from the two streams.
async function emitMerged(state: ListState, limit: number): Promise<GeminiConversationMeta[]> {
  const seen = new Set(state.seen);
  const out: GeminiConversationMeta[] = [];
  while (out.length < limit) {
    for (const stream of state.streams) {
      if (stream.buffer.length === 0 && !stream.done) {
        await fetchStreamPage(stream);
      }
    }
    const heads = state.streams
      .map((s) => s.buffer[0])
      .filter((h): h is GeminiConversationMeta => h !== undefined);
    if (heads.length === 0) break; // both streams exhausted
    heads.sort(byNewest);
    const next = heads[0]!;
    const owner = state.streams.find((s) => s.buffer[0] === next)!;
    owner.buffer.shift();
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    out.push(next);
  }
  state.seen = [...seen];
  state.emitted += out.length;
  return out;
}

function listExhausted(state: ListState): boolean {
  return state.streams.every((s) => s.done && s.buffer.length === 0);
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const geminiAdapter: ChatSiteAdapter = {
  id: 'gemini',
  label: 'Gemini',
  home_url: APP_URL,
  brand_color: '#4285f4',
  optional_origins: ['https://gemini.google.com/*'],
  kind: 'chat',

  async probeSession(): Promise<SiteSession> {
    try {
      // Always probe the live page (and refresh the token cache for
      // the capture that may follow) rather than trusting a cached
      // token from before a sign-out.
      // A fresh cached token means signed in moments ago; trust it
      // instead of refetching the whole app page on every popup open.
      const tokens = (await getCachedTokens()) ?? (await fetchPageTokens());
      // The app page doesn't reliably expose the account email, and
      // the popup only needs signed-in state.
      return { signedIn: tokens !== null, email: null };
    } catch {
      return { signedIn: false, email: null };
    }
  },

  async listItems(cursor: string | null): Promise<ItemListPage> {
    let state: ListState;
    if (cursor === null) {
      state = freshListState();
    } else {
      const emittedSoFar = Number.parseInt(cursor, 10);
      const loaded = await loadListState();
      if (loaded && loaded.emitted === emittedSoFar) {
        state = loaded;
      } else {
        // Merge state lost (browser restart) or stale: rebuild it by
        // re-walking both streams and discarding what was emitted.
        state = freshListState();
        if (Number.isFinite(emittedSoFar) && emittedSoFar > 0) {
          await emitMerged(state, emittedSoFar);
        }
      }
    }
    const items = await emitMerged(state, EMIT_PAGE_SIZE);
    await saveListState(state);
    await cacheMeta(items);
    return {
      items: items.map((it) => ({ id: it.id, updated_at: it.updated_at })),
      next_cursor: listExhausted(state) ? null : String(state.emitted),
      total: null,
    };
  },

  async fetchConversation(id: string): Promise<ChatConversation> {
    const bareId = id.replace(/^c_/, '');
    const payload = await rpc(CONTENT_RPC, [
      `c_${bareId}`,
      CONTENT_TURN_LIMIT,
      null,
      1,
      [1],
      [4],
      null,
      1,
    ]);
    const { messages, truncated } = parseConversationPayload(payload);
    if (truncated) {
      throw new Error(
        `Gemini conversation ${bareId} has more than ${CONTENT_TURN_LIMIT} turns; refusing a partial capture`
      );
    }
    if (messages.length === 0) {
      throw new Error(`Gemini conversation ${bareId} returned no messages`);
    }
    const meta = await getCachedMeta(bareId);
    const firstUser = messages.find((m) => m.role === 'user');
    const fallbackTitle = firstUser
      ? normalizeTitle(firstUser.text.slice(0, 80))
      : 'Untitled';
    return {
      site: 'gemini',
      conversation_id: bareId,
      title: meta?.title ?? fallbackTitle,
      url: `${APP_URL}/${bareId}`,
      created_at: messages[0]?.created_at ?? null,
      updated_at: meta?.updated_at ?? messages[messages.length - 1]?.created_at ?? null,
      messages,
    };
  },
};
