import { parseFormatName } from '../../shared/lib/flags'
import { FORMAT_BY_ID } from '../../shared/lib/formats'
import type { EncodableFormat } from '../../shared/lib/formats'
import { formatGeneratedFilename, validateDimensions } from './synthesis'
import { encodeInline } from '../../shared/lib/agent-io'
import { GeneratorRunner } from './generator'
import type { GenerateResult } from './generator'
import { CancelledError } from '../../engine/pool'
import { triggerDownload } from '../../shared/lib/sinks'

/** Options for `justImageThings.generate()` and the `generate_test_image` WebMCP tool. */
export interface GenerateOptions {
  width?: number
  height?: number
  complexity?: number
  seed?: number
  format?: string
  lossless?: boolean
  targetBytes?: number | null
  save?: 'file' | 'none'
  signal?: AbortSignal
}

/** What `justImageThings.generate()` resolves to. */
export interface GenerateReport {
  ok: true
  filename: string
  width: number
  height: number
  format: EncodableFormat
  mime: string
  size: number
  lossless: boolean
  quality: number | null
  complexity: number
  complexityAdjusted: boolean
  seed: number
  targetBytes: number | null
  status: GenerateResult['status']
  attempts: number
  ms: number
  saved: { to: 'downloads'; name: string } | { to: 'none' }
  dataUrl?: string
  blobUrl?: string
}

const MAX_SEED = 2_147_483_647
const GENERATABLE = Object.keys(FORMAT_BY_ID).join(', ')

function abortError(): DOMException {
  return new DOMException('Image generation cancelled.', 'AbortError')
}

function numberOption(name: string, value: unknown, fallback: number): number {
  if (value === undefined || value === null) { return fallback }
  if (typeof value !== 'number' || !Number.isFinite(value)) { throw new TypeError(`${name} must be a number.`) }
  return value
}

/** Validate generator options and fill in the `/generate` page defaults. Throws on bad values. */
export function resolveGenerateOptions(opts: GenerateOptions = {}) {
  const width = numberOption('width', opts.width, 1280)
  const height = numberOption('height', opts.height, 720)
  const dimensionError = validateDimensions(width, height)
  if (dimensionError) { throw new RangeError(dimensionError) }

  const complexity = numberOption('complexity', opts.complexity, 45)
  if (complexity < 0 || complexity > 100) { throw new RangeError('complexity must be between 0 and 100.') }

  const seed = numberOption('seed', opts.seed, 42)
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) {
    throw new RangeError(`seed must be a whole number between 0 and ${MAX_SEED}.`)
  }

  const formatName = opts.format ?? 'webp'
  if (typeof formatName !== 'string') { throw new TypeError('format must be a string.') }
  const parsed = parseFormatName(formatName)
  if (parsed === 'original') { throw new RangeError(`format "${formatName}" cannot be generated. Choose from ${GENERATABLE}.`) }
  if (!parsed) { throw new RangeError(`Unknown format "${formatName}". Choose from ${GENERATABLE} (aliases: jpg, jpegxl, tif).`) }
  const format: EncodableFormat = parsed

  if (opts.lossless !== undefined && typeof opts.lossless !== 'boolean') { throw new TypeError('lossless must be true or false.') }
  const lossless = Boolean(opts.lossless) && FORMAT_BY_ID[format].losslessToggle

  let targetBytes: number | null = null
  if (opts.targetBytes !== undefined && opts.targetBytes !== null) {
    if (typeof opts.targetBytes !== 'number' || !Number.isInteger(opts.targetBytes) || opts.targetBytes < 1) {
      throw new RangeError('targetBytes must be a positive whole number of bytes.')
    }
    targetBytes = opts.targetBytes
  }

  const save = opts.save ?? 'file'
  if (save !== 'file' && save !== 'none') { throw new RangeError('save must be "file" or "none".') }

  return { width, height, complexity: Math.round(complexity), seed, format, lossless, targetBytes, save }
}

/**
 * Generate one deterministic test image in a worker (the same pipeline as `/generate`).
 * `save: "file"` downloads it; `save: "none"` returns it as `dataUrl` (≤256 KB) or `blobUrl`.
 * Rejects with an `AbortError` when `signal` aborts.
 */
export async function generateTestImage(opts: GenerateOptions = {}): Promise<GenerateReport> {
  const { save, ...request } = resolveGenerateOptions(opts)
  const { signal } = opts
  if (signal?.aborted) { throw abortError() }
  const runner = new GeneratorRunner()
  const onAbort = () => runner.cancel()
  signal?.addEventListener('abort', onAbort, { once: true })
  let result: GenerateResult | null = null
  try {
    try {
      result = await runner.run(request)
    } catch (error) {
      if (error instanceof CancelledError) { throw abortError() }
      throw error
    }
    const info = FORMAT_BY_ID[result.format]
    const filename = formatGeneratedFilename(result.width, result.height, result.bytes.byteLength, info.ext)
    const base = {
      ok: true as const,
      filename,
      width: result.width,
      height: result.height,
      format: result.format,
      mime: info.mime,
      size: result.bytes.byteLength,
      lossless: result.lossless,
      quality: result.quality,
      complexity: result.complexity,
      complexityAdjusted: result.complexityAdjusted,
      seed: request.seed,
      targetBytes: result.targetBytes,
      status: result.status,
      attempts: result.attempts,
      ms: Math.round(result.ms),
    }
    if (save === 'none') {
      return { ...base, saved: { to: 'none' }, ...encodeInline(result.bytes, info.mime) }
    }
    triggerDownload(new Blob([result.bytes], { type: info.mime }), filename)
    return { ...base, saved: { to: 'downloads', name: filename } }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    result?.preview.close()
    runner.dispose()
  }
}
