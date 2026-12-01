import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import styles from './Switch.module.css'

type SwitchProps = Pick<ComponentPropsWithoutRef<'button'>, 'aria-label' | 'aria-describedby' | 'title' | 'disabled'> & {
  checked: boolean
  onChange: (checked: boolean) => void
  icon?: ReactNode
}

export function Switch({ checked, onChange, icon, ...props }: SwitchProps) {
  return (
    <button {...props} type="button" role="switch" aria-checked={checked} className={styles.button} onClick={() => onChange(!checked)}>
      <span className={styles.track} aria-hidden="true"><span className={styles.thumb}>{icon}</span></span>
    </button>
  )
}
