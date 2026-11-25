import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createReadAloudPlayer } from '../src/session/readAloudPlayer.ts'

const ref = entrySeq => ({ source: 'room', roomId: 'global', entrySeq })
function fixture({ reject = [], blockPlay = false } = {}) {
  class Audio extends EventTarget {
    paused = true
    ended = false
    async play() {
      if (blockPlay && this.src.startsWith('/api/')) throw new DOMException('gesture required', 'NotAllowedError')
      this.paused = false
    }
    pause() { this.paused = true }
    removeAttribute() { this.src = '' }
    load() { this.ended = false }
    finish() { this.ended = this.paused = true; this.dispatchEvent(new Event('ended')) }
  }
  Object.assign(globalThis, { Audio, window: globalThis, localStorage: { getItem: () => null } })
  const calls = [], errors = []
  const player = createReadAloudPlayer(async reference => {
    calls.push(reference.entrySeq)
    assert.deepEqual(reference, ref(reference.entrySeq))
    if (reject.includes(reference.entrySeq)) throw Error('unreadable')
    return { id: String(reference.entrySeq) }
  }, () => 'full', error => errors.push(error))
  return { player, calls, errors, add: n => player.enqueue(ref(n), String(n)) }
}

test('开启前跳过，开启后串行合成，按引用去重，失败跳播，等待项最多十个', async () => {
  const { player, calls, errors, add } = fixture({ reject: [2] })
  add(20)
  player.toggleAuto()
  assert.match(player.audio.src, /^data:audio\/wav/)
  for (const n of [1, 1, 2, 2, ...Array.from({ length: 10 }, (_, i) => i + 3)]) add(n)
  assert.deepEqual(calls, [1])
  await settle()
  player.audio.finish()
  await settle()
  assert.deepEqual(calls, [1, 2, 3])
  for (let n = 4; n <= 11; n++) { player.audio.finish(); await settle() }
  player.audio.finish()
  add(2)
  assert.deepEqual(calls, Array.from({ length: 11 }, (_, i) => i + 1))
  assert.deepEqual(errors, [])
})

test('关闭开关只清等待项，手动选消息和关闭播放条也清队列，迟到的合成不能重开播放条', async () => {
  const { player, calls, add } = fixture()
  player.toggleAuto()
  add(1); add(2)
  player.toggleAuto()
  await settle()
  assert.equal(player.audio.paused, false)
  player.audio.finish()
  player.toggleAuto()
  add(3); add(4)
  player.select(ref(5), 'manual')
  await settle()
  player.audio.finish()
  add(6); add(7)
  player.close()
  await settle()
  assert.equal(player.track, undefined)
  assert.equal(player.audio.paused, true)
  assert.deepEqual(calls, [1, 3, 5, 6])
})

test('浏览器拒绝自动播放时保留就绪音轨和队列，等待用户恢复播放', async () => {
  const { player, errors, calls, add } = fixture({ blockPlay: true })
  player.toggleAuto()
  add(1); add(2)
  await settle()
  assert.equal(player.track.title, '1')
  assert.equal(player.track.loading, false)
  assert.equal(player.audio.paused, true)
  assert.deepEqual(calls, [1])
  assert.deepEqual(errors, [])
})
