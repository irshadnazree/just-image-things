import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../../../shared/lib/settings'
import type { Settings } from '../../../shared/lib/settings'
import type { PreviewRequest, PreviewResult, WorkerRequest, WorkerResponse } from '../../../engine/protocol'
import {
  CONTINUOUS_DEBOUNCE_MS,
  PreviewRunner,
  canDecodeNativePreview,
  previewDiscreteKey,
  previewSourceKey,
  previewVisualKey,
} from '../preview'

class MockWorker {
  sent: Array<WorkerRequest> = []
  terminated = false
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null

  postMessage(message: WorkerRequest) {
    this.sent.push(message)
  }

  terminate() {
    this.terminated = true
  }

  emit(message: WorkerResponse) {
    this.onmessage?.({ data: message } as MessageEvent<WorkerResponse>)
  }

  crash(message: string) {
    let prevented = false
    this.onerror?.({
      message,
      preventDefault: () => {
        prevented = true
      },
    } as unknown as ErrorEvent)
    return prevented
  }
}

class FakeBitmap {
  closed = false
  close() {
    this.closed = true
  }
}

function workerFactory() {
  const workers: Array<MockWorker> = []
  const create = () => {
    const worker = new MockWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  return { workers, create }
}

function settings(patch: (s: Settings) => void = () => undefined): Settings {
  const s = structuredClone(DEFAULT_SETTINGS)
  patch(s)
  return s
}

function previewRequest(id: number): PreviewRequest {
  return {
    type: 'preview',
    id,
    file: new Blob(['x']),
    name: `img-${id}.png`,
    settings: settings(),
  }
}

function previewResult(id: number, withBefore: boolean) {
  const before = withBefore ? new FakeBitmap() : null
  const after = new FakeBitmap()
  const result: PreviewResult = {
    type: 'preview',
    id,
    size: 10,
    format: 'webp',
    inputFormat: 'png',
    width: 4,
    height: 4,
    sourceWidth: 4,
    sourceHeight: 4,
    keptOriginal: false,
    ms: 1,
    before: before as unknown as ImageBitmap | null,
    after: after as unknown as ImageBitmap,
  }
  return { result, before, after }
}

describe('PreviewRunner', () => {
  it('resolves a superseded in-flight request to null and closes both bitmaps', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const first = runner.request(previewRequest(1))
    const second = runner.request(previewRequest(2))
    expect(workers).toHaveLength(1)
    expect(workers[0].sent.map((m) => m.type === 'preview' && m.id)).toEqual([1])

    const stale = previewResult(1, true)
    workers[0].emit(stale.result)
    await expect(first).resolves.toBeNull()
    expect(stale.before?.closed).toBe(true)
    expect(stale.after.closed).toBe(true)
    expect(workers[0].sent.map((m) => m.type === 'preview' && m.id)).toEqual([1, 2])

    const fresh = previewResult(2, false)
    workers[0].emit(fresh.result)
    await expect(second).resolves.toBe(fresh.result)
    expect(fresh.after.closed).toBe(false)
  })

  it('handles a superseded result whose before bitmap is null', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const first = runner.request(previewRequest(1))
    const second = runner.request(previewRequest(2))
    const stale = previewResult(1, false)
    expect(() => workers[0].emit(stale.result)).not.toThrow()
    await expect(first).resolves.toBeNull()
    expect(stale.after.closed).toBe(true)

    workers[0].emit(previewResult(2, false).result)
    await expect(second).resolves.not.toBeNull()
  })

  it('resolves a queued request to null when a newer one replaces it before it is sent', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const first = runner.request(previewRequest(1))
    const queued = runner.request(previewRequest(2))
    const latest = runner.request(previewRequest(3))
    await expect(queued).resolves.toBeNull()

    workers[0].emit(previewResult(1, true).result)
    await expect(first).resolves.toBeNull()
    expect(workers[0].sent.map((m) => m.type === 'preview' && m.id)).toEqual([1, 3])

    workers[0].emit(previewResult(3, true).result)
    await expect(latest).resolves.toMatchObject({ id: 3 })
  })

  it('still runs the queued request when a superseded in-flight request errors', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const failing = runner.request(previewRequest(1))
    const latest = runner.request(previewRequest(2))
    workers[0].emit({ type: 'error', id: 1, message: 'Encode failed', oom: false })
    await expect(failing).rejects.toThrow('Encode failed')
    expect(workers[0].terminated).toBe(false)
    expect(workers[0].sent.map((m) => m.type === 'preview' && m.id)).toEqual([1, 2])

    const fresh = previewResult(2, false)
    workers[0].emit(fresh.result)
    await expect(latest).resolves.toBe(fresh.result)
    expect(fresh.after.closed).toBe(false)
  })

  it('settles every request in a rapid format switch and only delivers the last one', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)
    const formats = ['webp', 'avif', 'png', 'jpeg'] as const
    const pending = formats.map((format, i) =>
      runner.request({ ...previewRequest(i + 1), settings: settings((s) => { s.format = format }) }),
    )

    await expect(pending[1]).resolves.toBeNull()
    await expect(pending[2]).resolves.toBeNull()
    const stale = previewResult(1, true)
    workers[0].emit(stale.result)
    await expect(pending[0]).resolves.toBeNull()
    expect(stale.after.closed).toBe(true)

    const sent = workers[0].sent.flatMap((m) => (m.type === 'preview' ? [m.settings.format] : []))
    expect(sent).toEqual(['webp', 'jpeg'])
    const fresh = previewResult(4, false)
    workers[0].emit(fresh.result)
    await expect(pending[3]).resolves.toBe(fresh.result)
  })

  it('warmup spawns the worker and posts a warmup message when idle', () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    runner.warmup('avif', 3)
    expect(workers).toHaveLength(1)
    const [message] = workers[0].sent
    expect(message).toMatchObject({ type: 'warmup', format: 'avif', effortPng: 3 })
    const mtThreads = message.type === 'warmup' ? message.mtThreads : undefined
    expect(mtThreads).toBeGreaterThanOrEqual(2)
    expect(mtThreads).toBeLessThanOrEqual(8)
  })

  it('warmup does not block a following request on the same worker', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    runner.warmup('webp', 2)
    const pending = runner.request(previewRequest(7))
    expect(workers).toHaveLength(1)
    expect(workers[0].sent.map((m) => m.type)).toEqual(['warmup', 'preview'])

    workers[0].emit(previewResult(7, false).result)
    await expect(pending).resolves.toMatchObject({ id: 7 })
  })

  it('warmup skips posting while a preview is running or queued', () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    void runner.request(previewRequest(1))
    runner.warmup('jpeg', 2)
    void runner.request(previewRequest(2))
    runner.warmup('png', 2)

    expect(workers).toHaveLength(1)
    expect(workers[0].sent.some((m) => m.type === 'warmup')).toBe(false)
  })

  it('clearCache posts only once a worker exists', () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    runner.clearCache()
    expect(workers).toHaveLength(0)

    runner.warmup('original', 2)
    runner.clearCache()
    expect(workers).toHaveLength(1)
    expect(workers[0].sent.map((m) => m.type)).toEqual(['warmup', 'clear-cache'])
  })

  it('rejects the in-flight request on a worker crash and recovers with a fresh worker', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const crashed = runner.request(previewRequest(1))
    const prevented = workers[0].crash('out of memory')
    expect(prevented).toBe(true)
    await expect(crashed).rejects.toThrow('out of memory')
    expect(workers[0].terminated).toBe(true)

    const retry = runner.request(previewRequest(2))
    expect(workers).toHaveLength(2)
    expect(workers[1].sent.map((m) => m.type)).toEqual(['preview'])
    workers[1].emit(previewResult(2, true).result)
    await expect(retry).resolves.toMatchObject({ id: 2 })
  })

  it('sends a queued request to a fresh worker after a crash', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const crashed = runner.request(previewRequest(1))
    const queued = runner.request(previewRequest(2))
    workers[0].crash('')
    await expect(crashed).rejects.toThrow('Preview worker crashed')

    expect(workers).toHaveLength(2)
    workers[1].emit(previewResult(2, false).result)
    await expect(queued).resolves.toMatchObject({ id: 2 })
  })

  it('rejects with the worker error message without tearing down the worker', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const failing = runner.request(previewRequest(1))
    workers[0].emit({ type: 'error', id: 1, message: 'Unsupported image', oom: false })
    await expect(failing).rejects.toThrow('Unsupported image')
    expect(workers[0].terminated).toBe(false)
  })

  it('dispose terminates the worker and resolves pending requests to null', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const running = runner.request(previewRequest(1))
    const queued = runner.request(previewRequest(2))
    runner.dispose()
    expect(workers[0].terminated).toBe(true)
    await expect(running).resolves.toBeNull()
    await expect(queued).resolves.toBeNull()
  })

  it('dispose detaches handlers so a late reply cannot hijack the replacement worker', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const first = runner.request(previewRequest(1))
    const lateMessage = workers[0].onmessage
    const lateError = workers[0].onerror
    runner.dispose()
    await expect(first).resolves.toBeNull()
    expect(workers[0].onmessage).toBeNull()
    expect(workers[0].onerror).toBeNull()

    const next = runner.request(previewRequest(2))
    expect(workers).toHaveLength(2)

    const late = previewResult(1, true)
    lateMessage?.({ data: late.result } as MessageEvent<WorkerResponse>)
    expect(late.before?.closed).toBe(true)
    expect(late.after.closed).toBe(true)
    lateError?.({ message: 'late crash', preventDefault: () => undefined } as unknown as ErrorEvent)
    expect(workers[1].terminated).toBe(false)
    await expect(Promise.race([next, Promise.resolve('pending')])).resolves.toBe('pending')

    const fresh = previewResult(2, false)
    workers[1].emit(fresh.result)
    await expect(next).resolves.toBe(fresh.result)
    expect(fresh.after.closed).toBe(false)
  })

  it('ignores a crashed worker that replies or errors after being replaced', async () => {
    const { workers, create } = workerFactory()
    const runner = new PreviewRunner(create)

    const crashed = runner.request(previewRequest(1))
    const queued = runner.request(previewRequest(2))
    workers[0].crash('first crash')
    await expect(crashed).rejects.toThrow('first crash')
    expect(workers).toHaveLength(2)
    expect(workers[1].sent.map((m) => m.type === 'preview' && m.id)).toEqual([2])

    const orphan = previewResult(1, true)
    workers[0].emit(orphan.result)
    expect(orphan.before?.closed).toBe(true)
    expect(orphan.after.closed).toBe(true)
    workers[0].emit({ type: 'error', id: 1, message: 'stale failure', oom: false })
    expect(workers[0].crash('second crash')).toBe(true)
    expect(workers[1].terminated).toBe(false)
    await expect(Promise.race([queued, Promise.resolve('pending')])).resolves.toBe('pending')

    const fresh = previewResult(2, true)
    workers[1].emit(fresh.result)
    await expect(queued).resolves.toBe(fresh.result)
    expect(fresh.before?.closed).toBe(false)
    expect(fresh.after.closed).toBe(false)

    const after = runner.request(previewRequest(3))
    expect(workers).toHaveLength(2)
    expect(workers[1].sent.map((m) => m.type === 'preview' && m.id)).toEqual([2, 3])
    workers[1].emit(previewResult(3, false).result)
    await expect(after).resolves.toMatchObject({ id: 3 })
  })
})

describe('preview helpers', () => {
  it('uses a short debounce for continuous changes', () => {
    expect(CONTINUOUS_DEBOUNCE_MS).toBe(100)
  })

  it('previewDiscreteKey changes on click-driven settings only', () => {
    const base = previewDiscreteKey(settings())
    expect(previewDiscreteKey(settings())).toBe(base)

    expect(previewDiscreteKey(settings((s) => { s.format = 'avif' }))).not.toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.lossless.webp = !s.lossless.webp }))).not.toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.jpeg.progressive = !s.jpeg.progressive }))).not.toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.resize.mode = s.resize.mode === 'none' ? 'percent' : 'none' }))).not.toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.resize.allowUpscale = !s.resize.allowUpscale }))).not.toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.resize.method = s.resize.method === 'lanczos3' ? 'mitchell' : 'lanczos3' }))).not.toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.metadata.keepExif = !s.metadata.keepExif }))).not.toBe(base)

    expect(previewDiscreteKey(settings((s) => { s.quality.webp = 12 }))).toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.effort.avif = 9 }))).toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.resize.longEdge = 123 }))).toBe(base)
    expect(previewDiscreteKey(settings((s) => { s.png.colors = 16 }))).toBe(base)
  })

  it('previewVisualKey tracks visual settings and ignores output, workers and rename', () => {
    const base = previewVisualKey(settings())
    expect(previewVisualKey(settings((s) => { s.quality.webp = 12 }))).not.toBe(base)
    expect(previewVisualKey(settings((s) => { s.resize.longEdge = 123 }))).not.toBe(base)
    expect(previewVisualKey(settings((s) => { s.format = 'jxl' }))).not.toBe(base)
    expect(previewVisualKey(settings((s) => { s.metadata.stripGps = !s.metadata.stripGps }))).not.toBe(base)

    expect(previewVisualKey(settings((s) => { s.workers = 7 }))).toBe(base)
    expect(previewVisualKey(settings((s) => { s.rename.template = '{n:3}' }))).toBe(base)
    expect(previewVisualKey(settings((s) => { s.output.keepStructure = !s.output.keepStructure }))).toBe(base)
  })

  it('previewSourceKey identifies an item by id, name, size and mtime', () => {
    const file = new File(['abc'], 'photo.jpg', { lastModified: 1234 })
    expect(previewSourceKey(5, file)).toBe('5|photo.jpg|3|1234')
    expect(previewSourceKey(6, file)).not.toBe(previewSourceKey(5, file))
    expect(previewSourceKey(5, new File(['abcd'], 'photo.jpg', { lastModified: 1234 }))).not.toBe(previewSourceKey(5, file))
  })

  it('canDecodeNativePreview leaves SVG and WASM-first formats to the worker', () => {
    expect(canDecodeNativePreview('logo.svg')).toBe(false)
    expect(canDecodeNativePreview('IMG_0001.HEIC')).toBe(false)
    expect(canDecodeNativePreview('scan.heif')).toBe(false)
    expect(canDecodeNativePreview('scan.tif')).toBe(false)
    expect(canDecodeNativePreview('scan.tiff')).toBe(false)
    expect(canDecodeNativePreview('frame.qoi')).toBe(false)

    expect(canDecodeNativePreview('photo.jpg')).toBe(true)
    expect(canDecodeNativePreview('photo.png')).toBe(true)
    expect(canDecodeNativePreview('photo.webp')).toBe(true)
    expect(canDecodeNativePreview('photo.avif')).toBe(true)
    expect(canDecodeNativePreview('anim.gif')).toBe(true)
    expect(canDecodeNativePreview('unknown.xyz')).toBe(true)
  })
})
