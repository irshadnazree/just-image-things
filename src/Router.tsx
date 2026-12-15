import { useEffect } from 'react'
import ConvertPage from './features/convert/ConvertPage.tsx'
import GeneratePage from './features/generate/GeneratePage.tsx'
import NotFoundPage from './features/not-found/NotFoundPage.tsx'
import VideoFramesPage from './features/video-frames/VideoFramesPage.tsx'
import { syncWebMcpForRoute } from './agent/agent-api'
import { isGeneratePath, isHomePath, isVideoFramesPath, usePathname } from './shared/lib/router'
import { applyRouteSeo } from './shared/lib/seo'

export function Router() {
  const pathname = usePathname()

  useEffect(() => {
    applyRouteSeo(pathname)
  }, [pathname])

  useEffect(() => syncWebMcpForRoute(pathname), [pathname])

  if (isGeneratePath(pathname)) { return <GeneratePage /> }
  if (isVideoFramesPath(pathname)) { return <VideoFramesPage /> }
  if (!isHomePath(pathname)) { return <NotFoundPage /> }
  return <ConvertPage />
}
