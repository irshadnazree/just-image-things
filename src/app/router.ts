import { useSyncExternalStore } from 'react'
import type { MouseEvent } from 'react'

/** The converter home. `/index.html` is how static hosts and the agent CLI may address it. */
export function isHomePath(pathname: string): boolean {
  return pathname === '/' || pathname === '/index.html'
}

export function isGeneratePath(pathname: string): boolean {
  return /^\/generate\/?$/.test(pathname)
}

export function isVideoFramesPath(pathname: string): boolean {
  return /^\/video-frames\/?$/.test(pathname)
}

export function navigate(to: string) {
  if (location.pathname === to) { return }
  history.pushState(null, '', to)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function handleNavClick(event: MouseEvent<HTMLElement>, to: string) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return
  }
  event.preventDefault()
  navigate(to)
}

function subscribe(callback: () => void) {
  window.addEventListener('popstate', callback)
  return () => window.removeEventListener('popstate', callback)
}

function getSnapshot() {
  return location.pathname
}

export function usePathname(): string {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
