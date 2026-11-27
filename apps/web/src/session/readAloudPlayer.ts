import type { TtsMode, TtsReference } from '@mindeck/shared'
import { canSummarizeSpeech, cleanSpeechText } from '@mindeck/shared/speech'

const rates = [1, 1.25, 1.5, 2]
// 8 kHz、8 位 PCM 静音。直接在点击手势中播放，复用同一个媒体元素。
const silence = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA=='
type Reply = { reference: TtsReference; text: string }
type Track = { reference: TtsReference; key: string; title: string; loading: boolean; summarizing: boolean; automatic: boolean }

function mediaAction(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
  try { navigator.mediaSession?.setActionHandler(action, handler) } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotSupportedError')) throw error
  }
}

export function createReadAloudPlayer(
  synthesize: (reference: TtsReference) => Promise<{ id: string }>,
  defaultMode: () => TtsMode,
  reportError: (error: Error, playback: boolean) => void,
) {
  const listeners = new Set<() => void>()
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  let revision = 0
  function update() { revision++; listeners.forEach(fn => fn()) }
  const storedRate = Number(localStorage.getItem('readAloudRate'))
  let rate = rates.includes(storedRate) ? storedRate : 1
  let audio: HTMLAudioElement | undefined
  let track: Track | undefined
  let autoRead = false
  const queue: Reply[] = []
  const seen = new Set<string>()

  function reset() {
    track = undefined
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    if (navigator.mediaSession) {
      navigator.mediaSession.metadata = null
      navigator.mediaSession.playbackState = 'none'
      for (const action of ['play', 'pause', 'seekto'] as const) mediaAction(action, null)
    }
    update()
  }

  function next() {
    const reply = queue.shift()
    if (reply) void start(reply, true)
  }

  function failed(error: Error, playback: boolean) {
    const automatic = track?.automatic
    reset()
    next()
    if (!automatic) reportError(error, playback)
  }

  async function play() {
    const current = track
    try { await audio?.play() } catch (error) {
      if (track !== current) return
      if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name)) { update(); return }
      failed(error as Error, true)
    }
  }

  function sharedAudio() {
    if (audio) return audio
    const element = new Audio()
    audio = element
    for (const event of ['timeupdate', 'durationchange', 'play', 'pause', 'loadedmetadata']) {
      element.addEventListener(event, () => {
        if (navigator.mediaSession && track && !track.loading) navigator.mediaSession.playbackState = element.paused ? 'paused' : 'playing'
        update()
      })
    }
    element.addEventListener('ended', () => {
      if (!track || track.loading || !element.ended) return
      next()
      update()
    })
    element.addEventListener('error', () => {
      if (track && !track.loading && element.error) failed(new Error('The audio file could not be played. Select Read aloud to retry.'), true)
    })
    return element
  }

  async function start({ reference, text }: Reply, automatic: boolean) {
    reset()
    const element = sharedAudio()
    const current = {       reference, key: JSON.stringify(reference), title: text.trim().replace(/^#+\s*/, '').split('\n')[0]!.slice(0, 90),
      loading: true, summarizing: defaultMode() === 'summary' && canSummarizeSpeech(cleanSpeechText(text)), automatic }
    track = current
    update()
    const timer = current.summarizing ? window.setTimeout(() => {
      if (track === current) { current.summarizing = false; update() }
    }, 2500) : undefined
    try {
      const { id } = await synthesize(reference)
      if (track !== current) return
      element.src = '/api/tts/' + id + '/audio'
      element.defaultPlaybackRate = rate
      element.playbackRate = rate
      current.loading = false
      if (navigator.mediaSession) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: current.title, artist: 'MinDeck' })
        navigator.mediaSession.playbackState = 'paused'
        mediaAction('play', () => void play())
        mediaAction('pause', () => element.pause())
        mediaAction('seekto', ({ seekTime }) => { if (seekTime !== undefined) element.currentTime = seekTime })
      }
      update()
      void play()
    } catch (error) {
      if (track === current) failed(error as Error, false)
    } finally { window.clearTimeout(timer) }
  }

  function togglePlayback() {
    if (!audio || !track || track.loading) return
    if (audio.paused) void play()
    else audio.pause()
  }

  return {
    subscribe, version: () => revision,
    get autoRead() { return autoRead }, get audio() { return audio }, get track() { return track }, get rate() { return rate },
    toggleAuto() {
      autoRead = !autoRead
      if (!autoRead) { queue.length = 0; seen.clear() }
      else if (!track) {
        const element = sharedAudio()
        element.src = silence
        void element.play().catch((error: Error) => {
          if (!['NotAllowedError', 'AbortError'].includes(error.name)) reportError(error, true)
        })
      }
      update()
    },
    enqueue(reference: TtsReference, text: string) {
      if (!autoRead || !text.trim()) return
      const key = JSON.stringify(reference)
      if (seen.has(key) || track?.key === key || queue.length >= 10) return
      seen.add(key)
      if (track && (track.loading || !audio?.ended)) queue.push({ reference, text })
      else void start({ reference, text }, true)
    },
    select(reference: TtsReference, text: string) {
      queue.length = 0
      if (track?.key === JSON.stringify(reference)) togglePlayback()
      else void start({ reference, text }, false)
    },
    leaveTopic(topicId: string) {
      const belongs = (ref: TtsReference) => ref.source === 'room' && ref.topicId === topicId
      for (let i = queue.length - 1; i >= 0; i--) {
        if (belongs(queue[i]!.reference)) queue.splice(i, 1)
      }
      if (track && belongs(track.reference)) { reset(); next() }
    },
    close() { queue.length = 0; reset() },
    togglePlayback,
    seek(seconds: number) { if (audio) { audio.currentTime = seconds; update() } },
    cycleRate() {
      rate = rates[(rates.indexOf(rate) + 1) % rates.length]!
      if (audio) audio.playbackRate = rate
      localStorage.setItem('readAloudRate', String(rate))
      update()
    },
  }
}
