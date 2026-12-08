import { Sheet, SheetContent, SheetTitle, Surface } from '@irshadnazree/just-things-ui'
import type { ReactNode } from 'react'
import { useIsPhone } from '../app/use-media-query'

/**
 * Settings in a card beside the work area on wide screens, and in a right-hand sheet on phones.
 * The sheet handles Escape, focus and scroll locking, so pages only own the open state.
 * The footer (a page's run bar) sits at the bottom of the card on wide screens and sticks to
 * the bottom of the page on phones.
 */
export function SettingsDock({
  open,
  onOpenChange,
  title = 'Settings',
  footer,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: string
  footer?: ReactNode
  children: ReactNode
}) {
  const isPhone = useIsPhone()
  if (isPhone) {
    return (
      <>
        <Sheet side="right" open={open} onOpenChange={onOpenChange}>
          <SheetContent className="settings-sheet">
            <SheetTitle>{title}</SheetTitle>
            <div className="settings" id="settings">
              {children}
            </div>
          </SheetContent>
        </Sheet>
        {footer}
      </>
    )
  }
  return (
    <Surface render={<aside />} padding="none" className="sidebar" aria-label={title}>
      <div className="settings" id="settings">
        {children}
      </div>
      {footer}
    </Surface>
  )
}
