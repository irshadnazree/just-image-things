import { AppHeader, AppHeaderBadge, ThemeToggle } from '@irshadnazree/just-things-ui'
import { handleNavClick } from '../app/router'

type Route = '/' | '/generate' | '/image-preview'

const ROUTES: Array<{ to: Route; label: string }> = [
  { to: '/', label: 'Convert' },
  { to: '/generate', label: 'Generate' },
  { to: '/image-preview', label: 'Video frames' },
]

/** The shared just image things header: wordmark home link, local-only badge, route tabs, Source and theme. */
export function SiteHeader({ current, badgeTitle }: { current: Route; badgeTitle: string }) {
  return (
    <AppHeader
      className="topbar"
      app="image"
      homeRender={<a href="/" onClick={(e) => handleNavClick(e, '/')} />}
      badge={<AppHeaderBadge title={badgeTitle}>Runs locally · nothing uploaded</AppHeaderBadge>}
      nav={ROUTES.map((r) => (
        <a
          key={r.to}
          href={r.to}
          aria-current={r.to === current ? 'page' : undefined}
          onClick={(e) => handleNavClick(e, r.to)}
        >
          {r.label}
        </a>
      ))}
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
