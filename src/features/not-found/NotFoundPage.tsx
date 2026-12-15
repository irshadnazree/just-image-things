import { Button, EmptyState, Surface } from '@irshadnazree/just-things-ui'
import { handleNavClick, usePathname } from '../../shared/lib/router'
import { SiteHeader } from '../../shared/components/SiteHeader'

/** Shown for any path that is not a known route. Cloudflare serves it from 404.html with a 404 status. */
export default function NotFoundPage() {
  const pathname = usePathname()
  return (
    <div className="app app--single">
      <SiteHeader badgeTitle="Everything runs locally in your browser" />
      <main className="main">
        <div className="empty">
          <Surface padding="none" className="empty-surface">
            <EmptyState
              titleAs="h1"
              icon={
                <svg viewBox="0 0 48 48" width="44" height="44" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <rect x="6" y="9" width="36" height="30" rx="3" />
                  <path d="m17 20 6 6m0-6-6 6M25 20l6 6m0-6-6 6M17 32h14" strokeLinecap="round" />
                </svg>
              }
              title="Page not found"
              description={
                <>
                  Nothing lives at <code className="jt-num">{pathname}</code>. Pick one of the tools instead.
                </>
              }
              actions={
                <>
                  <Button variant="primary" render={<a href="/" onClick={(e) => handleNavClick(e, '/')} />}>
                    Convert images
                  </Button>
                  <Button
                    variant="secondary"
                    render={<a href="/video-frames" onClick={(e) => handleNavClick(e, '/video-frames')} />}
                  >
                    Video frames
                  </Button>
                </>
              }
              footer={
                <a href="/generate" onClick={(e) => handleNavClick(e, '/generate')}>
                  Or generate test images
                </a>
              }
            />
          </Surface>
        </div>
      </main>
    </div>
  )
}
