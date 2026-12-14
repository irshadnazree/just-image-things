import { Suspense, lazy, useEffect } from 'react'
import App from './App.tsx'
import { isGeneratePath, isHomePath, isVideoFramesPath, usePathname } from './app/router'
import { applyRouteSeo } from './app/seo'

const GeneratePage = lazy(() => import('./GeneratePage.tsx'))
const VideoFramesPage = lazy(() => import('./VideoFramesPage.tsx'))
const NotFoundPage = lazy(() => import('./NotFoundPage.tsx'))

export function Router() {
  const pathname = usePathname()

  useEffect(() => {
    applyRouteSeo(pathname)
  }, [pathname])

  if (isGeneratePath(pathname)) {
    return (
      <Suspense fallback={<div className="page-loading jt-muted">Loading generator…</div>}>
        <GeneratePage />
      </Suspense>
    )
  }
  if (isVideoFramesPath(pathname)) {
    return (
      <Suspense fallback={<div className="page-loading jt-muted">Loading video frame parser…</div>}>
        <VideoFramesPage />
      </Suspense>
    )
  }
  if (!isHomePath(pathname)) {
    return (
      <Suspense fallback={<div className="page-loading jt-muted">Loading…</div>}>
        <NotFoundPage />
      </Suspense>
    )
  }
  return <App />
}
