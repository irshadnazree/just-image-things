import {
  AppHeader,
  AppHeaderBadge,
  Menu,
  MenuContent,
  MenuLinkItem,
  MenuTrigger,
  ThemeToggle,
} from '@irshadnazree/just-things-ui'
import { handleNavClick } from '../app/router'

type Route = '/' | '/generate' | '/image-preview'

const TOOLS: Array<{ to: Exclude<Route, '/'>; label: string }> = [
  { to: '/generate', label: 'Generate' },
  { to: '/image-preview', label: 'Video frames' },
]

/** The shared just image things header: wordmark home link, local-only badge, Convert link and Tools menu, Source and theme. */
export function SiteHeader({ current, badgeTitle }: { current: Route; badgeTitle: string }) {
  const onToolPage = TOOLS.some((t) => t.to === current)
  return (
    <AppHeader
      className="topbar"
      app="image"
      homeRender={<a href="/" onClick={(e) => handleNavClick(e, '/')} />}
      badge={<AppHeaderBadge title={badgeTitle}>Runs locally · nothing uploaded</AppHeaderBadge>}
      nav={
        <>
          <a href="/" aria-current={current === '/' ? 'page' : undefined} onClick={(e) => handleNavClick(e, '/')}>
            Convert
          </a>
          <Menu>
            <MenuTrigger chevron data-active={onToolPage || undefined}>
              Tools
            </MenuTrigger>
            <MenuContent>
              {TOOLS.map((t) => (
                <MenuLinkItem
                  key={t.to}
                  href={t.to}
                  aria-current={t.to === current ? 'page' : undefined}
                  onClick={(e) => handleNavClick(e, t.to)}
                >
                  {t.label}
                </MenuLinkItem>
              ))}
            </MenuContent>
          </Menu>
        </>
      }
      actions={
        <>
          <a href="https://github.com/irshadnazree/just-image-things" target="_blank" rel="noreferrer">
            Source
          </a>
          <ThemeToggle />
        </>
      }
    />
  )
}
