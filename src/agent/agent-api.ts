import { applyFlags, flagsFromInput, flagsFromParams } from '../shared/lib/flags'
import type { FlagValues, LooseFlags } from '../shared/lib/flags'
import { ACCEPT_ATTR, isSupportedName } from '../shared/lib/formats'
import { DEFAULT_SETTINGS } from '../shared/lib/settings'
import type { Settings } from '../shared/lib/settings'
import { generateTestImage } from '../features/generate/agent-generate'
import type { GenerateOptions } from '../features/generate/agent-generate'
import { inlineToFile, revokeAgentBlobUrls } from '../shared/lib/agent-io'
import type { InlineInput } from '../shared/lib/agent-io'
import { filesFromList } from '../features/convert/intake'
import { isGeneratePath, isHomePath, isVideoFramesPath } from '../shared/lib/router'
import { useStore } from '../features/convert/store'
import type { RunReport } from '../features/convert/store'
import { AGENT_VIDEO_INPUT_ID, extractVideoFrames } from '../features/video-frames/video-agent-bridge'
import type { ExtractVideoFramesOptions } from '../features/video-frames/video-agent-bridge'
import { getModelContext, registerWebMcpTools } from './webmcp'
import type { ModelContextLike, WebMcpTool } from './webmcp'

/** Unique, stable file input for browser tools: `input#jit-files`. */
export const AGENT_INPUT_ID = 'jit-files'

const RESERVED_PARAMS = ['agent', 'save']

const HELP = `just image things: scripting API (runs locally in WebAssembly, nothing is uploaded)

CONVERTER (/)
1. Add images: set local file paths on  input#${AGENT_INPUT_ID}  (any <input type=file> works too),
   or pass them inline:  justImageThings.addImages(["data:image/png;base64,...", { data, name, mime }])
   (data = a data: URL or raw base64; names are inferred from the MIME type when omitted).
2. Run:  await justImageThings.run("-f webp -q 75 --long-edge 1600")
   Returns a JSON RunReport ({ ok, cancelled, saved, total, failed, bytesIn, bytesOut, ms, files }).
   save: "files" downloads each output (default for <=10 images), "zip" downloads one archive
   (default for >10), "none" downloads nothing and returns each output in files[] as
   { mime, dataUrl } (<=256 KB) or { mime, blobUrl }.

Settings use the CLI's flag names, as a string or an object
({ format: "webp", quality: 75, "long-edge": 1600 }):
  -f/--format webp|avif|jpeg|png|jxl|gif|tiff|bmp|ico|qoi|original (aliases: jpg, jpegxl, tif, keep)
  -p/--preset web|compress|heic-jpeg|avif|favicon
  -q/--quality 0-100 (defaults jpeg 82, webp 80, avif 60, jxl 75)   --lossless (webp, avif, jxl)
  --effort n (png 0-6, webp 0-6, avif 0-10, jxl 1-9)   --colors n (png 0|2-256, gif 2-256)
  --background #hex   --no-progressive   --ico-sizes 16,24,32,48,64,128,256   --force-reencode
  --long-edge px | --max-width px | --max-height px | --fit WxH | --scale %   --upscale
  --resize-method lanczos3|mitchell|catrom|triangle
  --rename "{name}-{n:3}"  (tokens {name} {n} {n:3} {w} {h} {date} {fmt})   --start-at n
  --keep-exif  --keep-gps  --flat  --conflict rename|overwrite|skip  --workers 1-64
The same names work in the URL: /?f=webp&q=75&long-edge=1600 (applies for this visit only).

Other calls: .files(), .clear() (also revokes returned blob: URLs), .settings(), .configure(flags), .help
run(flags, { save: "files" | "zip" | "none", clear: false, images: [...], signal })

TEST IMAGES (any page; /generate for the UI)
  await justImageThings.generate({ width: 1280, height: 720, complexity: 45, seed: 42,
    format: "webp", lossless: false, targetBytes: 512000, save: "file" | "none" })

VIDEO FRAMES (/video-frames; attach a video to input#${AGENT_VIDEO_INPUT_ID} or pass it inline)
  await justImageThings.extractVideoFrames({ video?: "data:video/mp4;base64,...",
    mode: "all" | "fps" | "every-n" | "keyframes", fps: 1-120, everyN: 1-1000, startTime, endTime,
    maxFrames: 1-5000, format: "png" | "webp" | "jpeg", quality: 10-100, save: "zip" | "files" | "none" })

WebMCP (document.modelContext, or legacy navigator.modelContext), registered per page:
  /  convert_images, list_queued_images   /generate  generate_test_image
  /video-frames  extract_video_frames
Fetching remote images yourself needs CORS/CORP headers on the remote server: this page is
cross-origin isolated (Cross-Origin-Embedder-Policy: require-corp). Inline data: URLs always work.
Full docs: /llms.txt and /llms-full.txt`

interface RunOptions {
  save?: 'files' | 'zip' | 'none'
  clear?: boolean
  images?: InlineInput | Array<InlineInput>
  signal?: AbortSignal
}

let inlineCount = 0

function settingsFrom(flags: FlagValues): Settings {
  const { output, workers } = useStore.getState().settings
  return applyFlags(flags, { base: { ...DEFAULT_SETTINGS, output, workers } })
}

function configure(flags: LooseFlags | string) {
  useStore.getState().useLinkSettings(settingsFrom(flagsFromInput(flags)))
  return useStore.getState().settings
}

function files() {
  return useStore.getState().items.map((i) => ({ path: i.relPath, size: i.file.size, status: i.status }))
}

function decodeImages(images: InlineInput | Array<InlineInput>): Array<{ file: File; relPath: string }> {
  const list = Array.isArray(images) ? images : [images]
  if (!list.length) { throw new Error('No images given.') }
  return list.map((image, i) => {
    let file: File
    try {
      file = inlineToFile(image, `image-${++inlineCount}`)
    } catch (error) {
      throw new Error(`Image ${i + 1}: ${error instanceof Error ? error.message : error}`, { cause: error })
    }
    if (!isSupportedName(file.name)) {
      throw new Error(`Image ${i + 1} ("${file.name}", ${file.type}) is not a supported image type.`)
    }
    return { file, relPath: file.name }
  })
}

function queueDecoded(decoded: Array<{ file: File; relPath: string }>) {
  const before = useStore.getState().items.length
  useStore.getState().addFiles(decoded)
  return { added: useStore.getState().items.length - before, files: files() }
}

export function addImages(images: InlineInput | Array<InlineInput>) {
  if (useStore.getState().running) { throw new Error('A run is already in progress') }
  return queueDecoded(decodeImages(images))
}

function cancelRun() {
  useStore.getState().cancel()
}

function abortError(message: string): DOMException {
  return new DOMException(message, 'AbortError')
}

export async function run(flags?: LooseFlags | string, opts: RunOptions = {}): Promise<RunReport> {
  if (opts.save !== undefined && !['files', 'zip', 'none'].includes(opts.save)) {
    throw new Error('save must be "files", "zip" or "none".')
  }
  if (opts.signal?.aborted) { throw abortError('Conversion cancelled.') }
  if (useStore.getState().running) { throw new Error('A run is already in progress') }
  const settings = flags === undefined ? null : settingsFrom(flagsFromInput(flags))
  const decoded = opts.images === undefined ? null : decodeImages(opts.images)
  if (settings) { useStore.getState().useLinkSettings(settings) }
  if (decoded) { queueDecoded(decoded) }
  const store = useStore.getState()
  if (!store.items.length) {
    throw new Error(`No files queued. Set file paths on input#${AGENT_INPUT_ID}, call addImages(), or pass images.`)
  }
  const save = opts.save ?? (store.items.length > 10 ? 'zip' : 'files')
  opts.signal?.addEventListener('abort', cancelRun, { once: true })
  let report: RunReport | null
  try {
    report = await store.start({ save, signal: opts.signal })
  } finally {
    opts.signal?.removeEventListener('abort', cancelRun)
  }
  if (!report && opts.signal?.aborted) { throw abortError('Conversion cancelled.') }
  if (!report) { throw new Error('The run did not start') }
  if (opts.clear) { useStore.getState().clear() }
  return report
}

export function clear() {
  if (useStore.getState().running) { throw new Error('A run is already in progress; wait for it to finish before calling clear().') }
  useStore.getState().clear()
  revokeAgentBlobUrls()
}

function addAgentInput() {
  if (document.getElementById(AGENT_INPUT_ID)) { return }
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.accept = ACCEPT_ATTR
  input.id = AGENT_INPUT_ID
  input.hidden = true
  input.setAttribute('aria-label', 'Add images (for automation)')
  input.addEventListener('change', () => {
    if (input.files) { useStore.getState().addFiles(filesFromList(input.files)) }
    input.value = ''
  })
  document.body.append(input)
}

const INLINE_FILE_SCHEMA = {
  oneOf: [
    { type: 'string', description: 'A data: URL, e.g. "data:image/png;base64,iVBOR..."' },
    {
      type: 'object',
      properties: {
        data: { type: 'string', description: 'A data: URL or raw base64' },
        name: { type: 'string', description: 'File name; inferred from mime when omitted' },
        mime: { type: 'string', description: 'MIME type, e.g. image/png' },
      },
      required: ['data'],
    },
  ],
}

const COEP_NOTE =
  'The page is cross-origin isolated (COEP require-corp), so it cannot fetch arbitrary remote URLs ' +
  'unless they send CORS/CORP headers; pass files inline as data: URLs or base64 instead.'

const str = (value: unknown) => (typeof value === 'string' ? value : undefined)
const num = (value: unknown) => (typeof value === 'number' ? value : undefined)

const CONVERT_TOOLS: ReadonlyArray<WebMcpTool> = [
  {
    name: 'convert_images',
    description:
      'Convert, compress, resize or rename images locally in the browser (nothing is uploaded). ' +
      'Processes the images queued on the page plus any passed in `images`. ' +
      'save "files"/"zip" downloads the results; save "none" returns each output inline as a data: URL (<=256 KB) or blob: URL. ' +
      `Returns a JSON RunReport. ${COEP_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        flags: { type: 'string', description: 'CLI-style settings, e.g. "-f webp -q 75 --long-edge 1600"' },
        save: { type: 'string', enum: ['files', 'zip', 'none'] },
        images: { type: 'array', items: INLINE_FILE_SCHEMA, description: 'Images to queue before running' },
        clear: { type: 'boolean', description: 'Empty the queue after the run' },
      },
    },
    annotations: { readOnlyHint: false },
    execute: (input, options) =>
      run(str(input?.flags), {
        save: str(input?.save) as RunOptions['save'],
        images: Array.isArray(input?.images) ? (input.images as Array<InlineInput>) : undefined,
        clear: input?.clear === true,
        signal: options?.signal,
      }),
  },
  {
    name: 'list_queued_images',
    description: 'List the images queued on the page.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: async () => ({ files: files() }),
  },
]

const GENERATE_TOOLS: ReadonlyArray<WebMcpTool> = [
  {
    name: 'generate_test_image',
    description:
      'Generate a deterministic synthetic test image locally (by size, colour complexity, seed, format and optional target file size within ±10%). ' +
      'save "file" downloads it; save "none" returns it inline as a data: URL (<=256 KB) or blob: URL. Returns a JSON report.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'integer', minimum: 1, maximum: 8192, description: 'Default 1280 (40 MP max in total)' },
        height: { type: 'integer', minimum: 1, maximum: 8192, description: 'Default 720' },
        complexity: { type: 'number', minimum: 0, maximum: 100, description: '0 flat … 100 noise. Default 45' },
        seed: { type: 'integer', minimum: 0, maximum: 2_147_483_647, description: 'Default 42' },
        format: { type: 'string', enum: ['webp', 'avif', 'jpeg', 'jpg', 'png', 'jxl', 'jpegxl', 'gif', 'tiff', 'tif', 'bmp', 'ico', 'qoi'] },
        lossless: { type: 'boolean', description: 'webp, avif and jxl only' },
        targetBytes: { type: 'integer', minimum: 1, description: 'Aim for this file size (±10%)' },
        save: { type: 'string', enum: ['file', 'none'] },
      },
    },
    annotations: { readOnlyHint: false },
    execute: (input, options) =>
      generateTestImage({
        width: num(input?.width),
        height: num(input?.height),
        complexity: num(input?.complexity),
        seed: num(input?.seed),
        format: str(input?.format),
        lossless: typeof input?.lossless === 'boolean' ? input.lossless : undefined,
        targetBytes: num(input?.targetBytes),
        save: str(input?.save) as GenerateOptions['save'],
        signal: options?.signal,
      }),
  },
]

const VIDEO_TOOLS: ReadonlyArray<WebMcpTool> = [
  {
    name: 'extract_video_frames',
    description:
      'Extract frames from a video locally with WebCodecs and export them as PNG, WebP or JPEG. ' +
      `Uses the video loaded on the page (attach one to input#${AGENT_VIDEO_INPUT_ID}) or \`video\` passed inline. ` +
      'save "zip"/"files" downloads the frames; save "none" returns each frame inline as a data: URL (<=256 KB) or blob: URL. ' +
      `Returns a JSON report. ${COEP_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        video: { ...INLINE_FILE_SCHEMA, description: 'Optional video as a data: URL or { data, name?, mime? }' },
        mode: { type: 'string', enum: ['all', 'fps', 'every-n', 'keyframes'], description: 'Default "all"' },
        fps: { type: 'number', minimum: 1, maximum: 120, description: 'For mode "fps". Default 2' },
        everyN: { type: 'integer', minimum: 1, maximum: 1000, description: 'For mode "every-n". Default 5' },
        startTime: { type: 'number', minimum: 0, description: 'Seconds' },
        endTime: { type: 'number', minimum: 0, description: 'Seconds; defaults to the end of the clip' },
        maxFrames: { type: 'integer', minimum: 1, maximum: 5000 },
        format: { type: 'string', enum: ['png', 'webp', 'jpeg'] },
        quality: { type: 'number', minimum: 10, maximum: 100, description: 'webp and jpeg only' },
        save: { type: 'string', enum: ['zip', 'files', 'none'] },
      },
    },
    annotations: { readOnlyHint: false },
    execute: (input, options) =>
      extractVideoFrames({
        video: input?.video as InlineInput | undefined,
        mode: str(input?.mode) as ExtractVideoFramesOptions['mode'],
        fps: num(input?.fps),
        everyN: num(input?.everyN),
        startTime: num(input?.startTime),
        endTime: num(input?.endTime),
        maxFrames: num(input?.maxFrames),
        format: str(input?.format) as ExtractVideoFramesOptions['format'],
        quality: num(input?.quality),
        save: str(input?.save) as ExtractVideoFramesOptions['save'],
        signal: options?.signal,
      }),
  },
]

/** The WebMCP tools a route exposes: converter tools on `/`, the generator on `/generate`, frames on `/video-frames`, none elsewhere. */
export function webMcpToolsForPath(pathname: string): ReadonlyArray<WebMcpTool> {
  if (isHomePath(pathname)) { return CONVERT_TOOLS }
  if (isGeneratePath(pathname)) { return GENERATE_TOOLS }
  if (isVideoFramesPath(pathname)) { return VIDEO_TOOLS }
  return []
}

let activeWebMcpCleanup: (() => void) | null = null

/**
 * Register the current route's WebMCP tools, replacing any registered for a previous route.
 * Returns a cleanup that unregisters them, for `useEffect`.
 */
export function syncWebMcpForRoute(pathname: string, mc: ModelContextLike | null = getModelContext()): () => void {
  activeWebMcpCleanup?.()
  const cleanup = registerWebMcpTools(webMcpToolsForPath(pathname), mc)
  activeWebMcpCleanup = cleanup
  return () => {
    cleanup()
    if (activeWebMcpCleanup === cleanup) { activeWebMcpCleanup = null }
  }
}

/** Apply `?f=webp&q=75…` for this visit. Returns false when the link has no settings. */
export function applyLinkSettings(search: string): boolean {
  const { flags } = flagsFromParams(new URLSearchParams(search), RESERVED_PARAMS)
  if (!Object.keys(flags).length) { return false }
  try {
    useStore.getState().useLinkSettings(settingsFrom(flags))
    return true
  } catch (error) {
    // oxlint-disable-next-line no-console -- the visitor's only sign that the link's settings were ignored
    console.warn(`Ignoring settings in the link: ${error instanceof Error ? error.message : error}`)
    return false
  }
}

export function installAgentApi() {
  applyLinkSettings(location.search)
  const api = {
    version: 2,
    help: HELP,
    run,
    configure,
    files,
    addImages,
    generate: generateTestImage,
    extractVideoFrames,
    settings: () => useStore.getState().settings,
    clear,
  }
  Object.defineProperty(window, 'justImageThings', { value: api, configurable: true })
  if (document.body) {
    installPageTools()
  } else {
    document.addEventListener('DOMContentLoaded', installPageTools, { once: true })
  }
}

function installPageTools() {
  addAgentInput()
}
