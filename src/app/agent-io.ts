import { extensionOf, sniffFormat } from '../lib/formats'

/** Outputs up to this many bytes come back inline as a `data:` URL; larger ones as a `blob:` URL. */
export const INLINE_BASE64_LIMIT = 256 * 1024

/** An inline file from a browser agent: a `data:` URL, or raw/`data:` base64 with an optional name and MIME type. */
export type InlineInput = string | { data: string; name?: string; mime?: string }

export interface DecodedInline {
  bytes: Uint8Array<ArrayBuffer>
  mime: string
  name: string
}

/** Either a `data:` URL (small outputs) or a `blob:` URL (large outputs) for one output file. */
export type InlineOutput = { dataUrl: string; blobUrl?: undefined } | { blobUrl: string; dataUrl?: undefined }

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/png': 'png',
  'image/apng': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/jxl': 'jxl',
  'image/gif': 'gif',
  'image/tiff': 'tiff',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/svg+xml': 'svg',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/qoi': 'qoi',
  'video/mp4': 'mp4',
  'video/x-m4v': 'm4v',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'video/mp2t': 'ts',
  'video/3gpp': '3gp',
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  jxl: 'image/jxl',
  gif: 'image/gif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  qoi: 'image/qoi',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  ts: 'video/mp2t',
  '3gp': 'video/3gpp',
}

const DATA_URL = /^data:([^,]*),(.*)$/s
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const CHUNK = 3 * 8192

/** Decode standard or URL-safe base64 (whitespace ignored). Throws on malformed input. */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const clean = base64.replaceAll(/\s+/g, '').replaceAll('-', '+').replaceAll('_', '/')
  if (!clean) { throw new Error('The base64 payload is empty.') }
  const padded = clean.length % 4 === 0 ? clean : clean + '='.repeat(4 - (clean.length % 4))
  if (clean.length % 4 === 1 || !BASE64.test(padded)) { throw new Error('The payload is not valid base64.') }
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new Error('The payload is not valid base64.')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) { bytes[i] = binary.charCodeAt(i) }
  return bytes
}

/** Encode bytes as base64 in chunks, so large buffers never overflow `String.fromCharCode`'s argument limit. */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: Array<string> = []
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + CHUNK))))
  }
  return parts.join('')
}

function parseDataUrl(url: string): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const match = DATA_URL.exec(url.trim())
  if (!match) { throw new Error('Malformed data: URL (expected "data:<mime>[;base64],<payload>").') }
  const params = match[1].split(';').map((p) => p.trim())
  const mime = (params[0] || '').toLowerCase()
  const isBase64 = params.slice(1).some((p) => p.toLowerCase() === 'base64')
  const payload = match[2]
  if (isBase64) { return { bytes: base64ToBytes(payload), mime } }
  let text: string
  try {
    text = decodeURIComponent(payload)
  } catch {
    throw new Error('Malformed data: URL (invalid percent-encoding).')
  }
  if (!text) { throw new Error('The data: URL payload is empty.') }
  return { bytes: new TextEncoder().encode(text), mime }
}

function baseName(name: string): string {
  return name.split(/[\\/]/).at(-1)?.trim() ?? ''
}

function specificMime(mime: string): string {
  return mime && mime !== 'application/octet-stream' ? mime : ''
}

function sniffMime(bytes: Uint8Array): string {
  const format = sniffFormat(bytes)
  if (!format) { return '' }
  return MIME_BY_EXT[format === 'jpeg' ? 'jpg' : format] ?? ''
}

/** The usual extension for a MIME type, e.g. `image/jpeg` → `jpg`. */
export function extensionForMime(mime: string): string | null {
  return EXT_BY_MIME[mime.toLowerCase()] ?? null
}

/** The usual MIME type for a file name's extension, or `''` when unknown. */
export function mimeForName(name: string): string {
  return MIME_BY_EXT[extensionOf(name)] ?? ''
}

/**
 * Decode an inline image or video from an agent. Accepts a `data:` URL (base64 or
 * percent-encoded, e.g. `data:image/svg+xml,<svg…>`), or `{ data, name?, mime? }` where
 * `data` is a `data:` URL or raw base64. Missing names get an extension from the MIME type.
 */
export function decodeInline(input: InlineInput, fallbackStem = 'file'): DecodedInline {
  const spec = typeof input === 'string' ? { data: input } : input
  if (!spec || typeof spec !== 'object' || typeof spec.data !== 'string') {
    throw new Error('Inline files must be a data: URL string or { data: string, name?: string, mime?: string }.')
  }
  const data = spec.data.trim()
  const decoded = /^data:/i.test(data) ? parseDataUrl(data) : { bytes: base64ToBytes(data), mime: '' }
  const givenName = typeof spec.name === 'string' ? baseName(spec.name) : ''
  const mime =
    specificMime(typeof spec.mime === 'string' ? spec.mime.trim().toLowerCase() : '') ||
    specificMime(decoded.mime) ||
    mimeForName(givenName) ||
    sniffMime(decoded.bytes)
  let name = givenName
  const ext = extensionForMime(mime)
  if (!name) {
    name = ext ? `${fallbackStem}.${ext}` : fallbackStem
  } else if (!extensionOf(name) && ext) {
    name = `${name}.${ext}`
  }
  return { bytes: decoded.bytes, mime: mime || 'application/octet-stream', name }
}

/** Decode an inline payload straight into a `File`. */
export function inlineToFile(input: InlineInput, fallbackStem = 'file'): File {
  const { bytes, mime, name } = decodeInline(input, fallbackStem)
  return new File([bytes], name, { type: mime })
}

const agentBlobUrls = new Set<string>()

/**
 * Return an output inline: a `data:` URL when it is at most {@link INLINE_BASE64_LIMIT} bytes,
 * otherwise a tracked `blob:` URL (revoked by {@link revokeAgentBlobUrls}).
 */
export function encodeInline(data: ArrayBuffer | Uint8Array, mime: string): InlineOutput {
  const bytes = ArrayBuffer.isView(data) ? data : new Uint8Array(data)
  const type = mime || 'application/octet-stream'
  if (bytes.byteLength <= INLINE_BASE64_LIMIT) {
    return { dataUrl: `data:${type};base64,${bytesToBase64(bytes)}` }
  }
  const blobUrl = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }))
  agentBlobUrls.add(blobUrl)
  return { blobUrl }
}

/** Revoke every `blob:` URL handed to agents so far. Returns how many were revoked. */
export function revokeAgentBlobUrls(): number {
  const count = agentBlobUrls.size
  for (const url of agentBlobUrls) { URL.revokeObjectURL(url) }
  agentBlobUrls.clear()
  return count
}
