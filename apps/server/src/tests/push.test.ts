import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Notice } from '@mindeck/shared';
import { markdownPreview } from '../markdown-preview';
import { createPush } from '../push';
import { openStore } from '../store/db';

test('presence always receives the notice; Spug uses the saved public host and the same target path', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.saveSecret(null, 'SPUG_PUSH_URL', null, '', 'https://push.invalid/test');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 200 }));
  const push = createPush(store);
  const notice: Notice = { key: 'room:global', path: '/room', roomId: 'global', kind: 'completed', title: '✅ Global Room', body: `**[Done](file:///tmp/result.md)**\n${'好'.repeat(140)}` };
  const desktop = { send: t.mock.fn<(data: string) => void>() };
  const mobile = { send: t.mock.fn<(data: string) => void>() };
  push.presence(desktop, { device: 'desktop', foreground: false, locked: false }, 'mini.ts.net:8450');
  push.presence(mobile, { device: 'mobile', foreground: false, locked: false }, 'localhost:8004');
  push.send(notice);
  const frame = { ...notice, type: 'notice', body: 'Done ' + '好'.repeat(114) + '…' };
  for (const socket of [desktop, mobile]) assert.deepEqual(JSON.parse(socket.send.mock.calls[0].arguments[0]), frame);
  assert.equal(fetch.mock.callCount(), 0);

  push.presence(desktop, { device: 'desktop', foreground: false, locked: true }, '[::1]:8004');
  push.presence(mobile, { device: 'mobile', foreground: true, locked: false }, '127.0.0.1:8004');
  push.send(notice);
  assert.equal(fetch.mock.callCount(), 0);
  push.leave(mobile);
  push.send(notice);
  assert.equal(fetch.mock.callCount(), 1);
  const [, options] = fetch.mock.calls[0].arguments;
  assert.deepEqual(JSON.parse(String(options?.body)), { channel: 'app', type: 'markdown', title: notice.title,
    content: `${notice.body}\n\n[Open in MinDeck](https://mini.ts.net:8450/room)` });
});

test('Markdown previews keep labels and code content, collapse whitespace and truncate at 120 characters', () => {
  const markdown = ['# **Report**', '- [spec](file:///tmp/report.md)', '1. _verified_', '~~~txt', 'two   words', '~~~'].join('\n');
  assert.equal(markdownPreview(markdown), 'Report spec verified two words');
  const limit = '字'.repeat(118) + '🚀';
  assert.equal(markdownPreview(limit + '!'), limit + '!');
  assert.equal(markdownPreview(limit + '!!'), limit + '…');
});
