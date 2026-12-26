import { useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { preference, setPreference } from './preferences.ts'
import './theme-switch.css'

const key = 'glas.theme'
const system = matchMedia('(prefers-color-scheme: dark)')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const root = document.documentElement
const meta = document.querySelector('meta[name="theme-color"]')
const changed = 'glas-theme-change'
type Choice = 'system' | 'light' | 'dark'

function choice(): Choice {
  const saved = preference(key)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

function scheme(value: Choice) {
  return value === 'system' ? (system.matches ? 'dark' : 'light') : value
}

function paint() {
  const mode = scheme(choice())
  root.dataset.theme = mode
  meta?.setAttribute('content', mode === 'dark' ? '#121419' : '#faf9f7')
  window.dispatchEvent(new Event(changed))
}

function subscribe(render: () => void) {
  window.addEventListener(changed, render)
  return () => window.removeEventListener(changed, render)
}

function followPreferences(render: () => void) {
  const unsubscribe = subscribe(render)
  function sync(e: StorageEvent) {
    if (e.key === key || e.key === null) paint()
  }
  system.addEventListener('change', paint)
  window.addEventListener('storage', sync)
  if (scheme(choice()) !== root.dataset.theme) paint()
  return () => {
    unsubscribe()
    system.removeEventListener('change', paint)
    window.removeEventListener('storage', sync)
  }
}

// Skip the preceding reveal if a second activation arrives mid-animation.
let transition: ViewTransition | undefined
function choose(value: Choice, origin?: HTMLElement) {
  const apply = () => {
    setPreference(key, value)
    paint()
  }
  transition?.skipTransition()
  if (!origin || !document.startViewTransition || reduced.matches || preference('glas.paused') === 'true') {
    apply()
    return
  }
  const { x, y, width, height } = origin.getBoundingClientRect()
  const cx = x + width / 2, cy = y + height / 2
  const radius = Math.hypot(Math.max(cx, innerWidth - cx), Math.max(cy, innerHeight - cy))
  root.style.setProperty('--theme-origin', cx + 'px ' + cy + 'px')
  root.style.setProperty('--theme-radius', Math.ceil(radius) + 'px')
  root.classList.add('changing-theme')
  const release = () => {
    root.classList.remove('changing-theme')
    root.style.removeProperty('--theme-origin')
    root.style.removeProperty('--theme-radius')
  }
  try {
    const current = document.startViewTransition(() => flushSync(apply))
    transition = current
    // Browsers can skip the animation when the tab is hidden or the frame is busy.
    void current.ready.catch(() => {})
    void current.finished.catch(() => {}).then(() => {
      if (current === transition) { transition = undefined; release() }
    })
  } catch {
    release()
    apply()
  }
}

export function ThemeSwitch() {
  const dark = useSyncExternalStore(followPreferences, () => scheme(choice())) === 'dark'
  return <button type="button" className="theme-switch" aria-label="Тёмная тема" role="switch" aria-checked={dark}
    title={dark ? 'Включить светлую тему' : 'Включить тёмную тему'}
    onClick={event => choose(dark ? 'light' : 'dark', event.currentTarget.querySelector('span') ?? event.currentTarget)}>
    <span className="theme-sky" aria-hidden>
      <svg viewBox="0 0 62 30" fill="none">
        <g className="sky-stars" fill="#fff">
          <path d="M14 5q0 4 4 4-4 0-4 4 0-4-4-4 4 0 4-4M27 10q0 3 3 3-3 0-3 3 0-3-3-3 3 0 3-3"/>
          <circle cx="21" cy="6" r="1"/><circle cx="34" cy="7" r=".8"/><circle cx="8" cy="16" r=".7"/>
        </g>
        <path className="sky-back" d="M0 23 14 15 22 21 33 16 39 19 48 11 62 22V30H0Z"/>
        <path className="sky-front" d="M0 26 12 20 20 24 28 21 34 25 50 18 62 23V30H0Z"/>
        <g className="sky-orb">
          <circle cx="15" cy="15" r="10.8"/>
          <path className="sky-shadow" d="M16 5a10 10 0 0 1 6 16A12 12 0 0 1 16 5" />
          <circle className="sky-shadow" cx="11" cy="15" r="2"/><circle className="sky-shadow" cx="15" cy="21" r="1.3"/>
        </g>
      </svg>
    </span>
    <span>Тёмная тема</span>
  </button>
}

export function ThemePreference() {
  const selected = useSyncExternalStore(subscribe, choice)
  return <label className="theme-setting">Оформление
    <select value={selected} onChange={e => choose(e.target.value as Choice)}>
      <option value="system">Как в системе</option><option value="light">Светлое</option><option value="dark">Тёмное</option>
    </select>
  </label>
}
