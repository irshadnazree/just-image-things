import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clampTimeRange,
  computeSampleTimestamps,
  computeThumbnailSize,
  estimateFrameCount,
  formatArchiveFilename,
  formatFrameFilename,
  isVideoFile,
} from '../video-frames'
import type { FrameNumbering } from '../video-frames'
import { encodeHtmlCanvas } from '../video-engine'
import { FrameRenderCursor, RenderCursorIdleTimer } from '../worker/render-cursor'
import type { DecoderHardwarePreference, RenderCursorSource } from '../worker/render-cursor'
import {
  decideDecodeRetry,
  isCodecReclaimedError,
  isHardwareDecodeError,
  runResumableRangeExtract,
  runResumableTimestampExport,
  runResumableTimestampExtract,
} from '../worker/video-decode'
import type { DecodeRetryState } from '../worker/video-decode'

interface FakeVideoFrame {
  id: number
  timestamp: number
}

interface RecordedRow {
  index: number
  frameNumber: number
  numbering: FrameNumbering
  timestamp: number
  id: number
}

function findIndexAtOrBefore(values: ReadonlyArray<number>, target: number): number {
  let idx = 0
  for (let i = 0; i < values.length; i++) {
    if (values[i] <= target + 1e-6) { idx = i } else { break }
  }
  return idx
}

function createFakeTimeline(timestamps: ReadonlyArray<number>) {
  const frames: Array<FakeVideoFrame> = timestamps.map((timestamp, i) => ({ id: i + 1, timestamp }))

  return {
    frames,
    rangeIterator(failOnCall?: { attempt: number; failAtYieldIndex: number; error: Error | DOMException }) {
      const accels: Array<DecoderHardwarePreference> = []
      let attempts = 0
      let closes = 0
      return {
        accels,
        closedCount: () => closes,
        create(resumeStart: number, endTs: number | undefined, accel: DecoderHardwarePreference): AsyncIterator<FakeVideoFrame, void, unknown> {
          const thisAttempt = ++attempts
          accels.push(accel)
          const slice = frames.slice(findIndexAtOrBefore(timestamps, resumeStart)).filter((f) => endTs === undefined || f.timestamp < endTs)
          let cursor = 0
          let closed = false
          return {
            async next() {
              if (closed || cursor >= slice.length) { return { value: undefined, done: true as const } }
              if (failOnCall?.attempt === thisAttempt && cursor === failOnCall.failAtYieldIndex) { throw failOnCall.error }
              return { value: slice[cursor++], done: false as const }
            },
            async return() {
              if (!closed) { closed = true; closes += 1 }
              return { value: undefined, done: true as const }
            },
          }
        },
      }
    },
    timestampIterator(
      failOnCall?: { attempt: number; failAtYieldIndex: number; error: Error | DOMException },
      nullAtIndices?: ReadonlySet<number>,
    ) {
      const accels: Array<DecoderHardwarePreference> = []
      let attempts = 0
      let globalOffset = 0
      return {
        accels,
        create(remainingTimestamps: ReadonlyArray<number>, accel: DecoderHardwarePreference): AsyncIterator<FakeVideoFrame | null, void, unknown> {
          const thisAttempt = ++attempts
          accels.push(accel)
          const startOffset = globalOffset
          let cursor = 0
          let closed = false
          return {
            async next() {
              if (closed || cursor >= remainingTimestamps.length) { return { value: undefined, done: true as const } }
              if (failOnCall?.attempt === thisAttempt && cursor === failOnCall.failAtYieldIndex) {
                globalOffset = startOffset + cursor
                throw failOnCall.error
              }
              const absoluteIdx = startOffset + cursor
              const ts = remainingTimestamps[cursor++]
              globalOffset = startOffset + cursor
              if (nullAtIndices?.has(absoluteIdx)) { return { value: null, done: false as const } }
              const idx = findIndexAtOrBefore(timestamps, ts)
              return { value: timestamps[idx] <= ts + 1e-6 ? frames[idx] : null, done: false as const }
            },
            async return() {
              closed = true
              return { value: undefined, done: true as const }
            },
          }
        },
      }
    },
  }
}

function createCursorSource(
  timestamps: ReadonlyArray<number>,
  keyframes: ReadonlyArray<number>,
  options?: { failAtPull?: number; emptyCanvases?: boolean; onPull?: (ts: number) => void },
) {
  let opens = 0
  let closes = 0
  let pulls = 0
  let fallbackCalls = 0
  let nextFrameId = 1

  const source: RenderCursorSource<FakeVideoFrame> = {
    canvases(startTimestamp) {
      opens += 1
      let closed = false
      let index = options?.emptyCanvases ? timestamps.length : findIndexAtOrBefore(timestamps, startTimestamp)
      const gen: AsyncGenerator<FakeVideoFrame, void, unknown> = {
        async next() {
          if (closed || index >= timestamps.length) { return { value: undefined, done: true } }
          pulls += 1
          if (options?.failAtPull !== undefined && pulls === options.failAtPull) {
            throw new DOMException('Decoding error.', 'EncodingError')
          }
          const ts = timestamps[index++]
          options?.onPull?.(ts)
          return { value: { id: nextFrameId++, timestamp: ts }, done: false }
        },
        async return() {
          if (!closed) { closed = true; closes += 1 }
          return { value: undefined, done: true }
        },
        async throw(error) {
          await this.return()
          throw error
        },
        [Symbol.asyncIterator]() { return this },
        async [Symbol.asyncDispose]() { await this.return() },
      }
      return gen
    },
    async getCanvas(timestamp) {
      fallbackCalls += 1
      const idx = findIndexAtOrBefore(timestamps, timestamp)
      return timestamps.length === 0 || timestamps[idx] > timestamp + 1e-6 ? null : { id: nextFrameId++, timestamp: timestamps[idx] }
    },
    async getKeyTimestamp(timestamp) {
      let result: number | null = null
      for (const k of keyframes) {
        if (k <= timestamp + 1e-6) { result = k } else { break }
      }
      return result
    },
  }

  return {
    source,
    openCount: () => opens,
    closedCount: () => closes,
    pullCount: () => pulls,
    getCanvasCount: () => fallbackCalls,
  }
}

describe('video frame sampling, sizing, and retry policy', () => {
  it('clamps ranges, computes FPS timestamps with maxFrames cap, and sizes thumbnails without upscaling', () => {
    expect(clampTimeRange(-1, 50, 12)).toEqual({ start: 0, end: 12 })
    expect(clampTimeRange(8, 3, 12)).toEqual({ start: 8, end: 8 })
    expect(computeSampleTimestamps(0, 1, 2, 100)).toEqual({ timestamps: [0, 0.5, 1], truncated: false })
    expect(computeSampleTimestamps(4.5, 4.5, 10, 100)).toEqual({ timestamps: [4.5], truncated: false })
    const capped = computeSampleTimestamps(0, 10, 30, 5)
    expect(capped.truncated).toBe(true)
    expect(capped.timestamps).toHaveLength(5)

    expect(computeThumbnailSize(1920, 1080, 360)).toEqual({ width: 360, height: 203 })
    expect(computeThumbnailSize(240, 320, 360)).toEqual({ width: 240, height: 320 })
  })

  it('validates video files, formats export filenames, and estimates frame counts across modes', () => {
    expect(isVideoFile({ name: 'clip.mp4', type: 'video/mp4' })).toBe(true)
    expect(isVideoFile({ name: 'screen.MKV', type: '' })).toBe(true)
    expect(isVideoFile({ name: 'movie.mov', type: 'application/octet-stream' })).toBe(true)
    expect(isVideoFile({ name: 'legacy.avi', type: 'video/x-msvideo' })).toBe(false)
    expect(isVideoFile({ name: 'photo.png', type: 'image/png' })).toBe(false)

    expect(formatFrameFilename('my:clip?.mp4', 7, 'png', 200)).toBe('my-clip--frame-0007.png')
    expect(formatFrameFilename('demo.webm', 42, 'webp', 12_000)).toBe('demo-frame-00042.webp')
    expect(formatFrameFilename('vfr.mp4', 3, 'png', 50, 'sample')).toBe('vfr-sample-0003.png')
    expect(formatArchiveFilename('holiday/trip.mov')).toBe('holiday-trip-frames.zip')

    const meta = { duration: 10, fps: 30, estimatedFrames: 300 }
    expect(estimateFrameCount(meta, 'all', 2, 5, 0, 10)).toBe(300)
    expect(estimateFrameCount(meta, 'every-n', 2, 5, 0, 10)).toBe(60)
    expect(estimateFrameCount(meta, 'fps', 2, 5, 0, 10)).toBe(21)
    expect(estimateFrameCount(meta, 'fps', 3, 5, 0, 1)).toBe(4)
    expect(estimateFrameCount(meta, 'keyframes', 2, 5, 0, 10)).toBeNull()
  })

  it('classifies decoder errors and bounds retries for reclaimed codecs, reused cursors, and hardware failures', () => {
    const encErr = new DOMException('Decoding error.', 'EncodingError')
    const opErr = new DOMException('HW error.', 'OperationError')
    const quotaErr = new DOMException('Codec reclaimed.', 'QuotaExceededError')

    expect(isHardwareDecodeError(encErr)).toBe(true)
    expect(isHardwareDecodeError(opErr)).toBe(true)
    expect(isHardwareDecodeError(quotaErr)).toBe(false)
    expect(isHardwareDecodeError(new DOMException('Aborted.', 'AbortError'))).toBe(false)
    expect(isHardwareDecodeError(new DOMException('Unsupported.', 'NotSupportedError'))).toBe(false)
    expect(isHardwareDecodeError(new TypeError('network'))).toBe(false)
    expect(isHardwareDecodeError({ name: 'EncodingError' })).toBe(false)
    expect(isHardwareDecodeError(null)).toBe(false)
    expect(isCodecReclaimedError(quotaErr)).toBe(true)
    expect(isCodecReclaimedError(Object.assign(new Error('Reclaimed.'), { name: 'QuotaExceededError' }))).toBe(true)
    expect(isCodecReclaimedError(encErr)).toBe(false)

    const quotaState: DecodeRetryState = { attemptAccel: 'no-preference', retriedSameAccel: false, switchedToSoftware: false }
    expect(decideDecodeRetry(quotaErr, quotaState)).toEqual({ kind: 'retry-same-accel' })
    expect(quotaState.attemptAccel).toBe('no-preference')
    expect(decideDecodeRetry(quotaErr, quotaState)).toEqual({ kind: 'rethrow' })
    expect(quotaState.attemptAccel).toBe('no-preference')

    const cursorState: DecodeRetryState = { attemptAccel: 'no-preference', retriedSameAccel: false, switchedToSoftware: false }
    expect(decideDecodeRetry(encErr, cursorState, { fromReusedCursor: true })).toEqual({ kind: 'retry-same-accel' })
    expect(cursorState.attemptAccel).toBe('no-preference')
    expect(decideDecodeRetry(encErr, cursorState, { fromReusedCursor: false })).toEqual({ kind: 'switch-software' })
    expect(cursorState.attemptAccel).toBe('prefer-software')
    expect(decideDecodeRetry(encErr, cursorState, { fromReusedCursor: false })).toEqual({ kind: 'rethrow' })

    const otherState: DecodeRetryState = { attemptAccel: 'no-preference', retriedSameAccel: false, switchedToSoftware: false }
    expect(decideDecodeRetry(new TypeError('convertToBlob failed'), otherState)).toEqual({ kind: 'rethrow' })
    expect(otherState.attemptAccel).toBe('no-preference')
  })
})

describe('video extraction and export pipeline', () => {
  const timeline = createFakeTimeline(Array.from({ length: 12 }, (_, i) => Number((i * 0.1).toFixed(2))))

  const runRange = async (opts: { stride: number; fromClipStart: boolean; startTimestamp: number; failAt?: number; error?: Error | DOMException }) => {
    const rows: Array<RecordedRow> = []
    let switches = 0
    const iter = timeline.rangeIterator(
      opts.failAt === undefined
        ? undefined
        : { attempt: 1, failAtYieldIndex: opts.failAt, error: opts.error ?? new DOMException('Decoding error.', 'EncodingError') },
    )
    const res = await runResumableRangeExtract({
      startTimestamp: opts.startTimestamp,
      endTimestamp: undefined,
      stride: opts.stride,
      maxFrames: 100,
      fromClipStart: opts.fromClipStart,
      initialAccel: 'no-preference',
      createIterator: iter.create,
      onFrame: async (step) => {
        rows.push({ index: step.index, frameNumber: step.frameNumber, numbering: step.numbering, timestamp: step.frame.timestamp, id: step.frame.id })
      },
      isCancelled: () => false,
      onSwitchToSoftware: () => { switches += 1 },
    })
    return { rows, res, switches, accels: iter.accels, closed: iter.closedCount() }
  }

  const runTimestamps = async (timestamps: Array<number>, failAt?: number, nullSlots?: ReadonlySet<number>) => {
    const rows: Array<RecordedRow> = []
    const iter = timeline.timestampIterator(
      failAt === undefined
        ? undefined
        : { attempt: 1, failAtYieldIndex: failAt, error: new DOMException('Decoding error.', 'EncodingError') },
      nullSlots,
    )
    const res = await runResumableTimestampExtract({
      timestamps,
      initialAccel: 'no-preference',
      createIterator: iter.create,
      onFrame: async (step) => {
        rows.push({ index: step.index, frameNumber: step.frameNumber, numbering: step.numbering, timestamp: step.frame.timestamp, id: step.frame.id })
      },
      isCancelled: () => false,
    })
    return { rows, res, accels: iter.accels }
  }

  it('extracts `all` frames and resumes seamlessly on software decode after hardware error', async () => {
    const baseline = await runRange({ stride: 1, fromClipStart: true, startTimestamp: 0 })
    expect(baseline.rows).toHaveLength(12)

    for (const k of [0, 5, 11]) {
      const recovered = await runRange({ stride: 1, fromClipStart: true, startTimestamp: 0, failAt: k })
      expect(recovered.rows).toEqual(baseline.rows)
      expect(recovered.res).toEqual(baseline.res)
      expect(recovered.switches).toBe(1)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
      expect(recovered.closed).toBe(2)
    }

    const trimmed = await runRange({ stride: 1, fromClipStart: false, startTimestamp: 0.3 })
    const trimmedRecovered = await runRange({ stride: 1, fromClipStart: false, startTimestamp: 0.3, failAt: 4 })
    expect(trimmedRecovered.rows).toEqual(trimmed.rows)
    expect(trimmedRecovered.rows[0]?.numbering).toBe('sample')
  })

  it('extracts `every-n` frames and preserves stride across hardware-to-software resume', async () => {
    const opErr = new DOMException('HW error.', 'OperationError')
    const baseline = await runRange({ stride: 3, fromClipStart: true, startTimestamp: 0 })
    expect(baseline.rows.map((r) => r.frameNumber)).toEqual([1, 4, 7, 10])

    for (const k of [0, 2, 5, 11]) {
      const recovered = await runRange({ stride: 3, fromClipStart: true, startTimestamp: 0, failAt: k, error: opErr })
      expect(recovered.rows).toEqual(baseline.rows)
      expect(recovered.res).toEqual(baseline.res)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
    }

    const trimmed = await runRange({ stride: 3, fromClipStart: false, startTimestamp: 0.2 })
    const trimmedRecovered = await runRange({ stride: 3, fromClipStart: false, startTimestamp: 0.2, failAt: 4, error: opErr })
    expect(trimmedRecovered.rows).toEqual(trimmed.rows)
    expect(trimmedRecovered.rows.map((r) => r.frameNumber)).toEqual([1, 2, 3, 4])
  })

  it('extracts `fps` and `keyframes` timestamps with deduplication, null slots, and resume', async () => {
    const fpsTargets = [0.0, 0.04, 0.15, 0.18, 0.35, 0.62, 0.95, 1.1]
    const fpsBase = await runTimestamps(fpsTargets)
    expect(fpsBase.rows.map((r) => r.timestamp)).toEqual([0, 0.1, 0.3, 0.6, 0.9, 1.1])
    const fpsRecovered = await runTimestamps(fpsTargets, 3)
    expect(fpsRecovered.rows).toEqual(fpsBase.rows)
    expect(fpsRecovered.res).toEqual(fpsBase.res)
    expect(fpsRecovered.accels).toEqual(['no-preference', 'prefer-software'])

    const keyTargets = [0.0, 0.3, 0.6, 0.9, 1.1]
    const nullSlots = new Set([2])
    const keyBase = await runTimestamps(keyTargets, undefined, nullSlots)
    expect(keyBase.rows.map((r) => r.timestamp)).toEqual([0, 0.3, 0.9, 1.1])
    const keyRecovered = await runTimestamps(keyTargets, 2, nullSlots)
    expect(keyRecovered.rows).toEqual(keyBase.rows)
    expect(keyRecovered.res).toEqual(keyBase.res)
    expect(keyRecovered.accels).toEqual(['no-preference', 'prefer-software'])
  })

  it('exports unsorted frames in timestamp order, skips null slots, and resumes on decode error', async () => {
    const items = [
      { index: 4, frameNumber: 5, numbering: 'frame' as const, sourceTimestamp: 0.9 },
      { index: 1, frameNumber: 2, numbering: 'frame' as const, sourceTimestamp: 0.1 },
      { index: 3, frameNumber: 4, numbering: 'frame' as const, sourceTimestamp: 0.6 },
      { index: 0, frameNumber: 1, numbering: 'frame' as const, sourceTimestamp: 0.0 },
      { index: 2, frameNumber: 3, numbering: 'frame' as const, sourceTimestamp: 0.3 },
    ]
    const nullSlots = new Set([2])

    const runExport = async (failAt?: number) => {
      const exported: Array<{ index: number; timestamp: number }> = []
      const iter = timeline.timestampIterator(
        failAt === undefined
          ? undefined
          : { attempt: 1, failAtYieldIndex: failAt, error: new DOMException('Decoding error.', 'EncodingError') },
        nullSlots,
      )
      const res = await runResumableTimestampExport({
        items,
        initialAccel: 'no-preference',
        createIterator: (remaining, accel) => iter.create(remaining.map((item) => item.sourceTimestamp), accel),
        onItem: async (item, frame) => { exported.push({ index: item.index, timestamp: frame.timestamp }) },
        isCancelled: () => false,
      })
      return { exported, res, accels: iter.accels }
    }

    const base = await runExport()
    expect(base.exported.map((e) => e.index)).toEqual([0, 1, 3, 4])
    const recovered = await runExport(2)
    expect(recovered.exported).toEqual(base.exported)
    expect(recovered.res).toEqual(base.res)
    expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
  })

  it('retries QuotaExceededError once at the same accel and never downgrades on encode failures', async () => {
    const rows: Array<number> = []
    let switches = 0
    const quotaIter = timeline.rangeIterator({ attempt: 1, failAtYieldIndex: 3, error: new DOMException('Codec reclaimed.', 'QuotaExceededError') })
    await runResumableRangeExtract({
      startTimestamp: 0,
      endTimestamp: undefined,
      stride: 1,
      maxFrames: 100,
      fromClipStart: true,
      initialAccel: 'no-preference',
      createIterator: quotaIter.create,
      onFrame: async (step) => { rows.push(step.frame.id) },
      isCancelled: () => false,
      onSwitchToSoftware: () => { switches += 1 },
    })
    expect(rows).toEqual(timeline.frames.map((f) => f.id))
    expect(switches).toBe(0)
    expect(quotaIter.accels).toEqual(['no-preference', 'no-preference'])

    const encodeIter = timeline.rangeIterator()
    await expect(
      runResumableRangeExtract({
        startTimestamp: 0,
        endTimestamp: undefined,
        stride: 1,
        maxFrames: 100,
        fromClipStart: true,
        initialAccel: 'no-preference',
        createIterator: encodeIter.create,
        onFrame: async (step) => {
          if (step.index === 2) { throw new DOMException('convertToBlob failed', 'EncodingError') }
        },
        isCancelled: () => false,
      }),
    ).rejects.toThrow('convertToBlob failed')
    expect(encodeIter.accels).toEqual(['no-preference'])
    expect(encodeIter.closedCount()).toBe(1)
  })

  it('preserves repeated timestamps on uninterrupted passes and avoids duplicates after resume', async () => {
    const frames: ReadonlyArray<FakeVideoFrame> = [
      { id: 0, timestamp: 0 },
      { id: 1, timestamp: 0.1 },
      { id: 2, timestamp: 0.1 },
      { id: 3, timestamp: 0.2 },
      { id: 4, timestamp: 0.3 },
    ]
    const run = async (failAtCall: number | null) => {
      let calls = 0
      const ids: Array<number> = []
      const frameNumbers: Array<number> = []
      await runResumableRangeExtract({
        startTimestamp: 0,
        endTimestamp: undefined,
        stride: 1,
        maxFrames: 100,
        fromClipStart: true,
        initialAccel: 'no-preference',
        createIterator: (resumeStart) => {
          const attempt = calls++
          const list = frames.filter((f) => f.timestamp >= resumeStart - 1e-9)
          let i = 0
          return {
            next: async () => {
              if (attempt === 0 && failAtCall !== null && i === failAtCall) { throw new DOMException('Decoding error.', 'EncodingError') }
              const value = list[i++]
              return value ? { done: false, value } : { done: true, value: undefined }
            },
            return: async () => ({ done: true, value: undefined }),
          }
        },
        onFrame: async (step) => {
          ids.push((step.frame as FakeVideoFrame).id)
          frameNumbers.push(step.frameNumber)
        },
        isCancelled: () => false,
      })
      return { ids, frameNumbers }
    }

    expect(await run(null)).toEqual({ ids: [0, 1, 2, 3, 4], frameNumbers: [1, 2, 3, 4, 5] })
    expect((await run(4)).ids).toEqual([0, 1, 2, 3, 4])
  })
})

describe('single-frame render cursor, idle timer, and fallback encoding', () => {
  afterEach(() => vi.useRealTimers())

  it('reuses forward, across small/same-GOP gaps, preserves peek frames, and reopens backward or across distant keyframes', async () => {
    const cursor = new FrameRenderCursor<string, FakeVideoFrame>()
    const gop = createCursorSource(Array.from({ length: 60 }, (_, i) => Number((i * 0.1).toFixed(2))), [0, 0.5, 4.0])

    await cursor.seek('track', 'no-preference', gop.source, 0.4, () => false, () => true)
    expect(gop.pullCount()).toBe(1)
    expect(await cursor.seek('track', 'no-preference', gop.source, 0.4, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.4 } })
    expect(gop.pullCount()).toBe(1)
    expect(await cursor.seek('track', 'no-preference', gop.source, 0.6, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.6 } })
    expect(await cursor.seek('track', 'no-preference', gop.source, 2.5, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 2.5 } })
    expect(gop.openCount()).toBe(1)

    expect(await cursor.seek('track', 'no-preference', gop.source, 4.2, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 4.2 } })
    expect(await cursor.seek('track', 'no-preference', gop.source, 0.1, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.1 } })
    expect(gop.openCount()).toBe(3)
    expect(gop.closedCount()).toBe(2)

    await cursor.seek('track-other', 'no-preference', gop.source, 0.1, () => false, () => true)
    expect(gop.openCount()).toBe(4)
    expect(gop.closedCount()).toBe(3)

    const peek = createCursorSource([0.0, 0.2, 0.4], [0.0])
    await cursor.seek('peek', 'no-preference', peek.source, 0.0, () => false, () => true)
    expect(await cursor.seek('peek', 'no-preference', peek.source, 0.1, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.0 } })
    expect(peek.pullCount()).toBe(2)
    expect(await cursor.seek('peek', 'no-preference', peek.source, 0.2, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.2 } })
    expect(peek.pullCount()).toBe(2)

    await cursor.close()
  })

  it('handles stale cancellation, getCanvas fallback, and tracks isOpen and lastSeekReused on failure', async () => {
    const cursor = new FrameRenderCursor<string, FakeVideoFrame>()
    let stale = false
    const cancelSource = createCursorSource([0.0, 0.1, 0.2, 0.3, 0.4, 0.5], [0.0], {
      onPull: (ts) => { if (ts >= 0.2) { stale = true } },
    })
    await cursor.seek('track', 'no-preference', cancelSource.source, 0.0, () => false, () => true)
    expect(await cursor.seek('track', 'no-preference', cancelSource.source, 0.5, () => stale, () => true)).toEqual({ kind: 'cancelled' })
    expect(cancelSource.pullCount()).toBe(3)
    expect(await cursor.seek('track', 'no-preference', cancelSource.source, 0.4, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.4 } })
    expect(cancelSource.openCount()).toBe(1)
    expect(cancelSource.pullCount()).toBe(5)

    const empty = createCursorSource([0.0, 0.1], [0.0], { emptyCanvases: true })
    expect(await cursor.seek('empty', 'no-preference', empty.source, 0.1, () => false, () => true)).toMatchObject({ kind: 'frame', frame: { timestamp: 0.1 } })
    expect(empty.getCanvasCount()).toBe(1)

    const failReused = createCursorSource([0.0, 0.1], [0.0], { failAtPull: 2 })
    await cursor.seek('fail', 'no-preference', failReused.source, 0.0, () => false, () => true)
    expect(cursor.isOpen).toBe(true)
    expect(cursor.lastSeekReused).toBe(false)
    await expect(cursor.seek('fail', 'no-preference', failReused.source, 0.1, () => false, () => true)).rejects.toThrow('Decoding error.')
    expect(cursor.isOpen).toBe(false)
    expect(cursor.lastSeekReused).toBe(true)
    expect(failReused.closedCount()).toBe(1)

    const failFresh = createCursorSource([0.0, 0.1], [0.0], { failAtPull: 1 })
    await expect(cursor.seek('fail', 'no-preference', failFresh.source, 0.1, () => false, () => true)).rejects.toThrow('Decoding error.')
    expect(cursor.isOpen).toBe(false)
    expect(cursor.lastSeekReused).toBe(false)
  })

  it('closes an idle render cursor after delay and cancels close on activity, queued race, or reset', async () => {
    vi.useFakeTimers()
    const fake = createCursorSource([0.0, 0.1], [0.0])
    const cursor = new FrameRenderCursor<string, FakeVideoFrame>()
    const queued: Array<() => Promise<void>> = []

    const idleTimer = new RenderCursorIdleTimer(10_000, (isStillIdle) => {
      queued.push(async () => {
        if (isStillIdle()) { await cursor.close() }
      })
    })

    const g1 = idleTimer.markActive()
    await cursor.seek('track', 'no-preference', fake.source, 0.0, () => false, () => true)
    idleTimer.armIfIdle(g1, cursor.isOpen)

    await vi.advanceTimersByTimeAsync(9999)
    expect(queued).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(queued).toHaveLength(1)
    const g2 = idleTimer.markActive()
    await queued.shift()?.()
    expect(cursor.isOpen).toBe(true)

    idleTimer.armIfIdle(g2, cursor.isOpen)
    await vi.advanceTimersByTimeAsync(10_000)
    await queued.shift()?.()
    expect(cursor.isOpen).toBe(false)
    expect(fake.closedCount()).toBe(1)

    const g3 = idleTimer.markActive()
    await cursor.seek('track', 'no-preference', fake.source, 0.0, () => false, () => true)
    idleTimer.armIfIdle(g3, cursor.isOpen)
    idleTimer.reset()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(queued).toHaveLength(0)
    await cursor.close()
  })

  it('falls back to WASM WebP encoder when HTML canvas toBlob returns PNG', async () => {
    let encodedQuality = 0
    const fakeCanvas = {
      width: 2,
      height: 2,
      toBlob: (cb: BlobCallback) => {
        cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
      },
      getContext: () => ({
        getImageData: () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 }) as ImageData,
      }),
    } as unknown as HTMLCanvasElement

    const blob = await encodeHtmlCanvas(fakeCanvas, 'webp', 84, {
      encodeWebp: async (_imageData, quality) => {
        encodedQuality = quality
        return new Uint8Array([82, 73, 70, 70]).buffer
      },
    })

    expect(encodedQuality).toBe(84)
    expect(blob.type).toBe('image/webp')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([82, 73, 70, 70]))
  })
})
