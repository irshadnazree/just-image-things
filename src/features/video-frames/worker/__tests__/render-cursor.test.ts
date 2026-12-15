import { afterEach, describe, expect, it, vi } from 'vitest'
import { FrameRenderCursor, RenderCursorIdleTimer } from '../render-cursor'
import type { RenderCursorSource } from '../render-cursor'

interface FakeFrame {
  id: number
  timestamp: number
}

interface FakeSourceController {
  source: RenderCursorSource<FakeFrame>
  openCount: () => number
  closedCount: () => number
  pullCount: () => number
  getCanvasCount: () => number
}

function createFakeSource(
  timestamps: ReadonlyArray<number>,
  keyframes: ReadonlyArray<number>,
  options?: {
    failAtPull?: number
    emptyCanvases?: boolean
    onPull?: (ts: number) => void
  },
): FakeSourceController {
  let opens = 0
  let closes = 0
  let pulls = 0
  let fallbackCalls = 0
  let nextFrameId = 1

  const findStartIndex = (startTs: number): number => {
    let idx = 0
    for (let i = 0; i < timestamps.length; i++) {
      if (timestamps[i] <= startTs + 1e-6) {
        idx = i
      } else {
        break
      }
    }
    return idx
  }

  const source: RenderCursorSource<FakeFrame> = {
    canvases(startTimestamp) {
      opens += 1
      let closed = false
      let index = options?.emptyCanvases ? timestamps.length : findStartIndex(startTimestamp)
      const gen: AsyncGenerator<FakeFrame, void, unknown> = {
        async next() {
          if (closed || index >= timestamps.length) {
            return { value: undefined, done: true }
          }
          pulls += 1
          if (options?.failAtPull !== undefined && pulls === options.failAtPull) {
            throw new DOMException('Decoding error.', 'EncodingError')
          }
          const ts = timestamps[index]
          index += 1
          options?.onPull?.(ts)
          return { value: { id: nextFrameId++, timestamp: ts }, done: false }
        },
        async return() {
          if (!closed) {
            closed = true
            closes += 1
          }
          return { value: undefined, done: true }
        },
        async throw(error) {
          await this.return()
          throw error
        },
        [Symbol.asyncIterator]() {
          return this
        },
        async [Symbol.asyncDispose]() {
          await this.return()
        },
      }
      return gen
    },
    async getCanvas(timestamp) {
      fallbackCalls += 1
      const idx = findStartIndex(timestamp)
      if (timestamps.length === 0 || timestamps[idx] > timestamp + 1e-6) {
        return null
      }
      return { id: nextFrameId++, timestamp: timestamps[idx] }
    },
    async getKeyTimestamp(timestamp) {
      let result: number | null = null
      for (const k of keyframes) {
        if (k <= timestamp + 1e-6) {
          result = k
        } else {
          break
        }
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

describe('FrameRenderCursor', () => {
  it('reuses one open iterator for forward sequential stepping and reopens when stepping backwards', async () => {
    const timestamps = Array.from({ length: 30 }, (_, i) => Number((i * 0.1).toFixed(2)))
    const fake = createFakeSource(timestamps, [0, 1.0, 2.0])
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const token = 'track-1'

    const r1 = await cursor.seek(token, 'no-preference', fake.source, 0.2, () => false, () => true)
    expect(r1).toEqual({ kind: 'frame', frame: { id: 1, timestamp: 0.2 } })
    expect(fake.openCount()).toBe(1)
    expect(fake.pullCount()).toBe(1)

    const r2 = await cursor.seek(token, 'no-preference', fake.source, 0.3, () => false, () => true)
    expect(r2).toEqual({ kind: 'frame', frame: { id: 2, timestamp: 0.3 } })
    expect(fake.openCount()).toBe(1)
    expect(fake.pullCount()).toBe(2)

    const rSame = await cursor.seek(token, 'no-preference', fake.source, 0.3, () => false, () => true)
    expect(rSame).toEqual({ kind: 'frame', frame: { id: 2, timestamp: 0.3 } })
    expect(fake.openCount()).toBe(1)
    expect(fake.pullCount()).toBe(2)

    const rBack = await cursor.seek(token, 'no-preference', fake.source, 0.1, () => false, () => true)
    expect(rBack).toEqual({ kind: 'frame', frame: { id: 3, timestamp: 0.1 } })
    expect(fake.openCount()).toBe(2)
    expect(fake.closedCount()).toBe(1)

    await cursor.close()
    expect(fake.closedCount()).toBe(2)
  })

  it('reuses cursor across keyframes for small gaps (<=1s) and within same GOP for large gaps, but reopens across distant keyframes', async () => {
    const timestamps = Array.from({ length: 60 }, (_, i) => Number((i * 0.1).toFixed(2)))
    const fake = createFakeSource(timestamps, [0, 0.5, 4.0])
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const token = 'track-1'

    await cursor.seek(token, 'no-preference', fake.source, 0.4, () => false, () => true)
    expect(fake.openCount()).toBe(1)

    const acrossCloseKey = await cursor.seek(token, 'no-preference', fake.source, 0.6, () => false, () => true)
    expect(acrossCloseKey).toMatchObject({ kind: 'frame', frame: { timestamp: 0.6 } })
    expect(fake.openCount()).toBe(1)

    const sameGopLongJump = await cursor.seek(token, 'no-preference', fake.source, 2.5, () => false, () => true)
    expect(sameGopLongJump).toMatchObject({ kind: 'frame', frame: { timestamp: 2.5 } })
    expect(fake.openCount()).toBe(1)

    const acrossDistantKey = await cursor.seek(token, 'no-preference', fake.source, 4.2, () => false, () => true)
    expect(acrossDistantKey).toMatchObject({ kind: 'frame', frame: { timestamp: 4.2 } })
    expect(fake.openCount()).toBe(2)
    expect(fake.closedCount()).toBe(1)

    await cursor.close()
  })

  it('preserves look-ahead peek frame when requested timestamp falls between frames', async () => {
    const fake = createFakeSource([0.0, 0.2, 0.4], [0.0])
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const token = 'track-1'

    const r1 = await cursor.seek(token, 'no-preference', fake.source, 0.0, () => false, () => true)
    expect(r1).toMatchObject({ kind: 'frame', frame: { timestamp: 0.0 } })
    expect(fake.pullCount()).toBe(1)

    const rBetween = await cursor.seek(token, 'no-preference', fake.source, 0.1, () => false, () => true)
    expect(rBetween).toMatchObject({ kind: 'frame', frame: { timestamp: 0.0 } })
    expect(fake.pullCount()).toBe(2)

    const rNext = await cursor.seek(token, 'no-preference', fake.source, 0.2, () => false, () => true)
    expect(rNext).toMatchObject({ kind: 'frame', frame: { timestamp: 0.2 } })
    expect(fake.pullCount()).toBe(2)

    await cursor.close()
  })

  it('stops advancing early when stale while keeping cursor valid for subsequent request', async () => {
    const timestamps = [0.0, 0.1, 0.2, 0.3, 0.4, 0.5]
    let stale = false
    const fake = createFakeSource(timestamps, [0.0], {
      onPull: (ts) => {
        if (ts >= 0.2) { stale = true }
      },
    })
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const token = 'track-1'

    await cursor.seek(token, 'no-preference', fake.source, 0.0, () => false, () => true)

    const cancelled = await cursor.seek(token, 'no-preference', fake.source, 0.5, () => stale, () => true)
    expect(cancelled).toEqual({ kind: 'cancelled' })
    expect(fake.openCount()).toBe(1)
    expect(fake.pullCount()).toBe(3)

    const resumed = await cursor.seek(token, 'no-preference', fake.source, 0.4, () => false, () => true)
    expect(resumed).toMatchObject({ kind: 'frame', frame: { timestamp: 0.4 } })
    expect(fake.openCount()).toBe(1)
    expect(fake.pullCount()).toBe(5)

    await cursor.close()
  })

  it('falls back to getCanvas when canvases yields nothing and closes cursor on decode error or accel switch', async () => {
    const emptyFake = createFakeSource([0.0, 0.1], [0.0], { emptyCanvases: true })
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const token = 'track-1'

    const fallbackResult = await cursor.seek(token, 'no-preference', emptyFake.source, 0.1, () => false, () => true)
    expect(fallbackResult).toMatchObject({ kind: 'frame', frame: { timestamp: 0.1 } })
    expect(emptyFake.getCanvasCount()).toBe(1)

    const failingFake = createFakeSource([0.0, 0.1, 0.2], [0.0], { failAtPull: 2 })
    await cursor.seek(token, 'no-preference', failingFake.source, 0.0, () => false, () => true)
    await expect(
      cursor.seek(token, 'no-preference', failingFake.source, 0.1, () => false, () => true),
    ).rejects.toThrow('Decoding error.')
    expect(failingFake.closedCount()).toBe(1)

    const swFake = createFakeSource([0.0, 0.1, 0.2], [0.0])
    const recovered = await cursor.seek(token, 'prefer-software', swFake.source, 0.1, () => false, () => true)
    expect(recovered).toMatchObject({ kind: 'frame', frame: { timestamp: 0.1 } })

    const otherToken = 'track-2'
    await cursor.seek(otherToken, 'prefer-software', swFake.source, 0.1, () => false, () => true)
    expect(swFake.openCount()).toBe(2)
    expect(swFake.closedCount()).toBe(1)

    await cursor.close()
  })

  it('tracks isOpen and lastSeekReused across reused and fresh failures', async () => {
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const token = 'track-1'
    expect(cursor.isOpen).toBe(false)
    expect(cursor.lastSeekReused).toBe(false)

    const failingReused = createFakeSource([0.0, 0.1, 0.2], [0.0], { failAtPull: 2 })
    await cursor.seek(token, 'no-preference', failingReused.source, 0.0, () => false, () => true)
    expect(cursor.isOpen).toBe(true)
    expect(cursor.lastSeekReused).toBe(false)

    await expect(
      cursor.seek(token, 'no-preference', failingReused.source, 0.1, () => false, () => true),
    ).rejects.toThrow('Decoding error.')
    expect(cursor.isOpen).toBe(false)
    expect(cursor.lastSeekReused).toBe(true)

    const failingFresh = createFakeSource([0.0, 0.1, 0.2], [0.0], { failAtPull: 1 })
    await expect(
      cursor.seek(token, 'no-preference', failingFresh.source, 0.1, () => false, () => true),
    ).rejects.toThrow('Decoding error.')
    expect(cursor.isOpen).toBe(false)
    expect(cursor.lastSeekReused).toBe(false)
  })
})

describe('RenderCursorIdleTimer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('closes an idle cursor through the render queue after the delay', async () => {
    vi.useFakeTimers()
    const fake = createFakeSource([0.0, 0.1, 0.2], [0.0])
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    let renderQueue = Promise.resolve()
    const enqueueRender = (task: () => Promise<void>) => {
      renderQueue = renderQueue.then(task, task)
    }

    const idleTimer = new RenderCursorIdleTimer(10_000, (isStillIdle) => {
      enqueueRender(async () => {
        if (!isStillIdle()) { return }
        await cursor.close()
      })
    })

    const gen = idleTimer.markActive()
    await cursor.seek('track-1', 'no-preference', fake.source, 0.0, () => false, () => true)
    idleTimer.armIfIdle(gen, cursor.isOpen)

    await vi.advanceTimersByTimeAsync(9999)
    await renderQueue
    expect(cursor.isOpen).toBe(true)
    expect(fake.closedCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    await renderQueue
    expect(cursor.isOpen).toBe(false)
    expect(fake.closedCount()).toBe(1)
  })

  it('cancels pending close on new activity, queued-race activity, and reset', async () => {
    vi.useFakeTimers()
    const fake = createFakeSource([0.0, 0.1, 0.2], [0.0])
    const cursor = new FrameRenderCursor<string, FakeFrame>()
    const queuedCallbacks: Array<() => Promise<void>> = []

    const idleTimer = new RenderCursorIdleTimer(10_000, (isStillIdle) => {
      queuedCallbacks.push(async () => {
        if (!isStillIdle()) { return }
        await cursor.close()
      })
    })

    const gen1 = idleTimer.markActive()
    await cursor.seek('track-1', 'no-preference', fake.source, 0.0, () => false, () => true)
    idleTimer.armIfIdle(gen1, cursor.isOpen)

    await vi.advanceTimersByTimeAsync(5000)
    const gen2 = idleTimer.markActive()
    idleTimer.armIfIdle(gen2, cursor.isOpen)

    await vi.advanceTimersByTimeAsync(9999)
    expect(queuedCallbacks).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(queuedCallbacks).toHaveLength(1)

    const gen3 = idleTimer.markActive()
    await queuedCallbacks.shift()?.()
    expect(cursor.isOpen).toBe(true)
    expect(fake.closedCount()).toBe(0)

    idleTimer.armIfIdle(gen3, cursor.isOpen)
    idleTimer.reset()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(queuedCallbacks).toHaveLength(0)
    expect(cursor.isOpen).toBe(true)

    await cursor.close()
  })
})
