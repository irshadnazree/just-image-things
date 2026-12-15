import { useEffect } from 'react'
import App from './App.tsx'
import GeneratePage from './GeneratePage.tsx'
import NotFoundPage from './NotFoundPage.tsx'
import VideoFramesPage from './VideoFramesPage.tsx'
import { syncWebMcpForRoute } from './app/agent-api'
import { isGeneratePath, isHomePath, isVideoFramesPath, usePathname } from './app/router'
import { applyRouteSeo } from './app/seo'

export function Router() {
  const pathname = usePathname()

  useEffect(() => {
    applyRouteSeo(pathname)
  }, [pathname])

  useEffect(() => syncWebMcpForRoute(pathname), [pathname])

  if (isGeneratePath(pathname)) { return <GeneratePage /> }
  if (isVideoFramesPath(pathname)) { return <VideoFramesPage /> }
  if (!isHomePath(pathname)) { return <NotFoundPage /> }
  return <App />
}
