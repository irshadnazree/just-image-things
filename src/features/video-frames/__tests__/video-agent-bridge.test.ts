import { describe, expect, it } from 'vitest'
import type { VideoMetadata } from '../video-frames'
import { INLINE_BASE64_LIMIT, revokeAgentBlobUrls } from '../../../shared/lib/agent-io'
import { extractVideoFrames, registerVideoAgentHost } from '../video-agent-bridge'
import type { AgentExtractOutcome, VideoAgentHost } from '../video-agent-bridge'

const SAMPLE_META: VideoMetadata = {
  fileName: 'clip.mp4',
  fileSize: 4096,
  width: 640,
  height: 360,
  duration: 2,
  firstTimestamp: 0,
  fps: 30,
  estimatedFrames: 60,
  codec: 'AVC',
  formatName: 'MP4',
  hasAlpha: false,
  engine: 'webcodecs',
}

function fakeHost(overrides: Partial<VideoAgentHost> = {}): VideoAgentHost {
  return {
    open: async () => SAMPLE_META,
    current: async () => SAMPLE_META,
    exportDefaults: () => ({ format: 'png', quality: 92 }),
    extract: async (meta): Promise<AgentExtractOutcome> => ({
      frames: [
        { index: 0, frameNumber: 1, timestamp: 0, sourceTimestamp: 0 },
        { index: 1, frameNumber: 2, timestamp: 0.5, sourceTimestamp: 0.5 },
      ],
      truncated: false,
      cancelled: false,
      meta,
    }),
    cancelExtraction: () => {},
    exportFrames: async (items, _format, _quality, onFrame) => {
      for (const item of items) {
        const size = item.index === 0 ? 16 : INLINE_BASE64_LIMIT + 1
        await onFrame({ ...item, bytes: new ArrayBuffer(size) })
      }
      return { count: items.length, cancelled: false, ms: 5 }
    },
    cancelExport: () => {},
    ...overrides,
  }
}

describe('extractVideoFrames with a mounted page host', () => {
  it('returns dataUrl for small frames and blobUrl for large frames with save: "none"', async () => {
    const unregister = registerVideoAgentHost(fakeHost())
    try {
      const report = await extractVideoFrames({ mode: 'fps', fps: 2, format: 'webp', quality: 80, save: 'none' })
      expect(report.ok).toBe(true)
      expect(report.cancelled).toBe(false)
      expect(report.saved).toEqual({ to: 'none' })
      expect(report.total).toBe(2)
      expect(report.frames[0].dataUrl?.startsWith('data:image/webp;base64,')).toBe(true)
      expect(report.frames[0].blobUrl).toBeUndefined()
      expect(report.frames[1].blobUrl?.startsWith('blob:')).toBe(true)
      expect(report.frames[1].dataUrl).toBeUndefined()
      expect(revokeAgentBlobUrls()).toBe(1)
    } finally {
      unregister()
    }
  })

  it('propagates errors from host.current() and host.extract()', async () => {
    const unregister = registerVideoAgentHost(
      fakeHost({
        current: async () => {
          throw new Error('Codec cannot be decoded')
        },
      }),
    )
    try {
      await expect(extractVideoFrames({ save: 'none' })).rejects.toThrow('Codec cannot be decoded')
    } finally {
      unregister()
    }
  })

  it('cancels export when AbortSignal fires mid-export', async () => {
    const controller = new AbortController()
    let cancelCalled = false
    const unregister = registerVideoAgentHost(
      fakeHost({
        cancelExport: () => {
          cancelCalled = true
        },
        exportFrames: async (items, _format, _quality, onFrame) => {
          await onFrame({ ...items[0], bytes: new ArrayBuffer(8) })
          controller.abort()
          return { count: 1, cancelled: true, ms: 3 }
        },
      }),
    )
    try {
      const report = await extractVideoFrames({ save: 'none', signal: controller.signal })
      expect(cancelCalled).toBe(true)
      expect(report.cancelled).toBe(true)
      expect(report.ok).toBe(false)
      expect(report.frames).toHaveLength(1)
    } finally {
      unregister()
    }
  })
})
