import { createContext, use, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Headphones, LoaderCircle, Pause, Play, Volume2, X } from 'lucide-react'
import { defaultTts, type Settings, type TtsReference } from '@mindeck/shared'
import { api } from '../api'
import { navigate } from '../router'
import { createReadAloudPlayer } from '../session/readAloudPlayer'
import { dialog } from './Dialog'
import icons from '../styles/IconButton.module.css'
import styles from './ReadAloud.module.css'

const ReadAloudContext = createContext<ReturnType<typeof createReadAloudPlayer> | null>(null)
export function useReadAloud() { return use(ReadAloudContext)! }

async function setup() {
  if (await dialog.confirm({ title: 'Set up Read aloud', message: 'Add your MiniMax API key in Settings to listen to messages.', ok: 'Open Settings' })) navigate('/settings#read-aloud')
}

export function ReadAloudProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  const [player] = useState(() => createReadAloudPlayer(api.synthesize, () => client.getQueryData<Settings>(['settings'])?.tts.mode ?? defaultTts.mode,
    (error, playback) => {
      if ((error as { status?: number }).status === 412) void setup()
      else void dialog.alert({ title: playback ? 'Playback failed' : 'Read aloud failed', message: error.message })
    }))
  return <ReadAloudContext value={player}>{children}</ReadAloudContext>
}

export function AutoReadAloudButton() {
  const player = useReadAloud()
  const enabled = useSyncExternalStore(player.subscribe, () => player.autoRead)
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.getSettings })
  return <button type="button" className={icons.button} aria-pressed={enabled} aria-label="Auto read aloud" title="Auto read aloud"
    disabled={!enabled && settings.isPending} onClick={() => {
      if (enabled || settings.data?.tts.apiKeyConfigured) player.toggleAuto()
      else if (settings.error) void dialog.alert({ title: 'Read aloud failed', message: settings.error.message })
      else void setup()
    }}><Headphones size={16} /></button>
}

export function ReadAloudButton({ reference, text, className }: { reference: TtsReference; text: string; className: string }) {
  const player = useReadAloud()
  const key = JSON.stringify(reference)
  const active = useSyncExternalStore(player.subscribe, () => player.track?.key === key)
  return <button type="button" className={className + ' ' + styles.action} data-active={active || undefined}
    aria-label="Read aloud" title="Read aloud" onClick={() => player.select(reference, text)}>
    <Volume2 size={13} /><span>Read aloud</span>
  </button>
}

function time(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')
}

export function ReadAloudBar() {
  const player = useReadAloud()
  useSyncExternalStore(player.subscribe, player.version)
  const { track, audio, rate } = player
  if (!track || !audio) return null
  const duration = Number.isFinite(audio.duration) ? audio.duration : 0
  const playing = !audio.paused
  const Icon = track.loading ? LoaderCircle : playing ? Pause : Play
  return <section className={styles.bar} aria-label="Read aloud player" aria-busy={track.loading}>
    <button type="button" disabled={track.loading} aria-label={playing ? 'Pause' : 'Play'}
      onClick={player.togglePlayback}><Icon size={16} className={track.loading ? styles.loading : undefined} /></button>
    <span className={styles.title}>{track.title}</span>
    <input className={styles.progress} type="range" aria-label="Playback position" min={0} max={duration} step="any" value={Math.min(audio.currentTime, duration)}
      style={{ '--played': (duration ? audio.currentTime / duration * 100 : 0) + '%' } as CSSProperties}
      disabled={!duration} onChange={e => player.seek(Number(e.target.value))} />
    <small className={styles.time}>{track.loading ? (track.summarizing ? 'Summarizing…' : 'Generating audio…') : time(audio.currentTime) + ' / ' + time(duration)}</small>
    <button className={styles.speed} type="button" aria-label={'Playback speed ' + rate + 'x'} onClick={player.cycleRate}>{rate}x</button>
    <button type="button" aria-label="Close player" onClick={player.close}><X size={15} /></button>
  </section>
}
