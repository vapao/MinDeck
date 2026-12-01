import type { TtsMode, TtsReference } from '@mindeck/shared'
import { canSummarizeSpeech, cleanSpeechText } from '@mindeck/shared/speech'

const rates = [1, 1.25, 1.5, 2]
type Track = { reference: TtsReference; key: string; title: string; loading: boolean; summarizing: boolean }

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

  function failed(error: Error, playback: boolean) {
    reset()
    reportError(error, playback)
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
    for (const event of ['timeupdate', 'durationchange', 'play', 'pause', 'loadedmetadata', 'ended']) {
      element.addEventListener(event, () => {
        if (navigator.mediaSession && track && !track.loading) navigator.mediaSession.playbackState = element.paused ? 'paused' : 'playing'
        update()
      })
    }
    element.addEventListener('error', () => {
      if (track && !track.loading && element.error) failed(new Error('The audio file could not be played. Select Read aloud to retry.'), true)
    })
    return element
  }

  async function start(reference: TtsReference, text: string) {
    reset()
    const element = sharedAudio()
    const current = { reference, key: JSON.stringify(reference), title: text.trim().replace(/^#+\s*/, '').split('\n')[0]!.slice(0, 90),
      loading: true, summarizing: defaultMode() === 'summary' && canSummarizeSpeech(cleanSpeechText(text)) }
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
    get audio() { return audio }, get track() { return track }, get rate() { return rate },
    select(reference: TtsReference, text: string) {
      if (track?.key === JSON.stringify(reference)) togglePlayback()
      else void start(reference, text)
    },
    leaveTopic(topicId: string) {
      if (track?.reference.source === 'room' && track.reference.topicId === topicId) reset()
    },
    close: reset,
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
