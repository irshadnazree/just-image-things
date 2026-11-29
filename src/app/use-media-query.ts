import { useCallback, useSyncExternalStore } from 'react'

/** Phones get settings in a sheet; wider screens dock them beside the work area. Matches the layout breakpoint in index.css. */
export const PHONE_QUERY = '(max-width: 720px)'

/** Subscribes to a CSS media query and re-renders when it starts or stops matching. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', onChange)
      return () => list.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  )
}

export const useIsPhone = () => useMediaQuery(PHONE_QUERY)
