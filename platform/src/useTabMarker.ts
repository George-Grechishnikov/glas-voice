import { useLayoutEffect, useRef } from 'react'

// The line lives inside the active button, so it naturally follows font and
// viewport changes. Only measure the previous button when switching sections.
export function useTabMarker(active: string) {
  const marker = useRef<HTMLElement>(null)
  const lastButton = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const line = marker.current
    const next = line?.parentElement
    const previous = lastButton.current
    lastButton.current = next ?? null
    if (!line || !next || !previous?.isConnected || previous === next || !line.animate ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const from = previous.getBoundingClientRect()
    const to = next.getBoundingClientRect()
    if (!to.width || !from.width || Math.abs(from.bottom - to.bottom) > 1) return
    const start = 'translateX(' + (from.left - to.left) + 'px) scaleX(' + from.width / to.width + ')'
    const animation = line.animate([{ transform: start }, { transform: 'none' }],
      { duration: 245, easing: 'cubic-bezier(.18,.76,.23,1)' })
    return () => animation.cancel()
  }, [active])
  return marker
}
