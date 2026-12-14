import { resolveObjectURL } from 'node:buffer'
import { afterEach, describe, expect, it } from 'vitest'
import {
  INLINE_BASE64_LIMIT,
  base64ToBytes,
  bytesToBase64,
  decodeInline,
  encodeInline,
  inlineToFile,
  revokeAgentBlobUrls,
} from '../agent-io'

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const pngBase64 = Buffer.from(PNG_HEADER).toString('base64')

afterEach(() => {
  revokeAgentBlobUrls()
})

describe('decodeInline', () => {
  it('decodes a base64 data: URL and names the file from its MIME type', () => {
    const decoded = decodeInline(`data:image/png;base64,${pngBase64}`, 'image-1')
    expect([...decoded.bytes]).toEqual(PNG_HEADER)
    expect(decoded.mime).toBe('image/png')
    expect(decoded.name).toBe('image-1.png')
  })

  it('decodes raw base64 with an explicit name and sniffs the MIME type from the bytes', () => {
    const decoded = decodeInline({ data: pngBase64, name: 'folder/logo.png' })
    expect([...decoded.bytes]).toEqual(PNG_HEADER)
    expect(decoded.name).toBe('logo.png')
    expect(decoded.mime).toBe('image/png')
  })

  it('infers the MIME type from raw base64 bytes when no name or mime is given', () => {
    const decoded = decodeInline(pngBase64, 'img')
    expect(decoded.mime).toBe('image/png')
    expect(decoded.name).toBe('img.png')
  })

  it('prefers an explicit mime and appends its extension to a bare name', () => {
    const decoded = decodeInline({ data: Buffer.from('fake').toString('base64'), name: 'clip', mime: 'video/mp4' })
    expect(decoded.name).toBe('clip.mp4')
    expect(decoded.mime).toBe('video/mp4')
  })

  it('decodes a percent-encoded SVG data: URL', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'
    const decoded = decodeInline(`data:image/svg+xml,${encodeURIComponent(svg)}`)
    expect(new TextDecoder().decode(decoded.bytes)).toBe(svg)
    expect(decoded.mime).toBe('image/svg+xml')
    expect(decoded.name).toBe('file.svg')
  })

  it('decodes a data: URL with extra parameters and URL-safe base64', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xfe])
    const urlSafe = Buffer.from(bytes).toString('base64url')
    const decoded = decodeInline(`data:image/webp;charset=binary;base64,${urlSafe}`)
    expect([...decoded.bytes]).toEqual([...bytes])
    expect(decoded.mime).toBe('image/webp')
  })

  it('rejects malformed input with clear errors', () => {
    expect(() => decodeInline('data:image/png;base64')).toThrow(/Malformed data: URL/)
    expect(() => decodeInline('data:image/png;base64,@@@')).toThrow(/not valid base64/)
    expect(() => decodeInline('not base64 at all!')).toThrow(/not valid base64/)
    expect(() => decodeInline('A')).toThrow(/not valid base64/)
    expect(() => decodeInline('')).toThrow(/empty/)
    expect(() => decodeInline('data:image/svg+xml,%E0%A4%A')).toThrow(/percent-encoding/)
    expect(() => decodeInline({ name: 'x.png' } as unknown as { data: string })).toThrow(/data: URL string/)
  })

  it('builds a File with the decoded name and type', async () => {
    const file = inlineToFile(`data:image/png;base64,${pngBase64}`, 'pic')
    expect(file.name).toBe('pic.png')
    expect(file.type).toBe('image/png')
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual(PNG_HEADER)
  })
  it('sniffs image magic bytes when given application/octet-stream without a filename', () => {
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const decoded = decodeInline(`data:application/octet-stream;base64,${bytesToBase64(pngHeader)}`, 'image-1')
    expect(decoded.mime).toBe('image/png')
    expect(decoded.name).toBe('image-1.png')
  })
})

describe('base64 helpers', () => {
  it('round-trips large buffers without overflowing String.fromCharCode', () => {
    const bytes = new Uint8Array(INLINE_BASE64_LIMIT + 7)
    for (let i = 0; i < bytes.length; i++) { bytes[i] = (i * 31) % 256 }
    const encoded = bytesToBase64(bytes)
    expect(encoded).toBe(Buffer.from(bytes).toString('base64'))
    expect(base64ToBytes(encoded)).toEqual(bytes)
  })
})

describe('encodeInline', () => {
  it('returns a data: URL up to the 256 KB limit', () => {
    const bytes = new Uint8Array(INLINE_BASE64_LIMIT).fill(7)
    const out = encodeInline(bytes, 'image/webp')
    expect(out.blobUrl).toBeUndefined()
    expect(out.dataUrl?.startsWith('data:image/webp;base64,')).toBe(true)
    expect(base64ToBytes(out.dataUrl?.split(',')[1] ?? '')).toEqual(bytes)
  })

  it('returns a tracked blob: URL above the limit, revoked by revokeAgentBlobUrls', () => {
    const out = encodeInline(new ArrayBuffer(INLINE_BASE64_LIMIT + 1), 'image/png')
    expect(out.dataUrl).toBeUndefined()
    const url = out.blobUrl ?? ''
    expect(url.startsWith('blob:')).toBe(true)
    const blob = resolveObjectURL(url)
    expect(blob?.size).toBe(INLINE_BASE64_LIMIT + 1)
    expect(blob?.type).toBe('image/png')
    expect(revokeAgentBlobUrls()).toBe(1)
    expect(resolveObjectURL(url)).toBeUndefined()
    expect(revokeAgentBlobUrls()).toBe(0)
  })
})
