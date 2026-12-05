export type DecoderHardwarePreference = 'no-preference' | 'prefer-software'

export interface CursorFrame {
  canvas: HTMLCanvasElement | OffscreenCanvas
  timestamp: number
  duration: number
}

export interface RenderCursorSource<TFrame extends { timestamp: number } = CursorFrame> {
  canvases: (startTimestamp: number) => AsyncGenerator<TFrame, void, unknown>
  getCanvas: (timestamp: number) => Promise<TFrame | null>
  getKeyTimestamp: (timestamp: number) => Promise<number | null>
}

export type RenderCursorResult<TFrame> =
  | { kind: 'cancelled' }
  | { kind: 'frame'; frame: TFrame | null }

const TIMESTAMP_EPSILON = 1e-6
const CURSOR_SMALL_GAP_SEC = 1.0

async function closeIteratorSafely<TFrame>(iter: AsyncGenerator<TFrame, void, unknown> | null): Promise<void> {
  if (!iter) { return }
  try {
    await iter.return()
  } catch {
    void 0
  }
}

/**
 * Persistent forward-stepping frame cursor backed by an open `CanvasSink.canvases()` iterator so
 * sequential full-resolution preview steps avoid re-decoding from the previous keyframe.
 */
export class FrameRenderCursor<TToken, TFrame extends { timestamp: number } = CursorFrame> {
  private token: TToken | null = null
  private accel: DecoderHardwarePreference | null = null
  private iter: AsyncGenerator<TFrame, void, unknown> | null = null
  private cur: TFrame | null = null
  private peek: TFrame | null = null
  private exhausted = false
  private reusedLastSeek = false

  get isOpen(): boolean {
    return this.iter !== null
  }

  get lastSeekReused(): boolean {
    return this.reusedLastSeek
  }

  async close(): Promise<void> {
    const iter = this.iter
    this.token = null
    this.accel = null
    this.iter = null
    this.cur = null
    this.peek = null
    this.exhausted = false
    await closeIteratorSafely(iter)
  }

  matches(token: TToken, accel: DecoderHardwarePreference): boolean {
    return this.token === token && this.accel === accel
  }

  private async canReuse(
    token: TToken,
    accel: DecoderHardwarePreference,
    source: RenderCursorSource<TFrame>,
    ts: number,
  ): Promise<boolean> {
    if (this.token !== token || this.accel !== accel || !this.iter || !this.cur) {
      return false
    }
    const curTs = this.cur.timestamp
    if (ts < curTs - TIMESTAMP_EPSILON) {
      return false
    }
    if (this.exhausted || ts - curTs <= CURSOR_SMALL_GAP_SEC) {
      return true
    }
    const keyTs = await source.getKeyTimestamp(ts)
    return keyTs === null || keyTs <= curTs + TIMESTAMP_EPSILON
  }

  async seek(
    token: TToken,
    accel: DecoderHardwarePreference,
    source: RenderCursorSource<TFrame>,
    ts: number,
    isStale: () => boolean,
    canKeep: () => boolean,
  ): Promise<RenderCursorResult<TFrame>> {
    if (isStale()) {
      this.reusedLastSeek = false
      return { kind: 'cancelled' }
    }

    this.reusedLastSeek = false
    const reusable = await this.canReuse(token, accel, source, ts)
    if (isStale()) {
      return { kind: 'cancelled' }
    }
    this.reusedLastSeek = reusable

    if (!reusable) {
      await this.close()
      if (isStale()) {
        return { kind: 'cancelled' }
      }
      const iter = source.canvases(ts)
      let first: IteratorResult<TFrame, void>
      try {
        first = await iter.next()
      } catch (error) {
        await closeIteratorSafely(iter)
        throw error
      }
      if (first.done) {
        await closeIteratorSafely(iter)
        if (isStale()) {
          return { kind: 'cancelled' }
        }
        const fallback = await source.getCanvas(ts)
        if (isStale()) {
          return { kind: 'cancelled' }
        }
        return { kind: 'frame', frame: fallback }
      }
      if (!canKeep()) {
        await closeIteratorSafely(iter)
        if (isStale()) {
          return { kind: 'cancelled' }
        }
        return { kind: 'frame', frame: first.value }
      }
      this.token = token
      this.accel = accel
      this.iter = iter
      this.cur = first.value
      this.peek = null
      this.exhausted = false
    }

    try {
      while (this.cur && this.cur.timestamp < ts - TIMESTAMP_EPSILON) {
        if (isStale()) {
          return { kind: 'cancelled' }
        }
        if (this.peek) {
          if (this.peek.timestamp <= ts + TIMESTAMP_EPSILON) {
            this.cur = this.peek
            this.peek = null
            continue
          }
          break
        }
        const activeIter = this.iter
        if (this.exhausted || !activeIter) {
          break
        }
        const next = await activeIter.next()
        if (this.iter !== activeIter) {
          return { kind: 'cancelled' }
        }
        if (next.done) {
          this.exhausted = true
          break
        }
        if (next.value.timestamp <= ts + TIMESTAMP_EPSILON) {
          this.cur = next.value
        } else {
          this.peek = next.value
          break
        }
      }
    } catch (error) {
      await this.close()
      throw error
    }

    if (isStale()) {
      return { kind: 'cancelled' }
    }
    if (!canKeep()) {
      const frame = this.cur
      await this.close()
      return { kind: 'frame', frame }
    }
    return { kind: 'frame', frame: this.cur }
  }
}

/**
 * Tracks render activity generations and triggers a queued cursor close after an idle window
 * without racing an in-flight or newly queued seek.
 */
export class RenderCursorIdleTimer {
  private timer: ReturnType<typeof setTimeout> | null = null
  private generation = 0
  private readonly delayMs: number
  private readonly onIdle: (isStillIdle: () => boolean) => void

  constructor(delayMs: number, onIdle: (isStillIdle: () => boolean) => void) {
    this.delayMs = delayMs
    this.onIdle = onIdle
  }

  markActive(): number {
    this.generation += 1
    this.cancel()
    return this.generation
  }

  armIfIdle(expectedGen: number, shouldClose: boolean): void {
    this.cancel()
    if (!shouldClose || expectedGen !== this.generation) { return }
    this.timer = setTimeout(() => {
      this.timer = null
      if (expectedGen !== this.generation) { return }
      this.onIdle(() => expectedGen === this.generation)
    }, this.delayMs)
  }

  reset(): void {
    this.generation += 1
    this.cancel()
  }

  private cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
