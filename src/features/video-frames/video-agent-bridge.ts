import { reservePath } from '../../shared/lib/naming'
import {
  DEFAULT_MAX_FRAMES,
  FRAME_EXPORT_FORMATS,
  clampTimeRange,
  formatArchiveFilename,
  formatFrameFilename,
  isVideoFile,
} from './video-frames'
import type { FrameExportFormat, FrameNumbering, SamplingMode, VideoMetadata } from './video-frames'
import { encodeInline, inlineToFile } from '../../shared/lib/agent-io'
import type { InlineInput } from '../../shared/lib/agent-io'
import { FilesSink, ZipSink } from '../../shared/lib/sinks'
import type { Sink } from '../../shared/lib/sinks'
import { VideoFrameEngine } from './video-engine'
import type { ExportFrameItem } from './video-engine'

/** Stable id of the hidden video file input on `/video-frames`, for browser tools: `input#jit-video-file`. */
export const AGENT_VIDEO_INPUT_ID = 'jit-video-file'

/** Options for `justImageThings.extractVideoFrames()` and the `extract_video_frames` WebMCP tool. */
export interface ExtractVideoFramesOptions {
  video?: InlineInput
  mode?: SamplingMode
  fps?: number
  everyN?: number
  startTime?: number
  endTime?: number
  maxFrames?: number
  format?: FrameExportFormat
  quality?: number
  save?: 'zip' | 'files' | 'none'
  signal?: AbortSignal
}

/** One extracted frame in a {@link VideoFramesReport}. */
export interface VideoFrameReportEntry {
  index: number
  frameNumber: number
  timestamp: number
  filename: string
  format: FrameExportFormat
  mime: string
  size: number
  dataUrl?: string
  blobUrl?: string
}

/** What `justImageThings.extractVideoFrames()` resolves to. */
export interface VideoFramesReport {
  ok: boolean
  cancelled: boolean
  video: Pick<VideoMetadata, 'fileName' | 'width' | 'height' | 'duration' | 'fps' | 'codec' | 'formatName' | 'engine'>
  mode: SamplingMode
  format: FrameExportFormat
  quality: number
  total: number
  truncated: boolean
  totalBytes: number
  ms: number
  saved: { to: 'zip' | 'downloads' | 'none'; name?: string }
  frames: Array<VideoFrameReportEntry>
}

/** Sampling settings resolved from {@link ExtractVideoFramesOptions}. */
export interface AgentExtractSettings {
  mode: SamplingMode
  fps: number
  everyN: number
  startTime: number
  endTime: number | null
  maxFrames: number
}

/** A frame found by an extraction, enough to export it at full resolution. */
export interface AgentExtractedFrame {
  index: number
  frameNumber: number
  numbering?: FrameNumbering
  timestamp: number
  sourceTimestamp: number
}

/** The result of one extraction run. */
export interface AgentExtractOutcome {
  frames: Array<AgentExtractedFrame>
  truncated: boolean
  cancelled: boolean
  meta: VideoMetadata
}

/**
 * What `/video-frames` (or a temporary engine) provides so agents can drive it. The mounted page
 * implements this so agent runs update its visible settings, frame grid and export progress.
 */
export interface VideoAgentHost {
  /** Open a video file (replacing the current one). */
  open(file: File): Promise<VideoMetadata>
  /** The loaded video, waiting for an open in progress first; null when none is loaded. */
  current(): Promise<VideoMetadata | null>
  /** Export defaults: the page's current format and quality. */
  exportDefaults(): { format: FrameExportFormat; quality: number }
  extract(meta: VideoMetadata, settings: AgentExtractSettings): Promise<AgentExtractOutcome>
  cancelExtraction(): void
  exportFrames(
    items: Array<ExportFrameItem>,
    format: FrameExportFormat,
    quality: number,
    onFrame: (frame: ExportFrameItem & { bytes: ArrayBuffer }) => Promise<void>,
  ): Promise<{ count: number; cancelled: boolean; ms: number }>
  cancelExport(): void
}

let pageHost: VideoAgentHost | null = null
let jobActive = false

/** Called by the mounted `/video-frames` page; returns an unregister function for unmount. */
export function registerVideoAgentHost(host: VideoAgentHost): () => void {
  pageHost = host
  return () => {
    if (pageHost === host) { pageHost = null }
  }
}

/** True while `/video-frames` is mounted and can be driven by agents. */
export function hasVideoAgentHost(): boolean {
  return pageHost !== null
}

const MODES: ReadonlyArray<SamplingMode> = ['all', 'fps', 'every-n', 'keyframes']

function abortError(): DOMException {
  return new DOMException('Video frame extraction cancelled.', 'AbortError')
}

function rangeOption(name: string, value: unknown, min: number, max: number, integer: boolean): number | undefined {
  if (value === undefined || value === null) { return undefined }
  if (typeof value !== 'number' || !Number.isFinite(value)) { throw new TypeError(`${name} must be a number.`) }
  if (integer && !Number.isInteger(value)) { throw new RangeError(`${name} must be a whole number.`) }
  if (value < min || value > max) { throw new RangeError(`${name} must be between ${min} and ${max}.`) }
  return value
}

/** Validate extraction options. Throws a clear error on bad values. */
export function resolveVideoOptions(opts: ExtractVideoFramesOptions) {
  const mode = opts.mode ?? 'all'
  if (!MODES.includes(mode)) { throw new RangeError(`mode must be one of ${MODES.join(', ')}.`) }
  const fps = rangeOption('fps', opts.fps, 1, 120, false) ?? 2
  const everyN = rangeOption('everyN', opts.everyN, 1, 1000, true) ?? 5
  const startTime = rangeOption('startTime', opts.startTime, 0, Number.MAX_SAFE_INTEGER, false) ?? 0
  const endTime = rangeOption('endTime', opts.endTime, 0, Number.MAX_SAFE_INTEGER, false) ?? null
  if (endTime !== null && endTime < startTime) { throw new RangeError('endTime must not be before startTime.') }
  const maxFrames = rangeOption('maxFrames', opts.maxFrames, 1, DEFAULT_MAX_FRAMES, true) ?? DEFAULT_MAX_FRAMES
  if (opts.format !== undefined && !Object.hasOwn(FRAME_EXPORT_FORMATS, opts.format)) {
    throw new RangeError('format must be "png", "webp" or "jpeg".')
  }
  const quality = rangeOption('quality', opts.quality, 10, 100, false)
  const save = opts.save
  if (save !== undefined && save !== 'zip' && save !== 'files' && save !== 'none') {
    throw new RangeError('save must be "zip", "files" or "none".')
  }
  const settings: AgentExtractSettings = { mode, fps, everyN, startTime, endTime, maxFrames }
  return { settings, format: opts.format, quality: quality === undefined ? undefined : Math.round(quality), save }
}

function videoFile(input: InlineInput): File {
  const file = inlineToFile(input, 'video')
  if (!isVideoFile(file)) {
    throw new Error(`"${file.name}" does not look like a supported video. Pass a video data: URL or { data, name, mime } with a video MIME type.`)
  }
  return file
}

function temporaryHost(engine: VideoFrameEngine): VideoAgentHost {
  let meta: VideoMetadata | null = null
  return {
    async open(file) {
      meta = await engine.open(file)
      return meta
    },
    current: async () => meta,
    exportDefaults: () => ({ format: 'png', quality: 92 }),
    async extract(videoMeta, settings) {
      let latest = videoMeta
      const frames: Array<AgentExtractedFrame> = []
      const range = clampTimeRange(settings.startTime, settings.endTime ?? videoMeta.duration, videoMeta.duration)
      const result = await engine.extract(
        {
          mode: settings.mode,
          fps: settings.fps,
          everyN: settings.everyN,
          startTime: range.start,
          endTime: range.end,
          thumbMaxWidth: 64,
          maxFrames: settings.maxFrames,
        },
        {
          onBatch: (batch) => {
            for (const f of batch.frames) {
              frames.push({ index: f.index, frameNumber: f.frameNumber, numbering: f.numbering, timestamp: f.timestamp, sourceTimestamp: f.sourceTimestamp })
            }
          },
          onEngineFallback: (fallbackMeta) => {
            latest = fallbackMeta
          },
        },
      )
      meta = latest
      return { frames, truncated: result.truncated, cancelled: result.cancelled, meta: latest }
    },
    cancelExtraction: () => engine.cancelExtraction(),
    exportFrames: (items, format, quality, onFrame) => engine.exportFrames(items, format, quality, onFrame),
    cancelExport: () => engine.cancelExport(),
  }
}

async function runJob(host: VideoAgentHost, opts: ExtractVideoFramesOptions, resolved: ReturnType<typeof resolveVideoOptions>): Promise<VideoFramesReport> {
  const started = performance.now()
  const { signal } = opts
  const meta = opts.video === undefined ? await host.current() : await host.open(videoFile(opts.video))
  if (!meta) {
    throw new Error(`No video is loaded. Attach a video to input#${AGENT_VIDEO_INPUT_ID} on /video-frames, or pass video as a data: URL or { data, name, mime }.`)
  }
  if (signal?.aborted) { throw abortError() }

  const defaults = host.exportDefaults()
  const format = resolved.format ?? defaults.format
  const quality = resolved.quality ?? defaults.quality
  const info = FRAME_EXPORT_FORMATS[format]

  const onAbortExtract = () => host.cancelExtraction()
  signal?.addEventListener('abort', onAbortExtract, { once: true })
  let outcome: AgentExtractOutcome
  try {
    outcome = await host.extract(meta, resolved.settings)
  } finally {
    signal?.removeEventListener('abort', onAbortExtract)
  }

  const video = {
    fileName: outcome.meta.fileName,
    width: outcome.meta.width,
    height: outcome.meta.height,
    duration: outcome.meta.duration,
    fps: outcome.meta.fps,
    codec: outcome.meta.codec,
    formatName: outcome.meta.formatName,
    engine: outcome.meta.engine,
  }
  const report: VideoFramesReport = {
    ok: false,
    cancelled: outcome.cancelled || Boolean(signal?.aborted),
    video,
    mode: resolved.settings.mode,
    format,
    quality,
    total: outcome.frames.length,
    truncated: outcome.truncated,
    totalBytes: 0,
    ms: 0,
    saved: { to: 'none' },
    frames: [],
  }
  const finish = () => {
    report.ms = Math.round(performance.now() - started)
    return report
  }
  if (report.cancelled || outcome.frames.length === 0) {
    report.ok = !report.cancelled
    return finish()
  }

  const save = resolved.save ?? (outcome.frames.length === 1 ? 'files' : 'zip')
  const archiveName = formatArchiveFilename(outcome.meta.fileName)
  let sink: Sink | null = null
  if (save === 'zip') {
    sink = await ZipSink.create(archiveName, false)
  } else if (save === 'files') {
    sink = new FilesSink()
  }
  report.saved = save === 'zip' ? { to: 'zip', name: archiveName } : save === 'files' ? { to: 'downloads' } : { to: 'none' }

  const byIndex = new Map(outcome.frames.map((f) => [f.index, f]))
  const maxFrameNumber = Math.max(outcome.frames.length, ...outcome.frames.map((f) => f.frameNumber))
  const taken = new Set<string>()
  const onAbortExport = () => host.cancelExport()
  signal?.addEventListener('abort', onAbortExport, { once: true })
  try {
    const result = await host.exportFrames(
      outcome.frames.map((f) => ({ index: f.index, frameNumber: f.frameNumber, numbering: f.numbering, sourceTimestamp: f.sourceTimestamp })),
      format,
      quality,
      async (item) => {
        const name = reservePath(formatFrameFilename(outcome.meta.fileName, item.frameNumber, info.ext, maxFrameNumber, item.numbering), taken)
        const written = sink ? (await sink.write(name, item.bytes)).path : name
        const entry: VideoFrameReportEntry = {
          index: item.index,
          frameNumber: item.frameNumber,
          timestamp: byIndex.get(item.index)?.timestamp ?? item.sourceTimestamp,
          filename: written,
          format,
          mime: info.mime,
          size: item.bytes.byteLength,
        }
        if (!sink) { Object.assign(entry, encodeInline(item.bytes, info.mime)) }
        report.frames.push(entry)
        report.totalBytes += item.bytes.byteLength
      },
    )
    if (result.cancelled || signal?.aborted) {
      sink?.abort()
      report.cancelled = true
    } else {
      await sink?.finish()
      report.ok = true
    }
  } catch (error) {
    sink?.abort()
    if (signal?.aborted) {
      report.cancelled = true
    } else {
      throw error
    }
  } finally {
    signal?.removeEventListener('abort', onAbortExport)
  }
  return finish()
}

/**
 * Extract frames from a video and export them, driving the mounted `/video-frames` page when
 * there is one (so its settings and frame grid follow along). Elsewhere, `video` must be passed
 * inline and a temporary engine is used.
 */
export async function extractVideoFrames(opts: ExtractVideoFramesOptions = {}): Promise<VideoFramesReport> {
  const resolved = resolveVideoOptions(opts)
  if (opts.signal?.aborted) { throw abortError() }
  if (jobActive) { throw new Error('A video frame extraction is already in progress.') }
  if (!pageHost && opts.video === undefined) {
    throw new Error(`No video page is open. Open /video-frames and attach a video to input#${AGENT_VIDEO_INPUT_ID}, or pass video as a data: URL or { data, name, mime }.`)
  }
  jobActive = true
  let engine: VideoFrameEngine | null = null
  let host = pageHost
  if (!host) {
    engine = new VideoFrameEngine()
    host = temporaryHost(engine)
  }
  try {
    return await runJob(host, opts, resolved)
  } finally {
    jobActive = false
    engine?.dispose()
  }
}
