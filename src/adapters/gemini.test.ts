import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractPageTokens,
  parseBatchExecuteResponse,
  parseConversationPayload,
  parseListPayload,
} from './gemini.js';

// Synthetic fixtures mirroring the observed batchexecute shapes:
// list entries are [c_<id>, title, pinned, ..., [seconds, nanos]] and
// turns carry prompt at [2][0][0], response markdown at [3][0][0][1][0],
// timestamp tuple at [4].

const TS = 1_780_000_000; // 2026-05-28T20:26:40Z

function wrapRpc(rpcId: string, payload: unknown): string {
  const row = JSON.stringify([['wrb.fr', rpcId, JSON.stringify(payload), null, null, 'generic']]);
  return `)]}'\n\n${Buffer.byteLength(row)}\n${row}\n10\n[["di",7]]\n`;
}

function mkTurn(prompt: string | null, response: string | null, ts = TS): unknown[] {
  return [
    [['c_abc', 'r_1']],
    null,
    prompt === null ? null : [[prompt]],
    response === null ? null : [[[null, [response]]]],
    [ts, 0],
  ];
}

test('extractPageTokens pulls SNlM0e, cfb2h, and FdrFJe from app HTML', () => {
  const html = '<script>window.WIZ_global_data={"SNlM0e":"at-token","cfb2h":"boq_build_1","FdrFJe":"sid-1"};</script>';
  assert.deepEqual(extractPageTokens(html), {
    at: 'at-token',
    bl: 'boq_build_1',
    sid: 'sid-1',
  });
});

test('extractPageTokens returns null without SNlM0e (signed out)', () => {
  assert.equal(extractPageTokens('<html>sign in</html>'), null);
});

test('parseBatchExecuteResponse decodes the wrb.fr row for the rpc id', () => {
  const payload = [null, 'CURSOR', [['c_0123456789abcdef', 'Hi', 0, null, null, [TS, 0]]]];
  assert.deepEqual(parseBatchExecuteResponse(wrapRpc('MaZiqc', payload), 'MaZiqc'), payload);
});

test('parseBatchExecuteResponse returns null for a missing rpc id', () => {
  assert.equal(parseBatchExecuteResponse(wrapRpc('MaZiqc', []), 'hNvQHb'), null);
  assert.equal(parseBatchExecuteResponse('not an envelope', 'MaZiqc'), null);
});

test('parseBatchExecuteResponse passes through the message of a refused rpc', () => {
  const refused = (error: unknown): string =>
    `)]}'\n\n${JSON.stringify([['wrb.fr', 'MaZiqc', null, null, null, error, 'generic']])}\n`;
  const terms = 'Review the updated Terms of Service to keep using Gemini. (1040)';
  assert.throws(
    () =>
      parseBatchExecuteResponse(
        refused([9, null, [['type.googleapis.com/assistant.boq.bard.application.BardErrorInfo', [1040, null, terms]]]]),
        'MaZiqc'
      ),
    { message: `Gemini: ${terms}` }
  );
  assert.equal(parseBatchExecuteResponse(refused([7]), 'MaZiqc'), null);
});

test('parseListPayload maps entries and cursor', () => {
  const page = parseListPayload([
    null,
    'NEXT',
    [
      ['c_0123456789abcdef', '  First\nchat ', 1, null, null, [TS, 500_000_000]],
      ['c_fedcba9876543210', 'Second', 0, null, null, [TS - 60, 0]],
      ['not-an-id', 'Skipped', 0],
    ],
  ]);
  assert.equal(page.next_cursor, 'NEXT');
  assert.deepEqual(page.items, [
    {
      id: '0123456789abcdef',
      title: 'First chat',
      updated_at: new Date(TS * 1000 + 500).toISOString(),
    },
    {
      id: 'fedcba9876543210',
      title: 'Second',
      updated_at: new Date((TS - 60) * 1000).toISOString(),
    },
  ]);
});

test('parseListPayload ends pagination on a null cursor', () => {
  const page = parseListPayload([null, null, [['c_0123456789abcdef', 'Only', 0, null, null, [TS, 0]]]]);
  assert.equal(page.next_cursor, null);
  assert.equal(page.items.length, 1);
});

test('parseListPayload reads a bare [] as an empty last page', () => {
  // Observed for the pinned collection of an account with no pinned chats.
  assert.deepEqual(parseListPayload([]), { items: [], next_cursor: null });
});

test('parseListPayload throws on an unrecognized shape', () => {
  assert.throws(() => parseListPayload(null), /unrecognized shape/);
  assert.throws(() => parseListPayload([null, null, 'nope']), /unrecognized shape/);
  assert.throws(() => parseListPayload([null, null, [['bogus', 'x']]]), /entries were unrecognized/);
});

test('parseConversationPayload reverses turns into chronological messages', () => {
  const { messages, truncated } = parseConversationPayload([
    [mkTurn('Q2', 'A2', TS + 60), mkTurn('Q1', '**A1**', TS)],
    null,
  ]);
  assert.equal(truncated, false);
  assert.deepEqual(
    messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Q1'],
      ['assistant', '**A1**'],
      ['user', 'Q2'],
      ['assistant', 'A2'],
    ]
  );
  assert.equal(messages[0]?.created_at, new Date(TS * 1000).toISOString());
});

test('parseConversationPayload flags truncation via continuation cursor', () => {
  const { truncated } = parseConversationPayload([[mkTurn('Q', 'A')], 'CURSOR']);
  assert.equal(truncated, true);
});

test('parseConversationPayload keeps non-text responses as a placeholder', () => {
  const { messages } = parseConversationPayload([[mkTurn('Draw a cat', null)], null]);
  assert.deepEqual(
    messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Draw a cat'],
      ['assistant', '_[non-text response]_'],
    ]
  );
});

test('parseConversationPayload skips empty turns and throws on bad shape', () => {
  const { messages } = parseConversationPayload([[mkTurn(null, null), mkTurn('Q', 'A')], null]);
  assert.equal(messages.length, 2);
  assert.throws(() => parseConversationPayload(null), /unrecognized shape/);
  assert.throws(() => parseConversationPayload(['nope']), /unrecognized shape/);
});
