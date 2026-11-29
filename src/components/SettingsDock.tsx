import { Sheet, SheetContent, SheetTitle } from '@irshadnazree/just-things-ui'
import type { ReactNode } from 'react'
import { useIsPhone } from '../app/use-media-query'

/**
 * Settings beside the work area on wide screens, and in a right-hand sheet on phones.
 * The sheet handles Escape, focus and scroll locking, so pages only own the open state.
 */
export function SettingsDock({
  open,
  onOpenChange,
  title = 'Settings',
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: string
  children: ReactNode
}) {
  const isPhone = useIsPhone()
  if (isPhone) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="settings-sheet">
          <SheetTitle>{title}</SheetTitle>
          <div className="settings" id="settings">
            {children}
          </div>
        </SheetContent>
      </Sheet>
    )
  }
  return (
    <aside className="sidebar" aria-label={title}>
      <div className="settings" id="settings">
        {children}
      </div>
    </aside>
  )
}
