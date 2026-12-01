import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createReadAloudPlayer } from '../src/session/readAloudPlayer.ts'

const ref = entrySeq => ({ source: 'room', roomId: 'global', topicId: 'topic', entrySeq })
function fixture({ blockPlay = false } = {}) {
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
  }
  Object.assign(globalThis, { Audio, window: globalThis, localStorage: { getItem: () => null } })
  const calls = [], errors = []
  const player = createReadAloudPlayer(async reference => {
    calls.push(reference.entrySeq)
    assert.deepEqual(reference, ref(reference.entrySeq))
    return { id: String(reference.entrySeq) }
  }, () => 'full', error => errors.push(error))
  return { player, calls, errors }
}

test('切换音轨只播放最后选中的回复，重复选择可暂停和恢复', async () => {
  const { player, calls } = fixture()
  player.select(ref(1), 'first')
  player.select(ref(2), 'second')
  await settle()
  assert.equal(player.audio.src, '/api/tts/2/audio')
  player.select(ref(2), 'second')
  assert.equal(player.audio.paused, true)
  player.togglePlayback()
  assert.equal(player.audio.paused, false)
  assert.deepEqual(calls, [1, 2])
})

test('离开当前话题时停止朗读，迟到的合成不能重开播放条', async () => {
  const { player } = fixture()
  player.select(ref(1), 'first')
  player.leaveTopic('other')
  assert.equal(player.track.title, 'first')
  player.leaveTopic('topic')
  await settle()
  assert.equal(player.track, undefined)
  assert.equal(player.audio.paused, true)
})

test('浏览器要求播放手势时保留就绪音轨', async () => {
  const { player, errors } = fixture({ blockPlay: true })
  player.select(ref(1), 'first')
  await settle()
  assert.equal(player.track.loading, false)
  assert.equal(player.audio.paused, true)
  assert.deepEqual(errors, [])
})
