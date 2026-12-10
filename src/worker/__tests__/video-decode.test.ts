import { describe, expect, it } from 'vitest'
import type { FrameNumbering } from '../../lib/video-frames'
import type { DecoderHardwarePreference } from '../render-cursor'
import {
  decideDecodeRetry,
  isCodecReclaimedError,
  isHardwareDecodeError,
  runResumableRangeExtract,
  runResumableTimestampExport,
  runResumableTimestampExtract,
} from '../video-decode'
import type { DecodeRetryState } from '../video-decode'

interface FakeVideoFrame {
  id: number
  timestamp: number
}

interface RecordedExtractRow {
  index: number
  frameNumber: number
  numbering: FrameNumbering
  timestamp: number
  id: number
}

interface FakeTimeline {
  frames: ReadonlyArray<FakeVideoFrame>
  rangeIterator: (
    startTimestamp: number,
    endTimestamp: number | undefined,
    failOnCall?: { attempt: number; failAtYieldIndex: number; error: Error | DOMException },
  ) => {
    create: (
      resumeStart: number,
      endTs: number | undefined,
      accel: DecoderHardwarePreference,
    ) => AsyncIterator<FakeVideoFrame, void, unknown>
    accels: Array<DecoderHardwarePreference>
    closedCount: () => number
  }
  timestampIterator: (
    failOnCall?: { attempt: number; failAtYieldIndex: number; error: Error | DOMException },
    nullAtIndices?: ReadonlySet<number>,
  ) => {
    create: (
      remainingTimestamps: ReadonlyArray<number>,
      accel: DecoderHardwarePreference,
    ) => AsyncIterator<FakeVideoFrame | null, void, unknown>
    accels: Array<DecoderHardwarePreference>
    closedCount: () => number
  }
}

function createFakeTimeline(timestamps: ReadonlyArray<number>): FakeTimeline {
  const frames: Array<FakeVideoFrame> = timestamps.map((timestamp, i) => ({
    id: i + 1,
    timestamp,
  }))

  const findFrameAtOrBefore = (ts: number): FakeVideoFrame | null => {
    let match: FakeVideoFrame | null = null
    for (const frame of frames) {
      if (frame.timestamp <= ts + 1e-6) {
        match = frame
      } else {
        break
      }
    }
    return match
  }

  return {
    frames,
    rangeIterator(_startTimestamp, _endTimestamp, failOnCall) {
      const accels: Array<DecoderHardwarePreference> = []
      let attempts = 0
      let closes = 0
      return {
        accels,
        closedCount: () => closes,
        create(resumeStart, endTs, accel) {
          attempts += 1
          const thisAttempt = attempts
          accels.push(accel)
          let startIdx = 0
          for (let i = 0; i < frames.length; i++) {
            if (frames[i].timestamp <= resumeStart + 1e-6) {
              startIdx = i
            } else {
              break
            }
          }
          const slice = frames.slice(startIdx).filter((f) => endTs === undefined || f.timestamp < endTs)
          let cursor = 0
          let closed = false
          return {
            async next() {
              if (closed || cursor >= slice.length) {
                return { value: undefined, done: true }
              }
              if (
                failOnCall &&
                failOnCall.attempt === thisAttempt &&
                cursor === failOnCall.failAtYieldIndex
              ) {
                throw failOnCall.error
              }
              const value = slice[cursor]
              cursor += 1
              return { value, done: false }
            },
            async return() {
              if (!closed) {
                closed = true
                closes += 1
              }
              return { value: undefined, done: true }
            },
          }
        },
      }
    },
    timestampIterator(failOnCall, nullAtIndices) {
      const accels: Array<DecoderHardwarePreference> = []
      let attempts = 0
      let closes = 0
      let globalOffset = 0
      return {
        accels,
        closedCount: () => closes,
        create(remainingTimestamps, accel) {
          attempts += 1
          const thisAttempt = attempts
          accels.push(accel)
          const startGlobalOffset = globalOffset
          let cursor = 0
          let closed = false
          return {
            async next() {
              if (closed || cursor >= remainingTimestamps.length) {
                return { value: undefined, done: true }
              }
              if (
                failOnCall &&
                failOnCall.attempt === thisAttempt &&
                cursor === failOnCall.failAtYieldIndex
              ) {
                globalOffset = startGlobalOffset + cursor
                throw failOnCall.error
              }
              const absoluteIdx = startGlobalOffset + cursor
              const ts = remainingTimestamps[cursor]
              cursor += 1
              globalOffset = startGlobalOffset + cursor
              if (nullAtIndices?.has(absoluteIdx)) {
                return { value: null, done: false }
              }
              return { value: findFrameAtOrBefore(ts), done: false }
            },
            async return() {
              if (!closed) {
                closed = true
                closes += 1
              }
              return { value: undefined, done: true }
            },
          }
        },
      }
    },
  }
}

describe('decoder error predicates and retry policy', () => {
  it('matches only EncodingError and OperationError in isHardwareDecodeError', () => {
    expect(isHardwareDecodeError(new DOMException('Decoding error.', 'EncodingError'))).toBe(true)
    expect(isHardwareDecodeError(new DOMException('Hardware decoder failed.', 'OperationError'))).toBe(true)
    expect(isHardwareDecodeError(Object.assign(new Error('Decoding error.'), { name: 'EncodingError' }))).toBe(true)
    expect(isHardwareDecodeError(Object.assign(new Error('Decoder error.'), { name: 'OperationError' }))).toBe(true)

    expect(isHardwareDecodeError(new DOMException('Codec reclaimed.', 'QuotaExceededError'))).toBe(false)
    expect(isHardwareDecodeError(new DOMException('Aborted.', 'AbortError'))).toBe(false)
    expect(isHardwareDecodeError(new DOMException('Unsupported.', 'NotSupportedError'))).toBe(false)
    expect(isHardwareDecodeError(new TypeError('Failed to fetch @jsquash/webp'))).toBe(false)
    expect(isHardwareDecodeError(new Error('Canvas encoding failed'))).toBe(false)
    expect(isHardwareDecodeError({ name: 'EncodingError' })).toBe(false)
    expect(isHardwareDecodeError('EncodingError')).toBe(false)
    expect(isHardwareDecodeError(null)).toBe(false)
    expect(isHardwareDecodeError(undefined)).toBe(false)
  })

  it('matches QuotaExceededError in isCodecReclaimedError', () => {
    expect(isCodecReclaimedError(new DOMException('Codec reclaimed.', 'QuotaExceededError'))).toBe(true)
    expect(isCodecReclaimedError(Object.assign(new Error('Reclaimed.'), { name: 'QuotaExceededError' }))).toBe(true)
    expect(isCodecReclaimedError(new DOMException('Decoding error.', 'EncodingError'))).toBe(false)
    expect(isCodecReclaimedError({ name: 'QuotaExceededError' })).toBe(false)
  })

  it('retries QuotaExceededError once at the same accel without downgrading', () => {
    const state: DecodeRetryState = {
      attemptAccel: 'no-preference',
      retriedSameAccel: false,
      switchedToSoftware: false,
    }
    const quotaErr = new DOMException('Codec reclaimed.', 'QuotaExceededError')

    expect(decideDecodeRetry(quotaErr, state)).toEqual({ kind: 'retry-same-accel' })
    expect(state.attemptAccel).toBe('no-preference')

    expect(decideDecodeRetry(quotaErr, state)).toEqual({ kind: 'rethrow' })
    expect(state.attemptAccel).toBe('no-preference')
  })

  it('retries a reused-cursor failure once at the same accel before allowing software downgrade', () => {
    const state: DecodeRetryState = {
      attemptAccel: 'no-preference',
      retriedSameAccel: false,
      switchedToSoftware: false,
    }
    const decodeErr = new DOMException('Decoding error.', 'EncodingError')

    expect(decideDecodeRetry(decodeErr, state, { fromReusedCursor: true })).toEqual({
      kind: 'retry-same-accel',
    })
    expect(state.attemptAccel).toBe('no-preference')

    expect(decideDecodeRetry(decodeErr, state, { fromReusedCursor: false })).toEqual({
      kind: 'switch-software',
    })
    expect(state.attemptAccel).toBe('prefer-software')

    expect(decideDecodeRetry(decodeErr, state, { fromReusedCursor: false })).toEqual({
      kind: 'rethrow',
    })
  })

  it('never downgrades for non-decoder errors', () => {
    const state: DecodeRetryState = {
      attemptAccel: 'no-preference',
      retriedSameAccel: false,
      switchedToSoftware: false,
    }
    expect(decideDecodeRetry(new TypeError('convertToBlob failed'), state)).toEqual({ kind: 'rethrow' })
    expect(state.attemptAccel).toBe('no-preference')
  })
})

describe('resumable extract and export bookkeeping', () => {
  const timeline = createFakeTimeline(
    Array.from({ length: 12 }, (_, i) => Number((i * 0.1).toFixed(2))),
  )

  const runRangeCase = async (options: {
    stride: number
    fromClipStart: boolean
    startTimestamp: number
    failAt?: number
    error?: Error | DOMException
  }) => {
    const rows: Array<RecordedExtractRow> = []
    let switches = 0
    const iterCtrl = timeline.rangeIterator(
      options.startTimestamp,
      undefined,
      options.failAt === undefined
        ? undefined
        : {
            attempt: 1,
            failAtYieldIndex: options.failAt,
            error: options.error ?? new DOMException('Decoding error.', 'EncodingError'),
          },
    )
    const res = await runResumableRangeExtract({
      startTimestamp: options.startTimestamp,
      endTimestamp: undefined,
      stride: options.stride,
      maxFrames: 100,
      fromClipStart: options.fromClipStart,
      initialAccel: 'no-preference',
      createIterator: iterCtrl.create,
      onFrame: async (step) => {
        rows.push({
          index: step.index,
          frameNumber: step.frameNumber,
          numbering: step.numbering,
          timestamp: step.frame.timestamp,
          id: step.frame.id,
        })
      },
      isCancelled: () => false,
      onSwitchToSoftware: () => {
        switches += 1
      },
    })
    return { rows, res, switches, accels: iterCtrl.accels, closed: iterCtrl.closedCount() }
  }

  it('matches uninterrupted output in `all` mode when a decode error hits at frame k', async () => {
    const baselineFull = await runRangeCase({ stride: 1, fromClipStart: true, startTimestamp: 0 })
    expect(baselineFull.rows).toHaveLength(12)

    for (const k of [0, 1, 5, 11]) {
      const recovered = await runRangeCase({ stride: 1, fromClipStart: true, startTimestamp: 0, failAt: k })
      expect(recovered.rows).toEqual(baselineFull.rows)
      expect(recovered.res).toEqual(baselineFull.res)
      expect(recovered.switches).toBe(1)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
      expect(recovered.closed).toBe(2)
    }

    const baselineTrimmed = await runRangeCase({ stride: 1, fromClipStart: false, startTimestamp: 0.3 })
    const recoveredTrimmed = await runRangeCase({ stride: 1, fromClipStart: false, startTimestamp: 0.3, failAt: 4 })
    expect(recoveredTrimmed.rows).toEqual(baselineTrimmed.rows)
    expect(recoveredTrimmed.rows[0]?.numbering).toBe('sample')
    expect(recoveredTrimmed.rows[0]?.frameNumber).toBe(1)
  })

  it('matches uninterrupted output in `every-n` mode on kept and skipped frame failures', async () => {
    const opErr = new DOMException('HW error.', 'OperationError')
    const baseline = await runRangeCase({ stride: 3, fromClipStart: true, startTimestamp: 0 })
    expect(baseline.rows.map((r) => r.frameNumber)).toEqual([1, 4, 7, 10])
    expect(baseline.rows.map((r) => r.index)).toEqual([0, 1, 2, 3])

    for (const k of [0, 1, 2, 3, 5, 9, 11]) {
      const recovered = await runRangeCase({
        stride: 3,
        fromClipStart: true,
        startTimestamp: 0,
        failAt: k,
        error: opErr,
      })
      expect(recovered.rows).toEqual(baseline.rows)
      expect(recovered.res).toEqual(baseline.res)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
    }

    const baselineTrimmed = await runRangeCase({ stride: 3, fromClipStart: false, startTimestamp: 0.2 })
    const recoveredTrimmed = await runRangeCase({
      stride: 3,
      fromClipStart: false,
      startTimestamp: 0.2,
      failAt: 4,
      error: opErr,
    })
    expect(recoveredTrimmed.rows).toEqual(baselineTrimmed.rows)
    expect(recoveredTrimmed.rows.map((r) => r.frameNumber)).toEqual([1, 2, 3, 4])
  })

  it('matches uninterrupted output in `fps` mode including duplicate-PTS deduplication', async () => {
    const sampleTimestamps = [0.0, 0.04, 0.15, 0.18, 0.35, 0.62, 0.95, 1.1]
    const runFps = async (failAt?: number) => {
      const rows: Array<RecordedExtractRow> = []
      const iterCtrl = timeline.timestampIterator(
        failAt === undefined
          ? undefined
          : { attempt: 1, failAtYieldIndex: failAt, error: new DOMException('Decoding error.', 'EncodingError') },
      )
      const res = await runResumableTimestampExtract({
        timestamps: sampleTimestamps,
        initialAccel: 'no-preference',
        createIterator: iterCtrl.create,
        onFrame: async (step) => {
          rows.push({
            index: step.index,
            frameNumber: step.frameNumber,
            numbering: step.numbering,
            timestamp: step.frame.timestamp,
            id: step.frame.id,
          })
        },
        isCancelled: () => false,
      })
      return { rows, res, accels: iterCtrl.accels }
    }

    const baseline = await runFps()
    expect(baseline.rows.map((r) => r.timestamp)).toEqual([0, 0.1, 0.3, 0.6, 0.9, 1.1])

    for (const k of [0, 1, 3, 4, 7]) {
      const recovered = await runFps(k)
      expect(recovered.rows).toEqual(baseline.rows)
      expect(recovered.res).toEqual(baseline.res)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
    }
  })

  it('matches uninterrupted output in `keyframes` mode including null slots', async () => {
    const keyTimestamps = [0.0, 0.3, 0.6, 0.9, 1.1]
    const nullSlots = new Set([2])
    const runKeyframes = async (failAt?: number) => {
      const rows: Array<RecordedExtractRow> = []
      const iterCtrl = timeline.timestampIterator(
        failAt === undefined
          ? undefined
          : { attempt: 1, failAtYieldIndex: failAt, error: new DOMException('Decoding error.', 'EncodingError') },
        nullSlots,
      )
      const res = await runResumableTimestampExtract({
        timestamps: keyTimestamps,
        initialAccel: 'no-preference',
        createIterator: iterCtrl.create,
        onFrame: async (step) => {
          rows.push({
            index: step.index,
            frameNumber: step.frameNumber,
            numbering: step.numbering,
            timestamp: step.frame.timestamp,
            id: step.frame.id,
          })
        },
        isCancelled: () => false,
      })
      return { rows, res, accels: iterCtrl.accels }
    }

    const baseline = await runKeyframes()
    expect(baseline.rows.map((r) => r.timestamp)).toEqual([0, 0.3, 0.9, 1.1])

    for (const k of [0, 1, 2, 3, 4]) {
      const recovered = await runKeyframes(k)
      expect(recovered.rows).toEqual(baseline.rows)
      expect(recovered.res).toEqual(baseline.res)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
    }
  })

  it('matches uninterrupted output in `export` mode with unsorted items and null frames', async () => {
    const items = [
      { index: 4, frameNumber: 5, numbering: 'frame' as const, sourceTimestamp: 0.9 },
      { index: 1, frameNumber: 2, numbering: 'frame' as const, sourceTimestamp: 0.1 },
      { index: 3, frameNumber: 4, numbering: 'frame' as const, sourceTimestamp: 0.6 },
      { index: 0, frameNumber: 1, numbering: 'frame' as const, sourceTimestamp: 0.0 },
      { index: 2, frameNumber: 3, numbering: 'frame' as const, sourceTimestamp: 0.3 },
    ]
    const nullSlots = new Set([2])

    const runExport = async (failAt?: number) => {
      const exported: Array<{ index: number; frameNumber: number; timestamp: number; id: number }> = []
      const iterCtrl = timeline.timestampIterator(
        failAt === undefined
          ? undefined
          : { attempt: 1, failAtYieldIndex: failAt, error: new DOMException('Decoding error.', 'EncodingError') },
        nullSlots,
      )
      const res = await runResumableTimestampExport({
        items,
        initialAccel: 'no-preference',
        createIterator: (remaining, accel) =>
          iterCtrl.create(
            remaining.map((item) => item.sourceTimestamp),
            accel,
          ),
        onItem: async (item, frame) => {
          exported.push({
            index: item.index,
            frameNumber: item.frameNumber,
            timestamp: frame.timestamp,
            id: frame.id,
          })
        },
        isCancelled: () => false,
      })
      return { exported, res, accels: iterCtrl.accels }
    }

    const baseline = await runExport()
    expect(baseline.exported.map((e) => e.index)).toEqual([0, 1, 3, 4])

    for (const k of [0, 1, 2, 3, 4]) {
      const recovered = await runExport(k)
      expect(recovered.exported).toEqual(baseline.exported)
      expect(recovered.res).toEqual(baseline.res)
      expect(recovered.accels).toEqual(['no-preference', 'prefer-software'])
    }
  })

  it('retries QuotaExceededError once at the same accel and never downgrades on encode failures', async () => {
    const rows: Array<number> = []
    let switches = 0
    const quotaIter = timeline.rangeIterator(0, undefined, {
      attempt: 1,
      failAtYieldIndex: 3,
      error: new DOMException('Codec reclaimed due to inactivity.', 'QuotaExceededError'),
    })
    await runResumableRangeExtract({
      startTimestamp: 0,
      endTimestamp: undefined,
      stride: 1,
      maxFrames: 100,
      fromClipStart: true,
      initialAccel: 'no-preference',
      createIterator: quotaIter.create,
      onFrame: async (step) => {
        rows.push(step.frame.id)
      },
      isCancelled: () => false,
      onSwitchToSoftware: () => {
        switches += 1
      },
    })
    expect(rows).toEqual(timeline.frames.map((f) => f.id))
    expect(switches).toBe(0)
    expect(quotaIter.accels).toEqual(['no-preference', 'no-preference'])

    const encodeFailIter = timeline.rangeIterator(0, undefined)
    let encodeSwitches = 0
    await expect(
      runResumableRangeExtract({
        startTimestamp: 0,
        endTimestamp: undefined,
        stride: 1,
        maxFrames: 100,
        fromClipStart: true,
        initialAccel: 'no-preference',
        createIterator: encodeFailIter.create,
        onFrame: async (step) => {
          if (step.index === 2) {
            throw new DOMException('convertToBlob failed', 'EncodingError')
          }
        },
        isCancelled: () => false,
        onSwitchToSoftware: () => {
          encodeSwitches += 1
        },
      }),
    ).rejects.toThrow('convertToBlob failed')
    expect(encodeSwitches).toBe(0)
    expect(encodeFailIter.accels).toEqual(['no-preference'])
    expect(encodeFailIter.closedCount()).toBe(1)
  })
})

describe('runResumableRangeExtract repeated timestamps', () => {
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
            if (attempt === 0 && failAtCall !== null && i === failAtCall) {
              throw new DOMException('Decoding error.', 'EncodingError')
            }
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
      onSwitchToSoftware: () => {},
    })
    return { ids, frameNumbers }
  }

  it('keeps frames that share a timestamp on an uninterrupted pass', async () => {
    const res = await run(null)
    expect(res.ids).toEqual([0, 1, 2, 3, 4])
    expect(res.frameNumbers).toEqual([1, 2, 3, 4, 5])
  })

  it('only skips already-emitted frames after a resume', async () => {
    const res = await run(4)
    expect(res.ids).toEqual([0, 1, 2, 3, 4])
  })
})
