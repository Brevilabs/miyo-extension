import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isProbeFresh,
  parseProbeCache,
  PROBE_SIGNED_IN_TTL_MS,
  PROBE_SIGNED_OUT_TTL_MS,
} from './probe-cache.js';

test('signed-in probe is fresh within its TTL, stale after', () => {
  const now = 1_000_000_000;
  assert.equal(isProbeFresh({ signedIn: true, checked_at: now }, now), true);
  assert.equal(
    isProbeFresh(
      { signedIn: true, checked_at: now - PROBE_SIGNED_IN_TTL_MS + 1 },
      now
    ),
    true
  );
  assert.equal(
    isProbeFresh(
      { signedIn: true, checked_at: now - PROBE_SIGNED_IN_TTL_MS },
      now
    ),
    false
  );
});

test('signed-out probe goes stale quickly so sign-in re-checks', () => {
  const now = 1_000_000_000;
  assert.equal(
    isProbeFresh(
      { signedIn: false, checked_at: now - PROBE_SIGNED_OUT_TTL_MS + 1 },
      now
    ),
    true
  );
  assert.equal(
    isProbeFresh(
      { signedIn: false, checked_at: now - PROBE_SIGNED_OUT_TTL_MS },
      now
    ),
    false
  );
});

test('missing or malformed cache entries are never fresh', () => {
  const now = 1_000_000_000;
  assert.equal(isProbeFresh(null, now), false);
  assert.equal(isProbeFresh(undefined, now), false);
  assert.deepEqual(parseProbeCache(null), {});
  assert.deepEqual(parseProbeCache('yes'), {});
  assert.deepEqual(
    parseProbeCache({
      gemini: { signedIn: true, checked_at: now },
      chatgpt: { signedIn: 'yes', checked_at: now },
      claude_ai: { signedIn: true },
    }),
    { gemini: { signedIn: true, checked_at: now } }
  );
});
