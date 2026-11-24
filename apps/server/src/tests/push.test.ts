import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Notice } from '@mindeck/shared';
import { createPush } from '../push';
import { openStore } from '../store/db';

test('presence always receives the notice; Spug uses the saved public host and the same target path', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.saveSecret(null, 'SPUG_PUSH_URL', null, '', 'https://push.invalid/test');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 200 }));
  const push = createPush(store);
  const notice: Notice = { key: 'room:global', path: '/room', roomId: 'global', kind: 'completed', title: '✅ Global Room', body: '**Done**' };
  const desktop = { send: t.mock.fn<(data: string) => void>() };
  const mobile = { send: t.mock.fn<(data: string) => void>() };
  push.presence(desktop, { device: 'desktop', foreground: false, locked: false }, 'mini.ts.net:8450');
  push.presence(mobile, { device: 'mobile', foreground: false, locked: false }, 'localhost:8004');
  push.send(notice);
  const frame = { ...notice, type: 'notice', body: 'Done' };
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
    content: '**Done**\n\n[Open in MinDeck](https://mini.ts.net:8450/room)' });
});
