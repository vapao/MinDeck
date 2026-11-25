import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openStream, retryStreams } from '../src/session/streamConnection.ts'

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] })
  const sockets = []
  class Socket {
    static CONNECTING = 0
    static OPEN = 1
    readyState = Socket.CONNECTING
    sent = []
    constructor() { sockets.push(this) }
    open() { this.readyState = Socket.OPEN; this.onopen() }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 2 } // 模拟无线网络半开，close 事件一直不来
  }
  Object.assign(globalThis, {
    WebSocket: Socket, window: new EventTarget(), location: new URL('http://localhost'),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
  })
  const events = []
  const stream = openStream({
    onOpen: () => events.push('open'),
    onDisconnect: () => events.push('disconnect'),
    onMessage: (msg) => events.push(msg.type),
  })
  t.after(() => stream.stop())
  return { stream, sockets, events, tick: (ms) => t.mock.timers.tick(ms), wake: () => window.dispatchEvent(new Event('focus')) }
}

test('接管半开连接后，迟到的旧回调不能投递事件、报断线或发起重连', (t) => {
  const { sockets, events, wake, tick } = fixture(t)
  const [old] = sockets
  old.open()
  const { onopen, onclose, onerror, onmessage } = old
  wake()
  assert.deepEqual(old.sent, [{ type: 'ping' }])
  tick(3000)
  assert.equal(sockets.length, 2)
  sockets[1].open()
  onclose()
  onerror()
  onopen()
  onmessage({ data: '{"type":"session.deleted"}' })
  tick(6000)
  assert.deepEqual(events, ['open', 'disconnect', 'open'])
  assert.equal(sockets.length, 2)
})

test('恢复时复用待确认的心跳，业务消息也能确认连接存活', (t) => {
  const { sockets, events, wake, tick } = fixture(t)
  sockets[0].open()
  tick(25_000)
  wake()
  window.dispatchEvent(new Event('pageshow'))
  assert.deepEqual(sockets[0].sent, [{ type: 'ping' }])
  sockets[0].onmessage({ data: '{"type":"notice"}' })
  tick(6000)
  assert.deepEqual(events, ['open', 'notice'])
  assert.equal(sockets.length, 1)
})

test('前台接管挂起的握手；手动重试取消退避，停止后不能复活', (t) => {
  const { stream, sockets, wake, tick } = fixture(t)
  tick(1600)
  wake()
  assert.equal(sockets.length, 2)
  tick(4600)
  assert.equal(sockets[1].readyState, 2)
  retryStreams()
  sockets[2].open()
  tick(6000)
  assert.equal(sockets.length, 3)
  stream.stop()
  wake()
  retryStreams()
  tick(30_000)
  assert.equal(sockets.length, 3)
})
