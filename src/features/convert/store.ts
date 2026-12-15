import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { FORMAT_BY_ID } from '../../shared/lib/formats'
import type { EncodableFormat } from '../../shared/lib/formats'
import { DEFAULT_SETTINGS, mergeSettings } from '../../shared/lib/settings'
import type { Preset, Settings } from '../../shared/lib/settings'
import { chooseThreading, runBatch } from './batch'
import { commonRoot } from './intake'
import type { IntakeFile } from './intake'
import { WarmWorkerPool } from '../../engine/pool'
import type { WorkerPool } from '../../engine/pool'
import { encodeInline } from '../../shared/lib/agent-io'
import { FilesSink, FolderSink, MemorySink, ZipSink, ensureWritable, pickOutputFolder, supportsFolderOutput } from '../../shared/lib/sinks'
import type { Sink } from '../../shared/lib/sinks'

export type ItemStatus = 'idle' | 'queued' | 'processing' | 'done' | 'skipped' | 'error'

export interface Item {
  id: number
  file: File
  relPath: string
  status: ItemStatus
  outSize?: number
  outPath?: string
  outFormat?: EncodableFormat
  width?: number
  height?: number
  kept?: boolean
  error?: string
}

export interface RunReport {
  ok: boolean
  cancelled: boolean
  /** Where the results went: individual downloads, a downloaded zip, a picked folder, or nowhere (`save: "none"`, returned inline). */
  saved: { to: 'downloads' | 'zip' | 'folder' | 'none'; name?: string }
  total: number
  failed: number
  bytesIn: number
  bytesOut: number
  ms: number
  files: Array<{
    input: string
    status: ItemStatus
    output?: string
    format?: EncodableFormat
    width?: number
    height?: number
    size?: number
    keptOriginal?: boolean
    error?: string
    /** With `save: "none"`: the output's MIME type and its bytes as a `data:` URL (≤256 KB) or a `blob:` URL. */
    mime?: string
    dataUrl?: string
    blobUrl?: string
  }>
}

export const runKey = (items: Array<Item>) => items.map((i) => i.id).join(',')

export interface RunStats {
  total: number
  done: number
  failed: number
  bytesIn: number
  bytesOut: number
  startedAt: number
  finishedAt?: number
  workers: number
  cancelled?: boolean
  /** The settings and items the run used, so the UI can tell when a re-run would differ. */
  settings: Settings
  itemIds: string
}

interface State {
  items: Array<Item>
  selectedId: number | null
  settings: Settings
  presets: Array<Preset>
  outputFolder: FileSystemDirectoryHandle | null
  /** A handle to where the latest images came from, so save dialogs can open beside them (Chromium only). */
  sourceHandle: FileSystemHandle | null
  running: boolean
  stats: RunStats | null
  /** Shown once after a run ends, e.g. "Saved to photos_processed.zip". */
  notice: string | null
  /** Phones show the settings as a sheet over the page. */
  settingsOpen: boolean
  /**
   * Set while the page uses settings from its link (`?f=webp&q=75`). Those apply to this
   * visit only: `saved` is what stays in storage, so a shared link never overwrites preferences.
   */
  linkSettings: { saved: Settings } | null

  addFiles: (files: Array<IntakeFile>, source?: FileSystemHandle | null) => void
  removeItem: (id: number) => void
  clear: () => void
  select: (id: number | null) => void
  update: (fn: (s: Settings) => void) => void
  applyPreset: (preset: Preset) => void
  savePreset: (name: string) => void
  deletePreset: (id: string) => void
  chooseFolder: () => Promise<void>
  /** Use these settings for this visit without saving them. */
  useLinkSettings: (settings: Settings) => void
  /**
   * Run the batch. With `save`, scripted callers skip the folder and save pickers:
   * `files` downloads each image, `zip` downloads one archive, `none` keeps outputs in
   * memory and returns them inline in the report. An aborted `signal` stops the run before it
   * starts (e.g. while the zip sink is being created) and resolves `null`.
   */
  start: (opts?: { save?: 'files' | 'zip' | 'none'; signal?: AbortSignal }) => Promise<RunReport | null>
  setSettingsOpen: (open: boolean) => void
  cancel: () => void
}

let nextId = 1
let activePool: WorkerPool | null = null
const warmPool = new WarmWorkerPool()
let activeSink: Sink | null = null

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

const pendingPatches = new Map<number, Partial<Item>>()
let flushScheduled = false
function patchItem(id: number, patch: Partial<Item>) {
  pendingPatches.set(id, { ...pendingPatches.get(id), ...patch })
  if (flushScheduled) { return }
  flushScheduled = true
  requestAnimationFrame(flushPatches)
}
function flushPatches() {
  flushScheduled = false
  if (!pendingPatches.size) { return }
  const patches = new Map(pendingPatches)
  pendingPatches.clear()
  useStore.setState((s) => ({
    items: s.items.map((item) => {
      const p = patches.get(item.id)
      return p ? { ...item, ...p } : item
    }),
  }))
}

function zipName(items: Array<Item>): string {
  const root = commonRoot(items.map((i) => i.relPath))
  return `${root ?? 'images'}_processed.zip`
}

export const useStore = create<State>()(
  persist(
    (set, get) => ({
      items: [],
      selectedId: null,
      settings: { ...DEFAULT_SETTINGS, output: { ...DEFAULT_SETTINGS.output, destination: supportsFolderOutput ? 'folder' : 'zip' } },
      presets: [],
      outputFolder: null,
      sourceHandle: null,
      running: false,
      stats: null,
      notice: null,
      settingsOpen: false,
      linkSettings: null,

      useLinkSettings(settings) {
        const saved = get().linkSettings?.saved ?? get().settings
        set({ settings, linkSettings: { saved } })
        warmPool.onWorkersSettingChange(settings.workers)
      },

      setSettingsOpen(open) {
        set({ settingsOpen: open })
      },

      addFiles(files, source) {
        const { items } = get()
        const seen = new Set(items.map((i) => `${i.relPath}|${i.file.size}|${i.file.lastModified}`))
        const added: Array<Item> = []
        for (const { file, relPath } of files) {
          const key = `${relPath}|${file.size}|${file.lastModified}`
          if (seen.has(key)) { continue }
          seen.add(key)
          added.push({ id: nextId++, file, relPath, status: 'idle' })
        }
        if (!added.length) { return }
        const merged = [...items, ...added].sort((a, b) => collator.compare(a.relPath, b.relPath))
        set({ items: merged, selectedId: get().selectedId ?? added[0].id, notice: null })
        if (source) { set({ sourceHandle: source }) }
      },

      removeItem(id) {
        set((s) => ({
          items: s.items.filter((i) => i.id !== id),
          selectedId: s.selectedId === id ? null : s.selectedId,
        }))
      },

      clear() {
        if (get().running) { return }
        set({ items: [], selectedId: null, stats: null, notice: null, sourceHandle: null })
      },

      select(id) {
        set({ selectedId: id })
      },

      update(fn) {
        const next = structuredClone(get().settings)
        fn(next)
        set({ settings: next })
        warmPool.onWorkersSettingChange(next.workers)
      },

      applyPreset(preset) {
        const { output, workers } = get().settings
        set({ settings: { ...mergeSettings(DEFAULT_SETTINGS, preset.settings), output, workers } })
      },

      savePreset(name) {
        const { output: _output, workers: _workers, ...rest } = get().settings
        const preset: Preset = { id: crypto.randomUUID(), name, settings: structuredClone(rest) }
        set((s) => ({ presets: [...s.presets, preset] }))
      },

      deletePreset(id) {
        set((s) => ({ presets: s.presets.filter((p) => p.id !== id) }))
      },

      async chooseFolder() {
        const folder = await pickOutputFolder(get().sourceHandle).catch(() => null)
        if (folder) { set({ outputFolder: folder }) }
      },

      async start(opts = {}) {
        const state = get()
        if (state.running || !state.items.length) { return null }
        const settings = structuredClone(state.settings)
        const items = state.items

        const memory = opts.save === 'none' ? new MemorySink() : null
        // WARNING: pickers need the click's user activation, so they must run before anything else is awaited.
        let sink: Sink
        try {
          if (memory) {
            sink = memory
          } else if (opts.save === 'files') {
            sink = new FilesSink()
          } else if (opts.save === 'zip') {
            sink = await ZipSink.create(zipName(items), false)
          } else if (settings.output.destination === 'folder' && supportsFolderOutput) {
            let folder = state.outputFolder
            if (!folder) {
              folder = await pickOutputFolder(state.sourceHandle)
              set({ outputFolder: folder })
            } else if (!(await ensureWritable(folder))) {
              return null
            }
            sink = new FolderSink(folder, settings.output.conflict)
          } else if (settings.output.destination === 'files' || items.length === 1) {
            sink = new FilesSink()
          } else {
            sink = await ZipSink.create(zipName(items), true, state.sourceHandle)
          }
        } catch {
          return null
        }
        if (opts.signal?.aborted) {
          sink.abort()
          return null
        }

        const pool = warmPool.acquire(settings.workers)
        activePool = pool
        activeSink = sink
        const stats: RunStats = {
          total: items.length,
          done: 0,
          failed: 0,
          bytesIn: 0,
          bytesOut: 0,
          startedAt: performance.now(),
          workers: pool.limit,
          settings: state.settings,
          itemIds: runKey(items),
        }
        pool.onLimitChange = (workers) => set((s) => ({ stats: s.stats && { ...s.stats, workers } }))
        set({
          running: true,
          notice: null,
          stats,
          items: items.map((i) => ({ ...i, status: 'queued', error: undefined, outSize: undefined, outPath: undefined })),
        })

        let lastStatsPush = 0
        const pushStats = (force = false) => {
          const now = performance.now()
          if (!force && now - lastStatsPush < 100) { return }
          lastStatsPush = now
          set({ stats: { ...stats } })
        }

        let cancelled = false
        const usedMt = chooseThreading(settings, items.length, pool.limit).mtThreads > 1
        try {
          const batch = runBatch(
            items.map((i) => ({ relPath: i.relPath, name: i.file.name, file: i.file })),
            settings,
            pool,
            sink,
            {
              onStart: (index) => patchItem(items[index].id, { status: 'processing' }),
              onDone: (index, out) => {
                const item = items[index]
                stats.done += 1
                stats.bytesIn += item.file.size
                stats.bytesOut += out.skipped ? item.file.size : out.size
                patchItem(item.id, {
                  status: out.skipped ? 'skipped' : 'done',
                  outSize: out.size,
                  outPath: out.path,
                  outFormat: out.format,
                  width: out.width,
                  height: out.height,
                  kept: out.kept,
                  error: out.skipped ? 'A file with this name already exists' : undefined,
                })
                pushStats()
              },
              onError: (index, message) => {
                stats.failed += 1
                patchItem(items[index].id, { status: 'error', error: message })
                pushStats()
              },
              onCancelled: (index) => patchItem(items[index].id, { status: 'idle' }),
            },
          )
          cancelHook = batch.cancel
          cancelled = (await batch.done).cancelled
        } catch (error) {
          activeSink = null
          sink.abort()
          flushPatches()
          set({ running: false })
          throw error
        } finally {
          activePool = null
          cancelHook = null
          warmPool.release(get().settings.workers, usedMt)
        }

        let notice: string | null = null
        if (cancelled) {
          if (!memory) { sink.abort() }
          notice = 'Cancelled.'
        } else {
          try {
            await sink.finish()
            if (sink.kind === 'zip') {
              notice = `Saved ${zipName(items)}`
            } else if (sink.kind === 'folder') {
              notice = `Saved to folder “${get().outputFolder?.name}”`
            }
          } catch (error) {
            notice = `Couldn't finish writing output: ${error instanceof Error ? error.message : error}`
          }
        }
        activeSink = null
        stats.finishedAt = performance.now()
        stats.cancelled = cancelled
        flushPatches()
        set({ running: false, stats: { ...stats }, notice })

        const finished = get().items
        const inline = (item: Item) => {
          if (!memory || item.status !== 'done' || !item.outPath) { return {} }
          const data = memory.get(item.outPath)
          if (!data) { return {} }
          const mime = item.outFormat ? FORMAT_BY_ID[item.outFormat].mime : 'application/octet-stream'
          return { mime, ...encodeInline(data, mime) }
        }
        const report: RunReport = {
          ok: !cancelled && stats.failed === 0,
          cancelled,
          saved:
            sink.kind === 'zip'
              ? { to: 'zip', name: zipName(items) }
              : sink.kind === 'folder'
                ? { to: 'folder', name: get().outputFolder?.name }
                : sink.kind === 'none'
                  ? { to: 'none' }
                  : { to: 'downloads' },
          total: stats.total,
          failed: stats.failed,
          bytesIn: stats.bytesIn,
          bytesOut: stats.bytesOut,
          ms: Math.round(stats.finishedAt - stats.startedAt),
          files: finished.map((i) => ({
            input: i.relPath,
            status: i.status,
            output: i.outPath,
            format: i.outFormat,
            width: i.width,
            height: i.height,
            size: i.outSize,
            keptOriginal: i.kept || undefined,
            error: i.error,
            ...inline(i),
          })),
        }
        memory?.abort()
        return report
      },

      cancel() {
        cancelHook?.()
        activePool?.cancelAll()
        if (activeSink?.kind !== 'none') { activeSink?.abort() }
      },
    }),
    {
      name: 'just-image-things',
      version: 1,
      partialize: (s) => ({ settings: s.linkSettings?.saved ?? s.settings, presets: s.presets }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<State>
        const settings = p.settings ? mergeSettings(current.settings, p.settings) : current.settings
        if (settings.output.destination === 'folder' && !supportsFolderOutput) { settings.output.destination = 'zip' }
        return { ...current, settings, presets: p.presets ?? [] }
      },
    },
  ),
)

let cancelHook: (() => void) | null = null

/** The last run's stats while the list and settings still match it, so its results are what's on screen. */
export function useFreshStats(): RunStats | null {
  const stats = useStore((s) => s.stats)
  const settings = useStore((s) => s.settings)
  const items = useStore((s) => s.items)
  const running = useStore((s) => s.running)
  if (running || !stats?.finishedAt || stats.cancelled) { return null }
  if (stats.settings !== settings || stats.itemIds !== runKey(items)) { return null }
  return stats
}
