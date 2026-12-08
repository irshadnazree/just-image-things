import { Surface } from '@irshadnazree/just-things-ui'
import { useStore } from './app/store'
import { FileList } from './components/FileList'
import { DropOverlay, IntakeEmpty } from './components/Intake'
import { Preview } from './components/Preview'
import { RunBar } from './components/RunBar'
import { SettingsDock } from './components/SettingsDock'
import { SettingsPanel } from './components/SettingsPanel'
import { SiteHeader } from './components/SiteHeader'

export default function App() {
  const hasItems = useStore((s) => s.items.length > 0)
  const settingsOpen = useStore((s) => s.settingsOpen)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)

  return (
    <div className="app">
      <SiteHeader current="/" badgeTitle="Images are processed with WebAssembly in your browser" />
      <SettingsDock open={settingsOpen} onOpenChange={setSettingsOpen} footer={<RunBar />}>
        <SettingsPanel />
      </SettingsDock>
      <main className="main">
        {hasItems ? (
          <Surface padding="none" className="workspace">
            <Preview />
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
