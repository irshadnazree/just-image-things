import { FORMAT_BY_ID, resolveOutputFormat, sniffFormat } from '../shared/lib/formats'
import type { EncodableFormat, InputFormat } from '../shared/lib/formats'
import { hasAlpha } from './codecs/bmp'
import { extractExifSegment, insertExifSegment, patchExifSegment, readOrientation, stripJpegMetadata } from './exif'
import { targetSize } from './target-size'
import type { Settings } from '../shared/lib/settings'
import { decodeImageWithBitmap, decodeToBitmap } from './decode'
import { encodeImage, warmupEncoder } from './encode'
import { resizeImage } from './resize'
import type { ErrorResult, PreviewRequest, PreviewResult, ProcessRequest, ProcessResult, WorkerRequest } from './protocol'

const OOM_PATTERN = /memory|allocation|out of bounds|aborted\(|array buffer|invalid array length/i
const SNIFF_BYTES = 4096

const PREVIEW_LRU_MAX_ENTRIES = 6
const PREVIEW_LRU_MAX_BYTES = 16 * 1024 * 1024
const PREVIEW_LRU_MAX_SINGLE_BYTES = 8 * 1024 * 1024

interface PreviewSourceCache {
  key: string
  inputFormat: InputFormat
  img: ImageData
  sourceWidth: number
  sourceHeight: number
  alpha: boolean | undefined
  exifSegment: Uint8Array | null | undefined
  resized?: { key: string; img: ImageData }
}

interface CachedPreviewOutput {
  bytes: Uint8Array
  format: EncodableFormat
  inputFormat: InputFormat
  width: number
  height: number
  sourceWidth: number
  sourceHeight: number
  isLossless: boolean
  resizeKey: string | null
}

let previewCache: PreviewSourceCache | null = null
const outputLru = new Map<string, CachedPreviewOutput>()
let outputLruBytes = 0
let cacheEpoch = 0

function clearPreviewCaches() {
  cacheEpoch += 1
  previewCache = null
  outputLru.clear()
  outputLruBytes = 0
}

function previewEncodeKey(settings: Settings): string {
  const { format, quality, lossless, effort, jpeg, png, gif, ico, resize, metadata } = settings
  return JSON.stringify({ format, quality, lossless, effort, jpeg, png, gif, ico, resize, metadata })
}

function storePreviewOutput(key: string, entry: CachedPreviewOutput) {
  const existing = outputLru.get(key)
  if (existing) {
    outputLru.delete(key)
    outputLruBytes -= existing.bytes.byteLength
  }
  outputLru.set(key, entry)
  outputLruBytes += entry.bytes.byteLength
  while (outputLru.size > PREVIEW_LRU_MAX_ENTRIES || outputLruBytes > PREVIEW_LRU_MAX_BYTES) {
    const oldestKey = outputLru.keys().next().value
    if (oldestKey === undefined) { break }
    const oldest = outputLru.get(oldestKey)
    outputLru.delete(oldestKey)
    if (oldest) { outputLruBytes -= oldest.bytes.byteLength }
  }
}

function isLosslessOutput(format: EncodableFormat, settings: Settings): boolean {
  switch (format) {
    case 'png':
      return settings.png.colors === 0
    case 'bmp':
    case 'qoi':
    case 'tiff':
      return true
    case 'webp':
      return settings.lossless.webp
    case 'avif':
      return settings.lossless.avif
    case 'jxl':
      return settings.lossless.jxl
    default:
      return false
  }
}

function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : bytes.slice().buffer
}

function decodeEncodedBitmap(format: EncodableFormat, bytes: Uint8Array): Promise<ImageBitmap> {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: FORMAT_BY_ID[format].mime })
  return decodeToBitmap(format, blob, () => Promise.resolve(exactBuffer(bytes)))
}

function keepOriginal(bytes: Uint8Array, isJpeg: boolean, metadata: { keepExif: boolean; stripGps: boolean }): ArrayBuffer {
  if (!isJpeg) { return bytes.buffer as ArrayBuffer }
  let exif: Uint8Array | null = null
  if (metadata.keepExif) {
    exif = extractExifSegment(bytes)
    if (exif) { patchExifSegment(exif, { stripGps: metadata.stripGps, reencoded: false }) }
  }
  return stripJpegMetadata(bytes, exif).slice().buffer
}

async function postCachedPreview(
  req: PreviewRequest,
  lruKey: string,
  hit: CachedPreviewOutput,
  started: number,
  getFullBuffer: () => Promise<ArrayBuffer>,
): Promise<boolean> {
  outputLru.delete(lruKey)
  outputLru.set(lruKey, hit)

  const source = previewCache?.key === req.sourceKey ? previewCache : null
  let encodedFrom: ImageData | null = null
  if (source) {
    if (hit.resizeKey === null) {
      encodedFrom = source.img
    } else if (source.resized?.key === hit.resizeKey) {
      encodedFrom = source.resized.img
    }
  }

  let before: ImageBitmap | null = null
  let after: ImageBitmap | null = null
  try {
    if (hit.isLossless && encodedFrom) {
      after = await createImageBitmap(encodedFrom)
    } else {
      try {
        after = await decodeEncodedBitmap(hit.format, hit.bytes)
      } catch {
        if (!encodedFrom) { return false }
        after = await createImageBitmap(encodedFrom)
      }
    }

    if (!req.skipBefore) {
      before = source ? await createImageBitmap(source.img) : await decodeToBitmap(hit.inputFormat, req.file, getFullBuffer)
    }

    const result: PreviewResult = {
      type: 'preview',
      id: req.id,
      format: hit.format,
      inputFormat: hit.inputFormat,
      width: hit.width,
      height: hit.height,
      sourceWidth: hit.sourceWidth,
      sourceHeight: hit.sourceHeight,
      keptOriginal: false,
      ms: performance.now() - started,
      size: hit.bytes.byteLength,
      before,
      after,
    }
    const transfer: Array<Transferable> = before ? [before, after] : [after]
    postMessage(result, { transfer })
    return true
  } catch (error) {
    before?.close()
    after?.close()
    throw error
  }
}

async function run(req: ProcessRequest | PreviewRequest) {
  const started = performance.now()
  const epoch = cacheEpoch
  const { settings } = req

  let fullBuffer: ArrayBuffer | null = null
  let fullBytes: Uint8Array | null = null
  const getFullBuffer = async (): Promise<ArrayBuffer> => {
    if (!fullBuffer) {
      fullBuffer = await req.file.arrayBuffer()
      fullBytes = new Uint8Array(fullBuffer)
    }
    return fullBuffer
  }
  const getFullBytes = async (): Promise<Uint8Array> => {
    if (!fullBytes) {
      const buf = await getFullBuffer()
      fullBytes = new Uint8Array(buf)
    }
    return fullBytes
  }

  const cacheKey = req.type === 'preview' && !req.raster && req.sourceKey ? req.sourceKey : null
  const wantBefore = req.type === 'preview' && !req.skipBefore

  const lruKey = cacheKey ? `${cacheKey}|${previewEncodeKey(settings)}` : null
  if (req.type === 'preview' && lruKey) {
    const hit = outputLru.get(lruKey)
    if (hit && (await postCachedPreview(req, lruKey, hit, started, getFullBuffer))) { return }
  }

  let cache: PreviewSourceCache | null = cacheKey && previewCache?.key === cacheKey ? previewCache : null
  if (cacheKey && !cache) { previewCache = null }

  let inputFormat: InputFormat
  let sourceImg: ImageData
  let before: ImageBitmap | null = null
  if (cache) {
    inputFormat = cache.inputFormat
    sourceImg = cache.img
  } else {
    let headBytes: Uint8Array
    if (req.file.size <= SNIFF_BYTES) {
      headBytes = await getFullBytes()
    } else {
      headBytes = new Uint8Array(await req.file.slice(0, SNIFF_BYTES).arrayBuffer())
    }
    const sniffed = sniffFormat(headBytes, req.name)
    if (!sniffed) { throw new Error('Unrecognised image format') }
    inputFormat = sniffed

    const raster = req.raster
    const decodeSource = raster ?? req.file
    const decodeBuffer = raster ? () => raster.arrayBuffer() : getFullBuffer
    const keepOpaqueBitmap = wantBefore && !raster && inputFormat === 'jpeg'
    const decoded = await decodeImageWithBitmap(raster ? 'png' : inputFormat, decodeSource, decodeBuffer, keepOpaqueBitmap)
    sourceImg = decoded.imageData
    before = decoded.bitmap
    if (cacheKey) {
      cache = {
        key: cacheKey,
        inputFormat,
        img: sourceImg,
        sourceWidth: sourceImg.width,
        sourceHeight: sourceImg.height,
        alpha: undefined,
        exifSegment: undefined,
      }
      if (epoch === cacheEpoch) { previewCache = cache }
    }
  }

  let after: ImageBitmap | null = null
  try {
    if (wantBefore && !before) { before = await createImageBitmap(sourceImg) }
    const sourceWidth = sourceImg.width
    const sourceHeight = sourceImg.height

    const knownOpaqueInput = inputFormat === 'jpeg'
    let alpha: boolean | undefined = cache?.alpha ?? (knownOpaqueInput ? false : undefined)
    const getAlpha = () => {
      if (alpha === undefined) {
        alpha = hasAlpha(sourceImg)
        if (cache && epoch === cacheEpoch) { cache.alpha = alpha }
      }
      return alpha
    }

    const format = resolveOutputFormat(settings.format, inputFormat, false)

    let img = sourceImg
    let resizeKey: string | null = null
    if (format !== 'ico' && !req.raster) {
      const size = targetSize(sourceImg.width, sourceImg.height, settings.resize)
      if (size) {
        resizeKey = `${size.width}x${size.height}:${settings.resize.method}`
        if (cache?.resized?.key === resizeKey) {
          img = cache.resized.img
        } else {
          img = await resizeImage(sourceImg, size.width, size.height, settings.resize.method, getAlpha())
          if (cache && epoch === cacheEpoch) { cache.resized = { key: resizeKey, img } }
        }
      }
    }

    const mtThreads = req.type === 'preview' ? Math.max(2, Math.min(8, navigator.hardwareConcurrency || 4)) : req.mtThreads
    let out = await encodeImage(format, img, settings, { alpha, mtThreads })

    if (settings.metadata.keepExif && inputFormat === 'jpeg' && format === 'jpeg') {
      let segment: Uint8Array | null
      if (cache) {
        let cached = cache.exifSegment
        if (cached === undefined) {
          cached = extractExifSegment(await getFullBytes())
          if (epoch === cacheEpoch) { cache.exifSegment = cached }
        }
        segment = cached ? cached.slice() : null
      } else {
        segment = extractExifSegment(await getFullBytes())
      }
      if (segment) {
        patchExifSegment(segment, {
          width: img.width,
          height: img.height,
          stripGps: settings.metadata.stripGps,
          reencoded: true,
        })
        out = insertExifSegment(out, segment)
      }
    }

    const unchangedSize = img.width === sourceWidth && img.height === sourceHeight
    let keptOriginal = false
    if (
      req.type === 'process' &&
      settings.output.skipIfLarger &&
      format === inputFormat &&
      unchangedSize &&
      out.byteLength >= req.file.size
    ) {
      // WARNING: a rotated JPEG can't drop its EXIF without turning sideways, so it must be re-encoded.
      const rotatedJpeg =
        inputFormat === 'jpeg' &&
        !settings.metadata.keepExif &&
        readOrientation(extractExifSegment(await getFullBytes())) !== 1
      keptOriginal = !rotatedJpeg
    }

    const meta = {
      id: req.id,
      format,
      inputFormat,
      width: format === 'ico' ? Math.max(...settings.ico.sizes) : img.width,
      height: format === 'ico' ? Math.max(...settings.ico.sizes) : img.height,
      sourceWidth,
      sourceHeight,
      keptOriginal,
      ms: performance.now() - started,
    }

    if (req.type === 'preview') {
      const isLossless = isLosslessOutput(format, settings)
      if (lruKey && epoch === cacheEpoch && out.byteLength <= PREVIEW_LRU_MAX_SINGLE_BYTES) {
        storePreviewOutput(lruKey, {
          bytes: out.slice(),
          format,
          inputFormat,
          width: meta.width,
          height: meta.height,
          sourceWidth,
          sourceHeight,
          isLossless,
          resizeKey,
        })
      }
      if (isLossless) {
        after = await createImageBitmap(img)
      } else {
        try {
          after = await decodeEncodedBitmap(format, out)
        } catch {
          after = await createImageBitmap(img)
        }
      }
      const result: PreviewResult = { ...meta, type: 'preview', size: out.byteLength, before, after }
      const transfer: Array<Transferable> = before ? [before, after] : [after]
      postMessage(result, { transfer })
      return
    }

    const outBuffer = keptOriginal
      ? keepOriginal(await getFullBytes(), inputFormat === 'jpeg', settings.metadata)
      : exactBuffer(out)
    const result: ProcessResult = { ...meta, type: 'done', bytes: outBuffer }
    postMessage(result, { transfer: [outBuffer] })
  } catch (error) {
    before?.close()
    after?.close()
    throw error
  }
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data
  if (req.type === 'warmup') {
    await warmupEncoder(req.format, req.effortPng, req.mtThreads).catch(() => undefined)
    return
  }
  if (req.type === 'clear-cache') {
    clearPreviewCaches()
    return
  }
  try {
    if (req.type === 'generate') {
      clearPreviewCaches()
      const { runGenerate } = await import('../features/generate/worker/generate')
      await runGenerate(req)
    } else {
      if (req.type === 'process') { clearPreviewCaches() }
      await run(req)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const result: ErrorResult = {
      type: 'error',
      id: req.id,
      message,
      oom: error instanceof RangeError || OOM_PATTERN.test(message),
    }
    postMessage(result)
  }
}
