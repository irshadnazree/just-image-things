import { describe, expect, it } from 'vitest'
import type { ExtractOptions, VideoMetadata } from '../video-frames'
import type { VideoWorkerRequest, VideoWorkerResponse } from '../worker/video.protocol'
import { AsyncMutex, VideoFrameEngine } from '../video-engine'
import type { FallbackVideoBackend } from '../video-engine'

class MockWorker {
  sent: Array<VideoWorkerRequest> = []
  terminated = false
  onmessage: ((event: MessageEvent<VideoWorkerResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null

  postMessage(message: VideoWorkerRequest) {
    this.sent.push(message)
  }

  terminate() {
    this.terminated = true
  }

  emit(message: VideoWorkerResponse) {
    this.onmessage?.({ data: message } as MessageEvent<VideoWorkerResponse>)
  }
}

const sampleMeta = (fileName: string): VideoMetadata => ({
  fileName,
  fileSize: 1024,
  width: 1280,
  height: 720,
  duration: 5,
  firstTimestamp: 0,
  fps: 30,
  estimatedFrames: 150,
  codec: 'AVC',
  formatName: 'MP4',
  hasAlpha: false,
  engine: 'webcodecs',
})

const extractOpts: ExtractOptions = {
  mode: 'all',
  fps: 2,
  everyN: 5,
  startTime: 0,
  endTime: 5,
  thumbMaxWidth: 360,
  maxFrames: 100,
}

function createPendingFallback() {
  let resolveOpen: ((meta: VideoMetadata) => void) | null = null
  const state = { disposed: false, extracted: false }
  const backend: FallbackVideoBackend = {
    open: () => new Promise<VideoMetadata>((resolve) => { resolveOpen = resolve }),
    cancel: () => {},
    extract: async () => {
      state.extracted = true
      return { totalExtracted: 99, truncated: false, cancelled: false, ms: 1 }
    },
    renderFrame: async () => { throw new Error('unused') },
    exportFrames: async () => ({ count: 0, cancelled: false, ms: 0 }),
    dispose: () => { state.disposed = true },
  }
  return { backend, state, resolveOpen: (meta: VideoMetadata) => resolveOpen?.(meta) }
}

async function openVideo(engine: VideoFrameEngine, worker: MockWorker, name = 'clip.mp4') {
  const promise = engine.open(new File(['v'], name, { type: 'video/mp4' }))
  const req = worker.sent.at(-1)
  if (req?.type === 'open') { worker.emit({ type: 'opened', id: req.id, metadata: sampleMeta(name) }) }
  return promise
}

describe('VideoFrameEngine orchestration', () => {
  it('reuses a single warmed worker and immediately aborts a superseded open', async () => {
    const workers: Array<MockWorker> = []
    const engine = new VideoFrameEngine(() => {
      const w = new MockWorker()
      workers.push(w)
      return w as unknown as Worker
    })

    engine.warmup()
    engine.warmup()
    expect(workers).toHaveLength(1)
    expect(workers[0].sent).toEqual([])

    const p1 = engine.open(new File(['a'], 'a.mp4', { type: 'video/mp4' }))
    const p2 = engine.open(new File(['b'], 'b.mp4', { type: 'video/mp4' }))
    expect(workers).toHaveLength(1)
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })

    const open2 = workers[0].sent[1]
    if (open2.type === 'open') { workers[0].emit({ type: 'opened', id: open2.id, metadata: sampleMeta('b.mp4') }) }
    await expect(p2).resolves.toMatchObject({ fileName: 'b.mp4' })

    engine.warmup()
    expect(workers).toHaveLength(1)
    expect(workers[0].terminated).toBe(false)
  })

  it('honors cancelExtraction while automatic fallback is still opening', async () => {
    const worker = new MockWorker()
    const fallback = createPendingFallback()
    let onFallbackMetaCalled = false
    const engine = new VideoFrameEngine(() => worker as unknown as Worker, () => fallback.backend)

    await openVideo(engine, worker)
    const extractPromise = engine.extract(extractOpts, {
      onBatch: () => {},
      onEngineFallback: () => { onFallbackMetaCalled = true },
    })

    const req = worker.sent[1]
    expect(req.type).toBe('extract')
    if (req.type === 'extract') {
      worker.emit({ type: 'error', id: req.id, message: 'Codec unsupported', decodeFailed: true })
    }
    engine.cancelExtraction()
    fallback.resolveOpen({ ...sampleMeta('clip.mp4'), engine: 'video-element' })

    await expect(extractPromise).resolves.toMatchObject({ cancelled: true, totalExtracted: 0 })
    expect(fallback.state).toEqual({ disposed: true, extracted: false })
    expect(onFallbackMetaCalled).toBe(false)
  })

  it('prevents a stale pending fallback from hijacking a newer extraction', async () => {
    const worker = new MockWorker()
    const fallback = createPendingFallback()
    const engine = new VideoFrameEngine(() => worker as unknown as Worker, () => fallback.backend)

    await openVideo(engine, worker)
    const first = engine.extract(extractOpts, { onBatch: () => {} })
    const firstReq = worker.sent[1]
    expect(firstReq.type).toBe('extract')
    if (firstReq.type === 'extract') {
      worker.emit({ type: 'error', id: firstReq.id, message: 'Decoder error', decodeFailed: true })
    }

    const second = engine.extract({ ...extractOpts, mode: 'fps', fps: 1 }, { onBatch: () => {} })
    const secondReq = worker.sent.find((m, idx) => idx > 1 && m.type === 'extract')
    expect(secondReq?.type).toBe('extract')
    fallback.resolveOpen({ ...sampleMeta('clip.mp4'), engine: 'video-element' })

    if (secondReq?.type === 'extract') {
      worker.emit({ type: 'extract-done', id: secondReq.id, totalExtracted: 5, truncated: false, cancelled: false, ms: 12 })
    }
    await expect(first).resolves.toMatchObject({ cancelled: true, totalExtracted: 0 })
    await expect(second).resolves.toMatchObject({ cancelled: false, totalExtracted: 5 })
    expect(fallback.state).toEqual({ disposed: true, extracted: false })
  })

  it('sends export-ack after onFrame resolves and waits for in-flight writes before rejecting on error', async () => {
    const worker = new MockWorker()
    const engine = new VideoFrameEngine(() => worker as unknown as Worker)

    let releaseWrite: (() => void) | null = null
    let writeFinished = false
    const exportPromise = engine.exportFrames(
      [
        { index: 0, frameNumber: 1, sourceTimestamp: 0 },
        { index: 1, frameNumber: 2, sourceTimestamp: 0.5 },
      ],
      'png',
      100,
      async () => {
        await new Promise<void>((resolve) => { releaseWrite = resolve })
        writeFinished = true
      },
    )

    const req = worker.sent[0]
    if (req.type !== 'export-frames') { throw new Error('Expected export-frames') }
    worker.emit({ type: 'export-frame', id: req.id, index: 0, frameNumber: 1, sourceTimestamp: 0, bytes: new ArrayBuffer(8) })
    worker.emit({ type: 'error', id: req.id, message: 'Decoder reset' })

    let rejectedEarly = false
    void exportPromise.catch(() => { rejectedEarly = !writeFinished })
    await Promise.resolve()
    expect(worker.sent.some((m) => m.type === 'export-ack')).toBe(false)

    ;(releaseWrite as (() => void) | null)?.()
    await expect(exportPromise).rejects.toThrow('Decoder reset')
    expect(rejectedEarly).toBe(false)
    expect(worker.sent.some((m) => m.type === 'export-ack' && m.id === req.id)).toBe(true)
  })

  it('aborts preview renderFrame via AbortSignal and rejects pending work on dispose', async () => {
    const worker = new MockWorker()
    const engine = new VideoFrameEngine(() => worker as unknown as Worker)
    const controller = new AbortController()

    const renderPromise = engine.renderFrame(1.25, 'jpeg', 92, { forPreview: true, signal: controller.signal })
    const renderReq = worker.sent[0]
    controller.abort()
    await expect(renderPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker.sent[1]).toEqual({ type: 'cancel', id: renderReq.type === 'render-frame' ? renderReq.id : -1 })

    const extractPromise = engine.extract(extractOpts, { onBatch: () => {} })
    engine.dispose()
    expect(worker.terminated).toBe(true)
    await expect(extractPromise).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('serializes concurrent tasks in AsyncMutex', async () => {
    const mutex = new AsyncMutex()
    const order: Array<string> = []
    let releaseFirst: (() => void) | null = null

    const first = mutex.run(async () => {
      order.push('start-1')
      await new Promise<void>((resolve) => { releaseFirst = resolve })
      order.push('end-1')
      return 1
    })
    const second = mutex.run(async () => {
      order.push('start-2', 'end-2')
      return 2
    })

    await Promise.resolve()
    expect(order).toEqual(['start-1'])
    ;(releaseFirst as (() => void) | null)?.()
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2])
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])
  })
})
