import type { FrameNumbering } from '../lib/video-frames'
import type { DecoderHardwarePreference } from './render-cursor'

const HARDWARE_DECODE_ERROR_NAMES = new Set(['EncodingError', 'OperationError'])

function isErrorLike(error: unknown): error is Error | DOMException {
  return (
    error instanceof Error ||
    (typeof DOMException !== 'undefined' && error instanceof DOMException)
  )
}

/**
 * Returns true only for WebCodecs VideoDecoder errors surfaced by mediabunny's sinks
 * (`EncodingError` or `OperationError`) that warrant switching to software decoding.
 */
export function isHardwareDecodeError(error: unknown): boolean {
  if (!isErrorLike(error)) {
    return false
  }
  return HARDWARE_DECODE_ERROR_NAMES.has(error.name)
}

/**
 * Returns true when the browser reclaimed an idle WebCodecs codec under resource pressure.
 */
export function isCodecReclaimedError(error: unknown): boolean {
  if (!isErrorLike(error)) {
    return false
  }
  return error.name === 'QuotaExceededError'
}

export interface DecodeRetryState {
  attemptAccel: DecoderHardwarePreference
  retriedSameAccel: boolean
  switchedToSoftware: boolean
}

export type DecodeRetryAction =
  | { kind: 'retry-same-accel' }
  | { kind: 'switch-software' }
  | { kind: 'rethrow' }

/**
 * Bounded retry decision for WebCodecs decode failures:
 * retries once at the same hardwareAcceleration setting for reclaimed codecs or reused-cursor
 * failures, downgrades once to software for hardware decode errors, and propagates all other errors.
 */
export function decideDecodeRetry(
  error: unknown,
  state: DecodeRetryState,
  options?: { fromReusedCursor?: boolean },
): DecodeRetryAction {
  if ((options?.fromReusedCursor || isCodecReclaimedError(error)) && !state.retriedSameAccel) {
    state.retriedSameAccel = true
    return { kind: 'retry-same-accel' }
  }
  if (
    isHardwareDecodeError(error) &&
    state.attemptAccel !== 'prefer-software' &&
    !state.switchedToSoftware
  ) {
    state.switchedToSoftware = true
    state.attemptAccel = 'prefer-software'
    return { kind: 'switch-software' }
  }
  return { kind: 'rethrow' }
}

async function closeIteratorSafely<T>(iter: AsyncIterator<T, void, unknown> | null): Promise<void> {
  if (!iter || typeof iter.return !== 'function') { return }
  try {
    await iter.return()
  } catch {
    void 0
  }
}

function handleDecodeFailure(
  error: unknown,
  retryState: DecodeRetryState,
  isCancelled: () => boolean,
  isDisposedError: ((error: unknown) => boolean) | undefined,
  onSwitchToSoftware: (() => void) | undefined,
): void {
  if (isDisposedError?.(error) || isCancelled()) {
    throw error
  }
  const action = decideDecodeRetry(error, retryState)
  if (action.kind === 'rethrow') {
    throw error
  }
  if (action.kind === 'switch-software') {
    onSwitchToSoftware?.()
  }
}

export interface ExtractedFrameStep<TFrame> {
  frame: TFrame
  index: number
  frameNumber: number
  numbering: FrameNumbering
  extractedCount: number
}

export interface ResumableExtractResult {
  extractedCount: number
  truncated: boolean
  cancelled: boolean
}

export interface ResumableTimestampExtractOptions<TFrame extends { timestamp: number }> {
  timestamps: ReadonlyArray<number>
  initialAccel: DecoderHardwarePreference
  createIterator: (
    remainingTimestamps: ReadonlyArray<number>,
    accel: DecoderHardwarePreference,
  ) => AsyncIterator<TFrame | null, void, unknown>
  onFrame: (step: ExtractedFrameStep<TFrame>) => Promise<void>
  isCancelled: () => boolean
  isDisposedError?: (error: unknown) => boolean
  onSwitchToSoftware?: () => void
  dedupeEpsilon?: number
}

/**
 * Iterates sparse timestamps (for `keyframes` and `fps` modes), preserving `nextIndex` and
 * `lastEmittedPts` across bounded decode retries without duplicating or skipping frames.
 */
export async function runResumableTimestampExtract<TFrame extends { timestamp: number }>(
  options: ResumableTimestampExtractOptions<TFrame>,
): Promise<ResumableExtractResult> {
  const {
    timestamps,
    createIterator,
    onFrame,
    isCancelled,
    isDisposedError,
    onSwitchToSoftware,
    dedupeEpsilon = 1e-5,
  } = options
  const retryState: DecodeRetryState = {
    attemptAccel: options.initialAccel,
    retriedSameAccel: false,
    switchedToSoftware: false,
  }
  let lastEmittedPts = Number.NEGATIVE_INFINITY
  let nextIndex = 0
  let extractedCount = 0
  let cancelled = false

  while (nextIndex < timestamps.length && !cancelled) {
    let iter: AsyncIterator<TFrame | null, void, unknown> | null = null
    let shouldRetry = false
    try {
      try {
        iter = createIterator(timestamps.slice(nextIndex), retryState.attemptAccel)
      } catch (error) {
        handleDecodeFailure(error, retryState, isCancelled, isDisposedError, onSwitchToSoftware)
        shouldRetry = true
      }

      while (!shouldRetry && iter) {
        let step: IteratorResult<TFrame | null, void>
        try {
          step = await iter.next()
        } catch (error) {
          handleDecodeFailure(error, retryState, isCancelled, isDisposedError, onSwitchToSoftware)
          shouldRetry = true
          break
        }
        if (step.done) {
          break
        }
        if (isCancelled()) {
          cancelled = true
          break
        }
        const wrapped = step.value
        if (!wrapped || wrapped.timestamp <= lastEmittedPts + dedupeEpsilon) {
          nextIndex += 1
          continue
        }
        const index = extractedCount
        const nextExtractedCount = index + 1
        await onFrame({
          frame: wrapped,
          index,
          frameNumber: nextExtractedCount,
          numbering: 'sample',
          extractedCount: nextExtractedCount,
        })
        if (isCancelled()) {
          cancelled = true
          break
        }
        lastEmittedPts = wrapped.timestamp
        nextIndex += 1
        extractedCount = nextExtractedCount
      }
    } finally {
      await closeIteratorSafely(iter)
    }
    if (!shouldRetry) {
      break
    }
  }

  return { extractedCount, truncated: false, cancelled }
}

export interface ResumableRangeExtractOptions<TFrame extends { timestamp: number }> {
  startTimestamp: number
  endTimestamp: number | undefined
  stride: number
  maxFrames: number
  fromClipStart: boolean
  initialAccel: DecoderHardwarePreference
  createIterator: (
    resumeStart: number,
    endTimestamp: number | undefined,
    accel: DecoderHardwarePreference,
  ) => AsyncIterator<TFrame, void, unknown>
  onFrame: (step: ExtractedFrameStep<TFrame>) => Promise<void>
  isCancelled: () => boolean
  isDisposedError?: (error: unknown) => boolean
  onSwitchToSoftware?: () => void
  dedupeEpsilon?: number
}

/**
 * Iterates sequential frames in a time range (for `all` and `every-n` modes), preserving
 * `lastEmittedPts`, `lastEmittedSeen`, stride phase, and `frameNumber` across bounded decode retries.
 */
export async function runResumableRangeExtract<TFrame extends { timestamp: number }>(
  options: ResumableRangeExtractOptions<TFrame>,
): Promise<ResumableExtractResult> {
  const {
    startTimestamp,
    endTimestamp,
    maxFrames,
    fromClipStart,
    createIterator,
    onFrame,
    isCancelled,
    isDisposedError,
    onSwitchToSoftware,
    dedupeEpsilon = 1e-6,
  } = options
  const stride = Math.max(1, Math.round(options.stride))
  const retryState: DecodeRetryState = {
    attemptAccel: options.initialAccel,
    retriedSameAccel: false,
    switchedToSoftware: false,
  }
  let lastEmittedPts = Number.NEGATIVE_INFINITY
  let lastEmittedSeen = 0
  let extractedCount = 0
  let truncated = false
  let cancelled = false

  while (!cancelled) {
    const resumeStart = Number.isFinite(lastEmittedPts) ? lastEmittedPts : startTimestamp
    let seen = lastEmittedSeen
    let skipThrough: number | null = Number.isFinite(lastEmittedPts) ? lastEmittedPts : null
    let iter: AsyncIterator<TFrame, void, unknown> | null = null
    let shouldRetry = false
    try {
      try {
        iter = createIterator(resumeStart, endTimestamp, retryState.attemptAccel)
      } catch (error) {
        handleDecodeFailure(error, retryState, isCancelled, isDisposedError, onSwitchToSoftware)
        shouldRetry = true
      }

      while (!shouldRetry && iter) {
        let step: IteratorResult<TFrame, void>
        try {
          step = await iter.next()
        } catch (error) {
          handleDecodeFailure(error, retryState, isCancelled, isDisposedError, onSwitchToSoftware)
          shouldRetry = true
          break
        }
        if (step.done) {
          break
        }
        if (isCancelled()) {
          cancelled = true
          break
        }
        const wrapped = step.value
        if (skipThrough !== null) {
          if (wrapped.timestamp <= skipThrough + dedupeEpsilon) {
            continue
          }
          skipThrough = null
        }
        const keep = seen % stride === 0
        seen += 1
        if (!keep) {
          continue
        }
        if (extractedCount >= maxFrames) {
          truncated = true
          break
        }
        const index = extractedCount
        const nextExtractedCount = index + 1
        await onFrame({
          frame: wrapped,
          index,
          frameNumber: fromClipStart ? seen : nextExtractedCount,
          numbering: fromClipStart ? 'frame' : 'sample',
          extractedCount: nextExtractedCount,
        })
        if (isCancelled()) {
          cancelled = true
          break
        }
        extractedCount = nextExtractedCount
        lastEmittedPts = wrapped.timestamp
        lastEmittedSeen = seen
      }
    } finally {
      await closeIteratorSafely(iter)
    }
    if (!shouldRetry) {
      break
    }
  }

  return { extractedCount, truncated, cancelled }
}

export interface ExportableFrameItem {
  index: number
  sourceTimestamp: number
}

export interface ResumableTimestampExportOptions<TItem extends ExportableFrameItem, TFrame> {
  items: ReadonlyArray<TItem>
  initialAccel: DecoderHardwarePreference
  createIterator: (
    remainingItems: ReadonlyArray<TItem>,
    accel: DecoderHardwarePreference,
  ) => AsyncIterator<TFrame | null, void, unknown>
  onItem: (item: TItem, frame: TFrame) => Promise<void>
  isCancelled: () => boolean
  isDisposedError?: (error: unknown) => boolean
  onSwitchToSoftware?: () => void
}

export interface ResumableExportResult {
  count: number
  cancelled: boolean
}

/**
 * Exports frames sorted by source timestamp, preserving `nextCursor` across bounded decode retries
 * without duplicating or dropping items.
 */
export async function runResumableTimestampExport<TItem extends ExportableFrameItem, TFrame>(
  options: ResumableTimestampExportOptions<TItem, TFrame>,
): Promise<ResumableExportResult> {
  const {
    createIterator,
    onItem,
    isCancelled,
    isDisposedError,
    onSwitchToSoftware,
  } = options
  const sorted = [...options.items].sort(
    (a, b) => a.sourceTimestamp - b.sourceTimestamp || a.index - b.index,
  )
  const retryState: DecodeRetryState = {
    attemptAccel: options.initialAccel,
    retriedSameAccel: false,
    switchedToSoftware: false,
  }
  let nextCursor = 0
  let count = 0
  let cancelled = false

  while (nextCursor < sorted.length && !cancelled) {
    let iter: AsyncIterator<TFrame | null, void, unknown> | null = null
    let shouldRetry = false
    try {
      try {
        iter = createIterator(sorted.slice(nextCursor), retryState.attemptAccel)
      } catch (error) {
        handleDecodeFailure(error, retryState, isCancelled, isDisposedError, onSwitchToSoftware)
        shouldRetry = true
      }

      while (!shouldRetry && iter) {
        let step: IteratorResult<TFrame | null, void>
        try {
          step = await iter.next()
        } catch (error) {
          handleDecodeFailure(error, retryState, isCancelled, isDisposedError, onSwitchToSoftware)
          shouldRetry = true
          break
        }
        if (step.done) {
          break
        }
        if (isCancelled()) {
          cancelled = true
          break
        }
        const item = sorted[nextCursor]
        const wrapped = step.value
        if (!wrapped || !item) {
          nextCursor += 1
          continue
        }
        await onItem(item, wrapped)
        if (isCancelled()) {
          cancelled = true
          break
        }
        count += 1
        nextCursor += 1
      }
    } finally {
      await closeIteratorSafely(iter)
    }
    if (!shouldRetry) {
      break
    }
  }

  return { count, cancelled }
}
