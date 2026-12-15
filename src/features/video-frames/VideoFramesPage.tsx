import {
  Button,
  ChipGroup,
  ConfirmDialog,
  EmptyState,
  Field,
  Glass,
  Loader,
  NumberField,
  Progress,
  SegmentedControl,
  Slider,
  Spinner,
  Surface,
  Switch,
  Tag,
} from '@irshadnazree/just-things-ui'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  FilesSink,
  FolderSink,
  ZipSink,
  ensureWritable,
  pickOutputFolder,
  supportsFolderOutput,
  supportsSavePicker,
  triggerDownload,
} from '../../shared/lib/sinks'
import type { Sink } from '../../shared/lib/sinks'
import { AGENT_VIDEO_INPUT_ID, registerVideoAgentHost } from './video-agent-bridge'
import type { VideoAgentHost } from './video-agent-bridge'
import { VideoFrameEngine, copyPngToClipboard } from './video-engine'
import { INTEGER_FORMAT } from '../../shared/components/number-field'
import { FrameGrid } from './components/FrameGrid'
import { FrameLightbox } from './components/FrameLightbox'
import { Section } from '../../shared/components/controls'
import { SettingsDock } from '../../shared/components/SettingsDock'
import { SiteHeader } from '../../shared/components/SiteHeader'
import { formatBytes, formatDuration } from '../../shared/lib/format-bytes'
import { reservePath } from '../../shared/lib/naming'
import {
  DEFAULT_MAX_FRAMES,
  FPS_PRESETS,
  FRAME_EXPORT_FORMATS,
  FRAME_FORMAT_ORDER,
  MANY_FILES_WARNING_THRESHOLD,
  MAX_SAFE_MEMORY_ZIP_BYTES,
  VIDEO_ACCEPT_ATTR,
  clampTimeRange,
  estimateExportArchiveBytes,
  formatArchiveFilename,
  formatFrameFilename,
  formatFrameLabel,
  formatTimecode,
  isVideoFile,
  updateFrameSelection,
} from './video-frames'
import type {
  FrameExportFormat,
  FrameRecord,
  GridDensity,
  SamplingMode,
  VideoMetadata,
} from './video-frames'

type ExportDestination = 'zip' | 'folder' | 'files'

const SAMPLING_MODES: Array<{ value: SamplingMode; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'fps', label: 'FPS' },
  { value: 'every-n', label: 'Every Nth' },
  { value: 'keyframes', label: 'Keyframes' },
]

const DENSITY_OPTIONS: Array<{ value: GridDensity; label: string }> = [
  { value: 'sm', label: 'S' },
  { value: 'md', label: 'M' },
  { value: 'lg', label: 'L' },
]

const FPS_OPTIONS = FPS_PRESETS.map((preset) => ({ value: preset, label: `${preset} fps` }))
const FRAME_FORMAT_OPTIONS = FRAME_FORMAT_ORDER.map((id) => ({ value: id, label: FRAME_EXPORT_FORMATS[id].label }))
const TIME_FORMAT: Intl.NumberFormatOptions = { useGrouping: false, maximumFractionDigits: 2 }

const MAX_CACHED_EXTRACTIONS = 8
const MAX_CACHED_FRAMES = DEFAULT_MAX_FRAMES * 3

type ExtractionSettings = {
  mode: SamplingMode
  fps: number
  everyN: number
  startSec: number
  endSec: number
  maxFrames?: number
}

type ExtractionOutcome =
  | { kind: 'done'; frames: Array<FrameRecord>; truncated: boolean; cancelled: boolean; meta: VideoMetadata }
  | { kind: 'superseded' }
  | { kind: 'error'; error: unknown }

type CachedExtraction = {
  frames: Array<FrameRecord>
  ms: number
  truncated: boolean
}

function resolveExtraction(
  opts: ExtractionSettings,
  duration: number,
): { range: { start: number; end: number }; thumbMaxWidth: number; key: string } {
  const endSec = Math.abs(opts.endSec - duration) <= 0.01 ? duration : opts.endSec
  const range = clampTimeRange(opts.startSec, endSec, duration)
  const thumbMaxWidth = typeof window !== 'undefined' && window.devicePixelRatio > 1 ? 480 : 360
  const param = opts.mode === 'fps' ? opts.fps : opts.mode === 'every-n' ? opts.everyN : ''
  const maxFrames = opts.maxFrames ?? DEFAULT_MAX_FRAMES
  const key = [opts.mode, param, range.start.toFixed(3), range.end.toFixed(3), thumbMaxWidth, maxFrames].join('|')
  return { range, thumbMaxWidth, key }
}

type PendingLargeExport = {
  targets: Array<FrameRecord>
  title: string
  description: string
  confirmLabel: string
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

export default function VideoFramesPage() {
  const engine = useMemo(() => new VideoFrameEngine(), [])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const activeUrlsRef = useRef<Array<string>>([])
  const staleUrlBatchesRef = useRef<Array<Array<string>>>([])
  const openRunRef = useRef(0)
  const extractRunRef = useRef(0)
  const extractionCacheRef = useRef(new Map<string, CachedExtraction>())
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dragDepthRef = useRef(0)
  const anchorIndexRef = useRef<number | null>(null)
  const framesRef = useRef<Array<FrameRecord>>([])
  const exportingRef = useRef(false)
  const metaRef = useRef<VideoMetadata | null>(null)
  const latestOpenRef = useRef<Promise<VideoMetadata> | null>(null)
  const openPromiseRef = useRef<Promise<VideoMetadata> | null>(null)
  const lastOpenErrorRef = useRef<Error | null>(null)

  const [meta, setMeta] = useState<VideoMetadata | null>(null)
  const [frames, setFrames] = useState<Array<FrameRecord>>([])
  const [urlEpoch, setUrlEpoch] = useState(0)
  const [opening, setOpening] = useState(false)
  const [extracting, setExtracting] = useState(false)
  const [extractEstimate, setExtractEstimate] = useState<number | null>(null)
  const [extractMs, setExtractMs] = useState<number | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [extractCancelled, setExtractCancelled] = useState(false)
  const [displayedKey, setDisplayedKey] = useState<string | null>(null)
  const [openingName, setOpeningName] = useState<string | null>(null)
  const [posterUrl, setPosterUrl] = useState<string | null>(null)
  const [posterFailed, setPosterFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pendingExport, setPendingLargeExport] = useState<PendingLargeExport | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)

  const [mode, setMode] = useState<SamplingMode>('all')
  const [fps, setFps] = useState(2)
  const [everyN, setEveryN] = useState(5)
  const [startSec, setStartSec] = useState(0)
  const [endSec, setEndSec] = useState(0)
  const [density, setDensity] = useState<GridDensity>('md')

  const [exportFormat, setExportFormat] = useState<FrameExportFormat>('png')
  const [exportQuality, setExportQuality] = useState(92)
  const [destination, setDestination] = useState<ExportDestination>('zip')
  const [folderHandle, setFolderHandle] = useState<FileSystemDirectoryHandle | null>(null)

  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [inspectIndex, setInspectIndex] = useState<number | null>(null)
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null)
  const [busyCopyIndex, setBusyCopyIndex] = useState<number | null>(null)

  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState({ done: 0, total: 0 })
  const [settingsOpen, setSettingsOpen] = useState(false)
  const rangeLabelId = useId()
  const [dragActive, setDragActive] = useState(false)

  useEffect(() => {
    framesRef.current = frames
  }, [frames])

  useEffect(() => {
    exportingRef.current = exporting
  }, [exporting])

  useEffect(() => {
    metaRef.current = meta
  }, [meta])

  const scheduleRevokeActiveUrls = useCallback(() => {
    if (activeUrlsRef.current.length === 0) { return }
    staleUrlBatchesRef.current.push(activeUrlsRef.current)
    activeUrlsRef.current = []
    setUrlEpoch((n) => n + 1)
  }, [])

  useEffect(() => {
    if (staleUrlBatchesRef.current.length === 0) { return }
    const batches = staleUrlBatchesRef.current
    staleUrlBatchesRef.current = []
    for (const batch of batches) {
      for (const url of batch) {
        URL.revokeObjectURL(url)
      }
    }
  }, [urlEpoch])

  const clearExtractionCache = useCallback(() => {
    const cache = extractionCacheRef.current
    if (cache.size === 0) { return }
    for (const entry of cache.values()) {
      staleUrlBatchesRef.current.push(entry.frames.map((f) => f.thumbUrl))
    }
    cache.clear()
    setUrlEpoch((n) => n + 1)
  }, [])

  const storeExtraction = useCallback((key: string, entry: CachedExtraction) => {
    const cache = extractionCacheRef.current
    cache.delete(key)
    cache.set(key, entry)
    let totalFrames = 0
    for (const value of cache.values()) { totalFrames += value.frames.length }
    for (const [oldKey, oldEntry] of cache) {
      if (cache.size <= MAX_CACHED_EXTRACTIONS && totalFrames <= MAX_CACHED_FRAMES) { break }
      if (oldKey === key) { continue }
      cache.delete(oldKey)
      totalFrames -= oldEntry.frames.length
      staleUrlBatchesRef.current.push(oldEntry.frames.map((f) => f.thumbUrl))
      setUrlEpoch((n) => n + 1)
    }
  }, [])

  useEffect(
    () => () => {
      if (copyTimerRef.current) { clearTimeout(copyTimerRef.current) }
      for (const batch of staleUrlBatchesRef.current) {
        for (const url of batch) { URL.revokeObjectURL(url) }
      }
      for (const url of activeUrlsRef.current) {
        URL.revokeObjectURL(url)
      }
      for (const entry of extractionCacheRef.current.values()) {
        for (const f of entry.frames) { URL.revokeObjectURL(f.thumbUrl) }
      }
      extractionCacheRef.current.clear()
      staleUrlBatchesRef.current = []
      activeUrlsRef.current = []
      engine.dispose()
    },
    [engine],
  )

  const hasMeta = meta !== null
  useEffect(() => {
    if (hasMeta || typeof VideoDecoder === 'undefined') { return }
    const run = () => engine.warmup()
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 250 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(run, 50)
    return () => clearTimeout(id)
  }, [engine, hasMeta])

  const runExtraction = useCallback(
    async (videoMeta: VideoMetadata, opts: ExtractionSettings): Promise<ExtractionOutcome> => {
      const runId = ++extractRunRef.current
      scheduleRevokeActiveUrls()
      setFrames([])
      setSelected(new Set())
      anchorIndexRef.current = null
      setInspectIndex(null)
      setExtracting(true)
      setExtractEstimate(null)
      setExtractMs(null)
      setTruncated(false)
      setExtractCancelled(false)
      setError(null)
      setNotice(null)

      const { range, thumbMaxWidth, key: cacheKey } = resolveExtraction(opts, videoMeta.duration)
      setDisplayedKey(cacheKey)
      const cached = extractionCacheRef.current.get(cacheKey)
      if (cached) {
        engine.cancelExtraction()
        storeExtraction(cacheKey, cached)
        setFrames(cached.frames)
        setExtracting(false)
        setExtractMs(cached.ms)
        setTruncated(cached.truncated)
        return { kind: 'done', frames: cached.frames, truncated: cached.truncated, cancelled: false, meta: videoMeta }
      }

      const runFrames: Array<FrameRecord> = []
      let latestMeta = videoMeta
      try {
        const result = await engine.extract(
          {
            mode: opts.mode,
            fps: opts.fps,
            everyN: opts.everyN,
            startTime: range.start,
            endTime: range.end,
            thumbMaxWidth,
            maxFrames: opts.maxFrames ?? DEFAULT_MAX_FRAMES,
          },
          {
            onBatch: (batch) => {
              if (runId !== extractRunRef.current) { return }
              const nextRecords: Array<FrameRecord> = batch.frames.map((chunk) => {
                const thumbUrl = URL.createObjectURL(chunk.blob)
                activeUrlsRef.current.push(thumbUrl)
                return {
                  index: chunk.index,
                  frameNumber: chunk.frameNumber,
                  numbering: chunk.numbering,
                  timestamp: chunk.timestamp,
                  sourceTimestamp: chunk.sourceTimestamp,
                  duration: chunk.duration,
                  isKeyframe: chunk.isKeyframe,
                  thumbBlob: chunk.blob,
                  thumbUrl,
                }
              })
              runFrames.push(...nextRecords)
              setExtractEstimate(batch.totalEstimate)
              setFrames((prev) => prev.concat(nextRecords))
            },
            onEngineFallback: (fallbackMeta) => {
              if (runId !== extractRunRef.current) { return }
              latestMeta = fallbackMeta
              metaRef.current = fallbackMeta
              setMeta(fallbackMeta)
              setNotice('WebCodecs failed on this codec — switched automatically to browser video decoder.')
            },
          },
        )
        if (runId !== extractRunRef.current) { return { kind: 'superseded' } }
        setExtracting(false)
        setExtractMs(result.ms)
        setTruncated(result.truncated)
        setExtractCancelled(result.cancelled)
        if (!result.cancelled && runFrames.length > 0) {
          const owned = new Set(runFrames.map((f) => f.thumbUrl))
          activeUrlsRef.current = activeUrlsRef.current.filter((url) => !owned.has(url))
          const entry = { frames: runFrames, ms: result.ms, truncated: result.truncated }
          if (!result.truncated && opts.maxFrames !== undefined && opts.maxFrames !== DEFAULT_MAX_FRAMES) {
            const canonicalKey = resolveExtraction({ ...opts, maxFrames: undefined }, videoMeta.duration).key
            setDisplayedKey(canonicalKey)
            storeExtraction(canonicalKey, entry)
          } else {
            storeExtraction(cacheKey, entry)
          }
        }
        return { kind: 'done', frames: runFrames, truncated: result.truncated, cancelled: result.cancelled, meta: latestMeta }
      } catch (error_) {
        if (runId !== extractRunRef.current) { return { kind: 'superseded' } }
        setExtracting(false)
        if (!isAbortError(error_)) {
          setError(error_ instanceof Error ? error_.message : String(error_))
        }
        return { kind: 'error', error: error_ }
      }
    },
    [engine, scheduleRevokeActiveUrls, storeExtraction],
  )

  const openVideoFile = useCallback(
    async (file: File): Promise<VideoMetadata> => {
      if (exportingRef.current) {
        const message = 'Wait for the current export to finish before loading another video.'
        setNotice(message)
        throw new Error(message)
      }
      if (!isVideoFile(file)) {
        const message = file.name.toLowerCase().endsWith('.avi')
          ? `"${file.name}" uses the AVI container, which browsers and WebCodecs cannot decode.`
          : `"${file.name}" does not look like a supported video file.`
        setError(message)
        throw new Error(message)
      }
      const openId = ++openRunRef.current
      extractRunRef.current += 1
      engine.cancelExtraction()
      engine.cancelExport()
      scheduleRevokeActiveUrls()
      clearExtractionCache()
      setFrames([])
      setSelected(new Set())
      anchorIndexRef.current = null
      setInspectIndex(null)
      setOpening(true)
      setExtracting(false)
      setError(null)
      setNotice(null)
      setTruncated(false)
      setExtractCancelled(false)
      setExtractMs(null)
      setDisplayedKey(null)
      setOpeningName(file.name)

      try {
        const videoMeta = await engine.open(file)
        if (openId !== openRunRef.current) { throw new DOMException('Video open superseded.', 'AbortError') }
        metaRef.current = videoMeta
        setMeta(videoMeta)
        setStartSec(0)
        setEndSec(Math.round(videoMeta.duration * 100) / 100)
        setOpening(false)
        return videoMeta
      } catch (error_) {
        if (openId === openRunRef.current) {
          setOpening(false)
          if (!isAbortError(error_)) {
            metaRef.current = null
            setMeta(null)
            setError(error_ instanceof Error ? error_.message : String(error_))
          }
        }
        throw error_
      }
    },
    [clearExtractionCache, engine, scheduleRevokeActiveUrls],
  )

  const trackOpen = useCallback(
    (file: File): Promise<VideoMetadata> => {
      lastOpenErrorRef.current = null
      const promise = openVideoFile(file)
      latestOpenRef.current = promise
      openPromiseRef.current = promise
      const settle = () => {
        if (openPromiseRef.current === promise) { openPromiseRef.current = null }
      }
      promise.then(settle, (error_: unknown) => {
        if (latestOpenRef.current === promise && !isAbortError(error_)) {
          lastOpenErrorRef.current = error_ instanceof Error ? error_ : new Error(String(error_))
        }
        settle()
      })
      return promise
    },
    [openVideoFile],
  )

  const loadVideoFile = useCallback(
    (file: File) => {
      void trackOpen(file)
    },
    [trackOpen],
  )

  useEffect(() => {
    const host: VideoAgentHost = {
      open: trackOpen,
      async current() {
        let pending = openPromiseRef.current
        while (pending) {
          await pending.catch(() => {})
          const next = openPromiseRef.current
          if (!next || next === pending) { break }
          pending = next
        }
        if (lastOpenErrorRef.current) { throw lastOpenErrorRef.current }
        return metaRef.current
      },
      exportDefaults: () => ({ format: exportFormat, quality: exportQuality }),
      async extract(videoMeta, settings) {
        if (exportingRef.current) { throw new Error('An export is already running on the page.') }
        const range = clampTimeRange(settings.startTime, settings.endTime ?? videoMeta.duration, videoMeta.duration)
        const startSecClamped = Math.round(range.start * 100) / 100
        const endSecClamped = Math.round(range.end * 100) / 100
        setMode(settings.mode)
        setFps(settings.fps)
        setEveryN(settings.everyN)
        setStartSec(startSecClamped)
        setEndSec(endSecClamped)
        const outcome = await runExtraction(videoMeta, {
          mode: settings.mode,
          fps: settings.fps,
          everyN: settings.everyN,
          startSec: startSecClamped,
          endSec: endSecClamped,
          maxFrames: settings.maxFrames,
        })
        if (outcome.kind === 'superseded') { throw new Error('The extraction was replaced by another one started on the page.') }
        if (outcome.kind === 'error') { throw outcome.error }
        return {
          frames: outcome.frames.map((f) => ({
            index: f.index,
            frameNumber: f.frameNumber,
            numbering: f.numbering,
            timestamp: f.timestamp,
            sourceTimestamp: f.sourceTimestamp,
          })),
          truncated: outcome.truncated,
          cancelled: outcome.cancelled,
          meta: outcome.meta,
        }
      },
      cancelExtraction: () => engine.cancelExtraction(),
      async exportFrames(items, format, quality, onFrame) {
        if (exportingRef.current) { throw new Error('An export is already running on the page.') }
        exportingRef.current = true
        setExportFormat(format)
        setExportQuality(quality)
        setExporting(true)
        setExportProgress({ done: 0, total: items.length })
        setNotice(null)
        let done = 0
        try {
          const result = await engine.exportFrames(items, format, quality, async (frame) => {
            await onFrame(frame)
            done += 1
            setExportProgress({ done, total: items.length })
          })
          setNotice(
            result.cancelled
              ? `Export cancelled after ${done} of ${items.length} frames.`
              : `Exported ${done} ${done === 1 ? 'frame' : 'frames'} as ${FRAME_EXPORT_FORMATS[format].label} in ${formatDuration(result.ms)}.`,
          )
          return result
        } finally {
          exportingRef.current = false
          setExporting(false)
        }
      },
      cancelExport: () => engine.cancelExport(),
    }
    return registerVideoAgentHost(host)
  }, [engine, exportFormat, exportQuality, runExtraction, trackOpen])

  useEffect(() => {
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files')
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) { return }
      e.preventDefault()
      dragDepthRef.current += 1
      setDragActive(true)
    }
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) { return }
      e.preventDefault()
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = exportingRef.current ? 'none' : 'copy'
      }
    }
    const leave = () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) { setDragActive(false) }
    }
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) { return }
      e.preventDefault()
      dragDepthRef.current = 0
      setDragActive(false)
      if (exportingRef.current) { return }
      const dropped = e.dataTransfer?.files?.[0]
      if (dropped) { loadVideoFile(dropped) }
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [loadVideoFile])

  useEffect(() => {
    if (!meta || inspectIndex !== null || settingsOpen || confirmOpen) { return }
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('input, textarea, select')) { return }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        const currentFrames = framesRef.current
        if (currentFrames.length === 0) { return }
        e.preventDefault()
        setSelectMode(true)
        setSelected(new Set(currentFrames.map((f) => f.index)))
      } else if (e.key === 'Escape') {
        setSelected((prev) => (prev.size > 0 ? new Set() : prev))
        anchorIndexRef.current = null
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirmOpen, inspectIndex, meta, settingsOpen])

  const needsPoster = meta !== null && displayedKey === null && !opening
  useEffect(() => {
    if (!meta || !needsPoster) { return }
    const controller = new AbortController()
    let url: string | null = null
    engine
      .renderFrame(meta.firstTimestamp, 'jpeg', 85, { forPreview: true, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) { return }
        url = URL.createObjectURL(result.blob)
        setPosterUrl(url)
      })
      .catch((error_: unknown) => {
        if (controller.signal.aborted || isAbortError(error_)) { return }
        setPosterFailed(true)
      })
    return () => {
      controller.abort()
      setPosterUrl(null)
      setPosterFailed(false)
      if (url) { URL.revokeObjectURL(url) }
    }
  }, [engine, meta, needsPoster])

  const currentSettings = useMemo<ExtractionSettings>(
    () => ({ mode, fps, everyN, startSec, endSec }),
    [endSec, everyN, fps, mode, startSec],
  )
  const currentKey = useMemo(
    () => (meta ? resolveExtraction(currentSettings, meta.duration).key : null),
    [currentSettings, meta],
  )
  const needsExtract = meta !== null && currentKey !== displayedKey

  const handleExtract = () => {
    if (!meta || opening || exporting) { return }
    void runExtraction(meta, currentSettings)
  }

  const showCachedIfAvailable = (overrides: Partial<ExtractionSettings>) => {
    if (!meta || extracting || exporting || displayedKey === null) { return }
    const next = { ...currentSettings, ...overrides }
    if (extractionCacheRef.current.has(resolveExtraction(next, meta.duration).key)) {
      void runExtraction(meta, next)
    }
  }

  const handleModeChange = (nextMode: SamplingMode) => {
    if (nextMode === mode) { return }
    setMode(nextMode)
    showCachedIfAvailable({ mode: nextMode })
  }

  const handleFpsChange = (nextFps: number) => {
    if (nextFps === fps) { return }
    setFps(nextFps)
    showCachedIfAvailable({ fps: nextFps })
  }

  const handleEveryNChange = (nextEveryN: number) => {
    if (nextEveryN === everyN) { return }
    setEveryN(nextEveryN)
    showCachedIfAvailable({ everyN: nextEveryN })
  }

  const handleRangeChange = (range: { startSec?: number; endSec?: number }) => {
    if (range.startSec !== undefined) { setStartSec(range.startSec) }
    if (range.endSec !== undefined) { setEndSec(range.endSec) }
    showCachedIfAvailable(range)
  }

  const handleStopExtract = () => {
    engine.cancelExtraction()
  }

  const orderedIds = useMemo(() => frames.map((f) => f.index), [frames])

  const maxFrameNumber = useMemo(() => {
    let max = frames.length
    for (const f of frames) {
      if (f.frameNumber > max) { max = f.frameNumber }
    }
    return Math.max(1, max)
  }, [frames])

  const handleToggleSelect = useCallback(
    (index: number, shiftKey: boolean) => {
      setSelected((prev) => {
        const { next, nextAnchor } = updateFrameSelection(prev, anchorIndexRef.current, index, shiftKey, orderedIds)
        anchorIndexRef.current = nextAnchor
        return next
      })
    },
    [orderedIds],
  )

  const handleSelectAll = () => {
    setSelected(new Set(orderedIds))
  }

  const handleClearSelection = () => {
    setSelected(new Set())
    anchorIndexRef.current = null
  }

  const handleSelectModeChange = (next: boolean) => {
    setSelectMode(next)
    if (!next) {
      setSelected(new Set())
      anchorIndexRef.current = null
    }
  }

  const handleInvertSelection = () => {
    setSelected((prev) => {
      const next = new Set<number>()
      for (const id of orderedIds) {
        if (!prev.has(id)) { next.add(id) }
      }
      return next
    })
  }

  const handleCopyFrame = useCallback(
    async (frame: FrameRecord) => {
      setBusyCopyIndex(frame.index)
      setNotice(null)
      try {
        await copyPngToClipboard(() =>
          engine.renderFrame(frame.sourceTimestamp, 'png', 100, { forClipboard: true }).then((r) => r.blob),
        )
        setCopiedIndex(frame.index)
        setNotice(
          `Copied ${formatFrameLabel(frame.frameNumber, frame.numbering, true)} (${meta ? `${meta.width}×${meta.height}` : 'full res'}) to clipboard.`,
        )
        if (copyTimerRef.current) { clearTimeout(copyTimerRef.current) }
        copyTimerRef.current = setTimeout(() => setCopiedIndex(null), 1800)
      } catch (error_) {
        setNotice(error_ instanceof Error ? error_.message : 'Failed to copy frame to clipboard.')
      } finally {
        setBusyCopyIndex((prev) => (prev === frame.index ? null : prev))
      }
    },
    [engine, meta],
  )

  const handleDownloadSingle = useCallback(
    async (frame: FrameRecord) => {
      if (!meta) { return }
      setNotice(null)
      try {
        const formatInfo = FRAME_EXPORT_FORMATS[exportFormat]
        const rendered = await engine.renderFrame(frame.sourceTimestamp, exportFormat, exportQuality)
        const name = formatFrameFilename(
          meta.fileName,
          frame.frameNumber,
          formatInfo.ext,
          maxFrameNumber,
          frame.numbering,
        )
        triggerDownload(rendered.blob, name)
        setNotice(`Downloaded ${name}.`)
      } catch (error_) {
        if (!isAbortError(error_)) {
          setNotice(error_ instanceof Error ? error_.message : 'Failed to download frame.')
        }
      }
    },
    [engine, exportFormat, exportQuality, maxFrameNumber, meta],
  )

  const selectedFrames = useMemo(() => {
    if (selected.size === 0) { return [] }
    return frames.filter((f) => selected.has(f.index))
  }, [frames, selected])

  const handleDownloadBatch = async () => {
    if (!meta || frames.length === 0 || exporting) { return }
    const targets = selectedFrames.length > 0 ? selectedFrames : frames
    if (targets.length === 1) {
      await handleDownloadSingle(targets[0])
      return
    }

    if (destination === 'zip' && !supportsSavePicker) {
      const estimatedBytes = estimateExportArchiveBytes(meta.width, meta.height, targets.length, exportFormat)
      if (estimatedBytes > MAX_SAFE_MEMORY_ZIP_BYTES) {
        setPendingLargeExport({
          targets,
          title: 'Download a large ZIP?',
          description: `This ZIP is estimated at ~${formatBytes(estimatedBytes)}. This browser builds ZIPs in memory, so it may run out. WebP or JPEG${supportsFolderOutput ? ', saving to a folder,' : ''} or fewer frames keeps it smaller.`,
          confirmLabel: 'Download anyway',
        })
        setConfirmOpen(true)
        return
      }
    }

    if (destination === 'files' && targets.length > MANY_FILES_WARNING_THRESHOLD) {
      setPendingLargeExport({
        targets,
        title: `Download ${targets.length} separate files?`,
        description: `Your browser may ask before allowing this many downloads. A ZIP${supportsFolderOutput ? ' or a folder' : ''} keeps them together.`,
        confirmLabel: 'Download files',
      })
      setConfirmOpen(true)
      return
    }

    await exportBatch(targets)
  }

  const exportBatch = async (targets: Array<FrameRecord>) => {
    if (!meta || exporting) { return }
    const formatInfo = FRAME_EXPORT_FORMATS[exportFormat]
    let sink: Sink
    try {
      if (destination === 'folder' && supportsFolderOutput) {
        const handle = folderHandle ?? (await pickOutputFolder())
        if (!(await ensureWritable(handle))) {
          setNotice('Folder write permission was not granted.')
          return
        }
        setFolderHandle(handle)
        sink = new FolderSink(handle, 'rename')
      } else if (destination === 'files') {
        sink = new FilesSink()
      } else {
        sink = await ZipSink.create(formatArchiveFilename(meta.fileName))
      }
    } catch (error_) {
      if (isAbortError(error_)) { return }
      setNotice(error_ instanceof Error ? error_.message : 'Could not open download destination.')
      return
    }

    setExporting(true)
    setExportProgress({ done: 0, total: targets.length })
    setNotice(null)

    const taken = new Set<string>()
    let written = 0

    try {
      const result = await engine.exportFrames(
        targets.map((f) => ({
          index: f.index,
          frameNumber: f.frameNumber,
          numbering: f.numbering,
          sourceTimestamp: f.sourceTimestamp,
        })),
        exportFormat,
        exportQuality,
        async (item) => {
          const baseName = formatFrameFilename(
            meta.fileName,
            item.frameNumber,
            formatInfo.ext,
            maxFrameNumber,
            item.numbering,
          )
          const uniquePath = reservePath(baseName, taken)
          await sink.write(uniquePath, item.bytes)
          written += 1
          setExportProgress({ done: written, total: targets.length })
        },
      )

      if (result.cancelled) {
        sink.abort()
        setNotice(`Export cancelled after ${written} of ${targets.length} frames.`)
      } else {
        await sink.finish()
        setNotice(
          `Downloaded ${written} ${written === 1 ? 'frame' : 'frames'} as ${formatInfo.label} in ${formatDuration(result.ms)}.`,
        )
      }
    } catch (error_) {
      sink.abort()
      if (!isAbortError(error_)) {
        setNotice(error_ instanceof Error ? error_.message : 'Failed to export frames.')
      }
    } finally {
      setExporting(false)
    }
  }

  const handlePickFolder = async () => {
    try {
      const handle = await pickOutputFolder()
      setFolderHandle(handle)
      setDestination('folder')
    } catch (error_) {
      if (!isAbortError(error_)) {
        setNotice(error_ instanceof Error ? error_.message : 'Could not choose folder.')
      }
    }
  }

  const renderPreview = useCallback(
    (sourceTimestamp: number, signal: AbortSignal) =>
      engine.renderFrame(sourceTimestamp, 'jpeg', 92, { forPreview: true, signal }).then((r) => r.blob),
    [engine],
  )

  const formatInfo = FRAME_EXPORT_FORMATS[exportFormat]
  const downloadTargetsCount = selectedFrames.length > 0 ? selectedFrames.length : frames.length

  const rangeChanged =
    meta !== null && (startSec > 0.01 || Math.abs(endSec - meta.duration) > 0.05)

  const isFallback = meta?.engine === 'video-element'
  const fpsExceedsSource = Boolean(meta?.fps && mode === 'fps' && fps > meta.fps)
  const lightboxOpen = meta !== null && inspectIndex !== null

  const downloadLabel =
    downloadTargetsCount === 1
      ? `Download 1 frame (${formatInfo.label})`
      : selectedFrames.length > 0
        ? `Download ${selectedFrames.length} selected (${destination === 'zip' ? 'ZIP' : destination === 'folder' ? 'Folder' : formatInfo.label})`
        : `Download all ${frames.length} frames (${destination === 'zip' ? 'ZIP' : destination === 'folder' ? 'Folder' : formatInfo.label})`

  const settingsSummary = [
    mode === 'all'
      ? 'All frames'
      : mode === 'keyframes'
        ? isFallback
          ? '1 fps approx.'
          : 'Keyframes'
        : mode === 'fps'
          ? `${fps} fps`
          : `Every ${everyN} frames`,
    formatInfo.label,
    formatInfo.supportsQuality ? `q=${exportQuality}` : null,
  ]
    .filter(Boolean)
    .join(' · ')

  const setupStage = opening || !meta || displayedKey === null

  const videoMetaCard = meta && (
    <Surface padding="sm" className="video-meta-card">
      <div className="video-meta-name" title={meta.fileName}>
        {meta.fileName}
      </div>
      <div className="video-meta-specs jt-num jt-muted">
        <span>
          {meta.width}×{meta.height}
        </span>
        <span>{formatTimecode(meta.duration)}</span>
        {meta.fps && <span>{meta.fps} fps</span>}
        <span>{formatBytes(meta.fileSize)}</span>
      </div>
      <div className="video-meta-tags">
        {meta.formatName && <Tag>{meta.formatName}</Tag>}
        {meta.codec && <Tag>{meta.codec}</Tag>}
        <Tag>{meta.engine === 'webcodecs' ? 'WebCodecs' : 'Video fallback'}</Tag>
      </div>
    </Surface>
  )

  const extractionControls = (
    <>
    <SegmentedControl
      aria-label="Extraction mode"
      value={mode}
      options={SAMPLING_MODES}
      onValueChange={handleModeChange}
    />

    {mode === 'fps' && (
      <>
        <ChipGroup
          aria-label="Frame rate presets"
          columns="wrap"
          size="sm"
          options={FPS_OPTIONS}
          value={fps}
          onValueChange={handleFpsChange}
        />
        <Field label="Custom frame rate">
          <NumberField
            value={fps}
            min={1}
            max={120}
            format={INTEGER_FORMAT}
            suffix="fps"
            onValueChange={(value) => { if (value !== null) { handleFpsChange(Math.round(value)) } }}
          />
        </Field>
        {fpsExceedsSource && meta?.fps && (
          <p className="note">
            Source is {meta.fps} fps — duplicate timestamps are skipped automatically.
          </p>
        )}
      </>
    )}

    {mode === 'every-n' && (
      <Field
        label="Keep every Nth frame"
        description={
          isFallback
            ? 'Browser fallback approximates frame cadence at 30 fps.'
            : 'Skips intermediate frames while scanning sequentially.'
        }
      >
        <NumberField
          value={everyN}
          min={1}
          max={1000}
          format={INTEGER_FORMAT}
          suffix="frames"
          onValueChange={(value) => { if (value !== null) { handleEveryNChange(Math.round(value)) } }}
        />
      </Field>
    )}

    {mode === 'keyframes' && (
      <p className="note">
        {isFallback
          ? 'Browser video fallback cannot read container keyframe indices — samples approximately 1 frame per second instead.'
          : 'Extracts only I-frames (keyframes) directly from the container index — instant even on large files.'}
      </p>
    )}

    {mode === 'all' && (
      <p className="note">
        {isFallback
          ? 'Browser video fallback samples approximately 30 fps (exact frame decoding requires WebCodecs).'
          : `Decodes every frame sequentially in a Web Worker (up to ${DEFAULT_MAX_FRAMES.toLocaleString()} frames per scan).`}
      </p>
    )}

    {meta && meta.duration > 0 && (
      <div className="range-field" role="group" aria-labelledby={rangeLabelId}>
        <div className="range-head">
          <span className="jt-field__label" id={rangeLabelId}>
            Time range (seconds)
          </span>
          {rangeChanged && (
            <Button
              variant="link"
              size="sm"
              onClick={() => {
                handleRangeChange({ startSec: 0, endSec: Math.round(meta.duration * 100) / 100 })
              }}
            >
              Full clip
            </Button>
          )}
        </div>
        <div className="inline-fields">
          <NumberField
            aria-label="Start time in seconds"
            min={0}
            max={meta.duration}
            step={0.1}
            format={TIME_FORMAT}
            value={startSec}
            onValueChange={(v) => handleRangeChange({ startSec: v ?? 0 })}
          />
          <span className="times" aria-hidden>
            –
          </span>
          <NumberField
            aria-label="End time in seconds"
            min={0}
            max={meta.duration}
            step={0.1}
            format={TIME_FORMAT}
            value={endSec}
            onValueChange={(v) => handleRangeChange({ endSec: v ?? 0 })}
          />
        </div>
      </div>
    )}
    </>
  )

  const runBar = (
    <Glass level="chrome" className={`run-bar ${!meta ? 'is-empty' : ''}`}>
      {extracting ? (
        <>
          <Progress
            aria-label="Extracting video frames"
            value={extractEstimate ? Math.min(frames.length, extractEstimate) : null}
            max={extractEstimate ?? 1}
          />
          <div className="run-stats jt-num" role="status" aria-live="polite">
            <span>
              <strong>{frames.length.toLocaleString()}</strong>
              {extractEstimate ? ` / ~${extractEstimate.toLocaleString()}` : ''} frames decoded
            </span>
            <span className="jt-muted">
              {meta?.engine === 'webcodecs' ? 'Hardware-accelerated WebCodecs worker' : 'Browser video decoder'}
            </span>
          </div>
          <Button className="run-button" onClick={handleStopExtract}>
            Stop extraction
          </Button>
        </>
      ) : exporting ? (
        <>
          <Progress
            aria-label="Exporting selected frames"
            value={exportProgress.done}
            max={Math.max(1, exportProgress.total)}
          />
          <div className="run-stats jt-num" role="status" aria-live="polite">
            <span>
              Exporting <strong>{exportProgress.done}</strong> of {exportProgress.total} frames
            </span>
            <span className="jt-muted">Rendering full resolution ({meta ? `${meta.width}×${meta.height}` : ''})</span>
          </div>
          <Button className="run-button" onClick={() => engine.cancelExport()}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <div className="run-settings">
            <span className="run-settings-text">{settingsSummary}</span>
            <Button size="sm" onClick={() => setSettingsOpen(true)}>
              Settings
            </Button>
          </div>
          {notice && (
            <p className="notice" role="status" aria-live="polite">
              {notice}
            </p>
          )}
          {selectedFrames.length === 1 && (
            <Button
              className="run-button"
              variant="secondary"
              disabled={busyCopyIndex !== null}
              onClick={() => void handleCopyFrame(selectedFrames[0])}
            >
              {copiedIndex === selectedFrames[0].index ? 'Copied to clipboard' : 'Copy selected frame'}
            </Button>
          )}
          {needsExtract ? (
            <Button className="run-button" variant="primary" disabled={opening} onClick={handleExtract}>
              Extract frames
            </Button>
          ) : (
            <Button
              className="run-button"
              variant="primary"
              disabled={!meta || frames.length === 0 || opening}
              onClick={() => void handleDownloadBatch()}
            >
              {meta && frames.length > 0 ? downloadLabel : 'Choose a video first'}
            </Button>
          )}
        </>
      )}
    </Glass>
  )

  return (
    <>
      <div className={setupStage ? 'app app--single' : 'app'}>
        <input
          ref={fileInputRef}
          id={AGENT_VIDEO_INPUT_ID}
          type="file"
          accept={VIDEO_ACCEPT_ATTR}
          hidden
          onChange={(e) => {
            const picked = e.target.files?.[0]
            if (picked) { loadVideoFile(picked) }
            e.target.value = ''
          }}
        />

        <SiteHeader current="/video-frames" badgeTitle="Videos are decoded locally with WebCodecs in your browser" />

        {!setupStage && (
          <SettingsDock open={settingsOpen} onOpenChange={setSettingsOpen} title="Frame settings" footer={runBar}>
          {meta && (
            <Section
              title="Video"
              aside={
                <Button
                  size="sm"
                  variant="ghost"
                  className="spacer-left"
                  disabled={opening || exporting}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Replace
                </Button>
              }
            >
              {videoMetaCard}
            </Section>
          )}

          <Section title="Frame extraction">{extractionControls}</Section>

          <Section title="Download format">
            <ChipGroup
              aria-label="Download image format"
              columns={3}
              options={FRAME_FORMAT_OPTIONS}
              value={exportFormat}
              onValueChange={setExportFormat}
            />
            {formatInfo.supportsQuality ? (
              <Slider
                label="Quality"
                value={exportQuality}
                min={10}
                max={100}
                formatValue={(v) => `${v}%`}
                onValueChange={setExportQuality}
              />
            ) : (
              <p className="note">Lossless full-resolution PNG. Clipboard copy always uses PNG.</p>
            )}

            <Field label="Multi-frame download">
              <SegmentedControl
                value={destination}
                options={[
                  { value: 'zip', label: 'ZIP' },
                  ...(supportsFolderOutput ? [{ value: 'folder' as const, label: 'Folder' }] : []),
                  { value: 'files', label: 'Files' },
                ]}
                onValueChange={setDestination}
              />
            </Field>
            {destination === 'folder' && supportsFolderOutput && (
              <div className="folder-row">
                <span className="jt-muted">
                  {folderHandle ? `Folder: ${folderHandle.name}` : 'Pick a destination folder on download'}
                </span>
                <Button size="sm" variant="secondary" onClick={() => void handlePickFolder()}>
                  {folderHandle ? 'Change' : 'Choose'}
                </Button>
              </div>
            )}
          </Section>
          </SettingsDock>
        )}

        <main className="main">
          {opening ? (
            <div className="empty">
              <Surface padding="none" className="empty-surface">
                <div className="video-setup video-setup--opening">
                  <Loader size="lg" label="Reading video" />
                  <p className="note">Reading {openingName ?? 'video'}…</p>
                </div>
              </Surface>
            </div>
          ) : meta && displayedKey === null ? (
            <div className="empty">
              <Surface padding="none" className="empty-surface empty-surface--setup">
                <div className="video-setup">
                  {!posterFailed && (
                    <div
                      className="video-setup-poster"
                      style={
                        {
                          aspectRatio: `${meta.width} / ${Math.max(1, meta.height)}`,
                          '--poster-ar': meta.width / Math.max(1, meta.height),
                        } as CSSProperties
                      }
                    >
                      {posterUrl ? (
                        <img src={posterUrl} alt={`First frame of ${meta.fileName}`} />
                      ) : (
                        <Loader size="fill" variant="overlay" label="Loading preview" />
                      )}
                    </div>
                  )}
                  {videoMetaCard}
                  <h1 className="video-setup-title">How should frames be extracted?</h1>
                  <div className="section-body">{extractionControls}</div>
                  <div className="video-setup-actions">
                    <Button variant="ghost" disabled={opening} onClick={() => fileInputRef.current?.click()}>
                      Choose another video
                    </Button>
                    <Button variant="primary" onClick={handleExtract}>
                      Extract frames
                    </Button>
                  </div>
                </div>
              </Surface>
            </div>
          ) : !meta ? (
            <div className="empty">
              <Surface padding="none" className="empty-surface">
                <EmptyState
                  titleAs="h1"
                  icon={
                    <svg viewBox="0 0 48 48" width="48" height="48" fill="none" stroke="currentColor" strokeWidth="2">
                      <rect x="6" y="10" width="36" height="28" rx="3" />
                      <path d="M14 10v28M34 10v28M6 17h8M6 24h8M6 31h8M34 17h8M34 24h8M34 31h8" />
                      <path d="M21 19.5 29 24l-8 4.5z" fill="currentColor" stroke="none" />
                    </svg>
                  }
                  title={
                    <>
                      <span className="for-pointer">Drop a video to inspect every frame</span>
                      <span className="for-touch">Choose a video to inspect every frame</span>
                    </>
                  }
                  description="Hardware-accelerated WebCodecs decoding in a Web Worker. Copy any frame to clipboard or batch download selected frames at full resolution — nothing is uploaded."
                  actions={
                    <Button variant="primary" disabled={opening} onClick={() => fileInputRef.current?.click()}>
                      {opening ? 'Opening video…' : 'Choose video'}
                    </Button>
                  }
                  footer={['MP4', 'MOV', 'WebM', 'MKV', 'OGG', 'H.264', 'HEVC', 'VP9', 'AV1'].join('\u00a0· ')}
                >
                  {error && (
                    <p className="note error-text" role="alert">
                      {error}
                    </p>
                  )}
                </EmptyState>
              </Surface>
            </div>
          ) : (
            <Surface padding="none" className="video-workspace workspace">
              <div className="preview-bar video-toolbar">
                <span className="preview-title jt-num">
                  {frames.length.toLocaleString()} {frames.length === 1 ? 'frame' : 'frames'}
                  {selected.size > 0 && (
                    <span className="video-selected-pill"> · {selected.size.toLocaleString()} selected</span>
                  )}
                  {!extracting && extractMs !== null && (
                    <span className="jt-muted"> · parsed in {formatDuration(extractMs)}</span>
                  )}
                </span>
                {extracting && <Spinner label="Extracting frames" />}
                <span className="spacer" />
                <div className="video-toolbar-controls">
                  <div className={`video-select-actions ${selectMode ? 'is-active' : ''}`} inert={!selectMode}>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={frames.length === 0 || selected.size === frames.length}
                      onClick={handleSelectAll}
                    >
                      Select all
                    </Button>
                    <Button size="sm" variant="ghost" disabled={selected.size === 0} onClick={handleInvertSelection}>
                      Invert
                    </Button>
                    <Button size="sm" variant="ghost" disabled={selected.size === 0} onClick={handleClearSelection}>
                      Clear
                    </Button>
                  </div>
                  <Surface padding="none" className="video-select-toggle">
                    <Switch label="Select" checked={selectMode} onCheckedChange={handleSelectModeChange} />
                  </Surface>
                  <SegmentedControl
                    size="sm"
                    aria-label="Thumbnail size"
                    value={density}
                    options={DENSITY_OPTIONS}
                    onValueChange={setDensity}
                  />
                </div>
              </div>

              {error && (
                <div className="stale-band generate-banner is-warn" role="alert">
                  <span>{error}</span>
                  <span className="spacer" />
                  <Button size="sm" variant="secondary" onClick={handleExtract}>
                    Try again
                  </Button>
                </div>
              )}

              {truncated && !extracting && (
                <div className="stale-band generate-banner" role="status">
                  <span>
                    Stopped at {DEFAULT_MAX_FRAMES.toLocaleString()} frames to keep memory fast. Narrow the time range or
                    switch to FPS / Keyframes to cover the whole clip.
                  </span>
                </div>
              )}

              {extractCancelled && !extracting && (
                <div className="stale-band generate-banner" role="status">
                  <span>
                    Extraction stopped early. Showing the {frames.length.toLocaleString()} frames decoded so far.
                  </span>
                  <span className="spacer" />
                  <Button size="sm" variant="secondary" onClick={handleExtract}>
                    Extract again
                  </Button>
                </div>
              )}

              {needsExtract && !extracting && displayedKey !== null && (
                <div className="stale-band generate-banner" role="status">
                  <span>Settings changed. These frames are from your previous settings.</span>
                  <span className="spacer" />
                  <Button size="sm" variant="secondary" onClick={handleExtract}>
                    Extract frames
                  </Button>
                </div>
              )}

              {frames.length > 0 ? (
                <FrameGrid
                  frames={frames}
                  aspectRatio={meta.width / Math.max(1, meta.height)}
                  density={density}
                  selectMode={selectMode}
                  selected={selected}
                  copiedIndex={copiedIndex}
                  busyCopyIndex={busyCopyIndex}
                  onToggleSelect={handleToggleSelect}
                  onInspect={setInspectIndex}
                  onCopy={(frame) => void handleCopyFrame(frame)}
                  onDownload={(frame) => void handleDownloadSingle(frame)}
                />
              ) : (
                <div className="video-grid-empty jt-muted">
                  {extracting ? 'Decoding frames with WebCodecs…' : 'No frames found in this range.'}
                </div>
              )}

              <div className="preview-stats jt-num">
                {selectMode ? (
                  <>
                    <span className="jt-muted for-pointer">
                      Click to select · Shift+click for range · Double-click to preview full resolution
                    </span>
                    <span className="jt-muted for-touch">Tap to select · Use icons to preview, copy, or download</span>
                  </>
                ) : (
                  <>
                    <span className="jt-muted for-pointer">
                      Click a frame to preview · Turn on Select to pick frames for download
                    </span>
                    <span className="jt-muted for-touch">Tap a frame to preview · Turn on Select to pick frames</span>
                  </>
                )}
                <span className="spacer" />
                <span>
                  Full export: <strong>{meta.width}×{meta.height}</strong> {formatInfo.label}
                </span>
              </div>
            </Surface>
          )}
        </main>

        {dragActive && (
          <div className="drop-overlay" aria-hidden>
            <Glass className="drop-overlay-inner">
              {exporting ? 'Wait for export to finish' : 'Drop video to open it'}
            </Glass>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={pendingExport?.title ?? ''}
        description={pendingExport?.description}
        confirmLabel={pendingExport?.confirmLabel}
        onConfirm={() => {
          if (pendingExport) { void exportBatch(pendingExport.targets) }
        }}
      />

      {lightboxOpen && (
        <FrameLightbox
          frames={frames}
          activeIndex={inspectIndex}
          meta={meta}
          selectMode={selectMode}
          selected={selected}
          copiedIndex={copiedIndex}
          busyCopyIndex={busyCopyIndex}
          renderPreview={renderPreview}
          onClose={() => setInspectIndex(null)}
          onChangeIndex={setInspectIndex}
          onToggleSelect={(index) => handleToggleSelect(index, false)}
          onCopy={(frame) => void handleCopyFrame(frame)}
          onDownload={(frame) => void handleDownloadSingle(frame)}
        />
      )}
    </>
  )
}
