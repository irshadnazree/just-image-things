import { Surface } from '@irshadnazree/just-things-ui'
import { useEffect, useMemo } from 'react'
import { PreviewRunner } from './preview'
import { useStore } from './store'
import { FileList } from './components/FileList'
import { DropOverlay, IntakeEmpty } from './components/Intake'
import { Preview } from './components/Preview'
import { RunBar } from './components/RunBar'
import { SettingsDock } from '../../shared/components/SettingsDock'
import { SettingsPanel } from './components/SettingsPanel'
import { SiteHeader } from '../../shared/components/SiteHeader'

export default function ConvertPage() {
  const hasItems = useStore((s) => s.items.length > 0)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const previewRunner = useMemo(() => new PreviewRunner(), [])
  const format = useStore((s) => s.settings.format)
  const effortPng = useStore((s) => s.settings.effort.png)

  useEffect(() => () => previewRunner.dispose(), [previewRunner])

  useEffect(() => {
    if (hasItems) { return }
    const run = () => previewRunner.warmup(format, effortPng)
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 250 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(run, 50)
    return () => clearTimeout(id)
  }, [hasItems, format, effortPng, previewRunner])

  useEffect(() => {
    if (!hasItems) { previewRunner.clearCache() }
  }, [hasItems, previewRunner])

  return (
    <div className="app">
      <SiteHeader current="/" badgeTitle="Images are processed with WebAssembly in your browser" />
      <SettingsDock open={settingsOpen} onOpenChange={setSettingsOpen} footer={<RunBar />}>
        <SettingsPanel />
      </SettingsDock>
      <main className="main">
        {hasItems ? (
          <Surface padding="none" className="workspace">
            <Preview runner={previewRunner} />
            <FileList />
          </Surface>
        ) : (
          <IntakeEmpty />
        )}
      </main>
      <DropOverlay />
    </div>
  )
}
