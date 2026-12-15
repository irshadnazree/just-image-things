import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../lib/settings'
import type { ProcessRequest, ProcessResult, WorkerResponse } from '../../worker/protocol'
import { CancelledError, DEFAULT_IDLE_MS, WarmWorkerPool, WorkerPool } from '../pool'

class MockWorker {
  sent: Array<ProcessRequest> = []
  terminated = false
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null

  postMessage(message: ProcessRequest) {
    this.sent.push(message)
  }

  terminate() {
    this.terminated = true
  }

  get last(): ProcessRequest {
    const message = this.sent.at(-1)
    if (!message) { throw new Error('No message sent') }
    return message
  }

  reply(data: WorkerResponse) {
    this.onmessage?.({ data } as MessageEvent<WorkerResponse>)
  }

  finish() {
    this.reply(done(this.last.id))
  }
}

function done(id: number): ProcessResult {
  return {
    type: 'done',
    id,
    bytes: new ArrayBuffer(1),
    format: 'webp',
    inputFormat: 'png',
    width: 1,
    height: 1,
    sourceWidth: 1,
    sourceHeight: 1,
    keptOriginal: false,
    ms: 1,
  }
}

function request(id: number): ProcessRequest {
  return { type: 'process', id, file: new Blob([]), name: `${id}.png`, settings: DEFAULT_SETTINGS }
}

function factory() {
  const workers: Array<MockWorker> = []
  const createWorker = () => {
    const worker = new MockWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  return { workers, createWorker }
}

async function runAll(pool: WorkerPool, workers: Array<MockWorker>, ids: Array<number>) {
  const results = ids.map((id) => pool.run(request(id)))
  for (const worker of workers.filter((w) => !w.terminated)) {
    if (worker.sent.length && ids.includes(worker.last.id)) { worker.finish() }
  }
  return Promise.all(results)
}

describe('WorkerPool', () => {
  it('shrinks its limit, replaces the crashed worker and retries the job after an OOM', async () => {
    const { workers, createWorker } = factory()
    const pool = new WorkerPool(2, createWorker)
    const limits: Array<number> = []
    pool.onLimitChange = (limit) => limits.push(limit)

    const first = pool.run(request(1))
    const second = pool.run(request(2))
    expect(workers).toHaveLength(2)

    const [crashed, healthy] = workers
    crashed.reply({ type: 'error', id: 1, message: 'memory access out of bounds', oom: true })
    expect(crashed.terminated).toBe(true)
    expect(pool.limit).toBe(1)
    expect(limits).toEqual([1])
    expect(workers).toHaveLength(2)

    healthy.finish()
    await expect(second).resolves.toMatchObject({ id: 2 })
    expect(healthy.last.id).toBe(1)
    healthy.finish()
    await expect(first).resolves.toMatchObject({ id: 1 })
    expect(workers).toHaveLength(2)
    expect(pool.size).toBe(1)
  })

  it('rejects queued and in-flight jobs on cancelAll and terminates busy workers', async () => {
    const { workers, createWorker } = factory()
    const pool = new WorkerPool(2, createWorker)

    const warm = pool.run(request(1))
    workers[0].finish()
    await warm

    const running = pool.run(request(2))
    const queuedA = pool.run(request(3))
    const queuedB = pool.run(request(4))
    expect(workers).toHaveLength(2)

    pool.cancelAll()
    await expect(running).rejects.toBeInstanceOf(CancelledError)
    await expect(queuedA).rejects.toBeInstanceOf(CancelledError)
    await expect(queuedB).rejects.toBeInstanceOf(CancelledError)
    expect(workers.every((w) => w.terminated)).toBe(true)
    expect(pool.size).toBe(0)

    const after = pool.run(request(5))
    expect(workers).toHaveLength(3)
    workers[2].finish()
    await expect(after).resolves.toMatchObject({ id: 5 })
  })

  it('keeps idle workers alive through cancelAll', async () => {
    const { workers, createWorker } = factory()
    const pool = new WorkerPool(2, createWorker)
    await runAll(pool, workers, [1, 2])
    expect(pool.size).toBe(2)

    pool.cancelAll()
    expect(workers.some((w) => w.terminated)).toBe(false)
    expect(pool.size).toBe(2)
  })
})

describe('WarmWorkerPool', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reuses warm workers across back-to-back runs without respawning', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })

    const pool = warm.acquire(2)
    await runAll(pool, workers, [1, 2])
    warm.release(2)
    expect(workers).toHaveLength(2)

    const again = warm.acquire(2)
    expect(again).toBe(pool)
    await runAll(again, workers, [3, 4])
    warm.release(2)

    expect(workers).toHaveLength(2)
    expect(workers.some((w) => w.terminated)).toBe(false)
  })

  it('disposes after the idle timeout, and a run before it cancels disposal', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker, idleMs: 1000 })

    const pool = warm.acquire(1)
    await runAll(pool, workers, [1])
    warm.release(1)

    vi.advanceTimersByTime(999)
    expect(warm.acquire(1)).toBe(pool)
    vi.advanceTimersByTime(5000)
    expect(workers[0].terminated).toBe(false)
    expect(warm.current).toBe(pool)

    warm.release(1)
    vi.advanceTimersByTime(999)
    expect(workers[0].terminated).toBe(false)
    vi.advanceTimersByTime(1)
    expect(workers[0].terminated).toBe(true)
    expect(warm.current).toBeNull()

    const fresh = warm.acquire(1)
    expect(fresh).not.toBe(pool)
  })

  it('defaults to a 60 second idle timeout', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })
    await runAll(warm.acquire(1), workers, [1])
    warm.release(1)

    vi.advanceTimersByTime(DEFAULT_IDLE_MS - 1)
    expect(workers[0].terminated).toBe(false)
    vi.advanceTimersByTime(1)
    expect(workers[0].terminated).toBe(true)
  })

  it('disposes an idle pool immediately when the requested worker count changes', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })

    await runAll(warm.acquire(2), workers, [1, 2])
    warm.release(2)

    warm.onWorkersSettingChange(2)
    expect(warm.current).not.toBeNull()

    warm.onWorkersSettingChange(4)
    expect(warm.current).toBeNull()
    expect(workers.every((w) => w.terminated)).toBe(true)

    vi.advanceTimersByTime(DEFAULT_IDLE_MS)
    expect(warm.acquire(4).limit).toBe(4)
  })

  it('keeps an in-flight run alive when the setting changes mid-run, then disposes on release', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })

    const pool = warm.acquire(1)
    const job = pool.run(request(1))
    warm.onWorkersSettingChange(3)
    expect(workers[0].terminated).toBe(false)
    expect(warm.current).toBe(pool)

    workers[0].finish()
    await expect(job).resolves.toMatchObject({ id: 1 })

    pool.onLimitChange = () => {}
    warm.release(3)
    expect(pool.onLimitChange).toBeUndefined()
    expect(workers[0].terminated).toBe(true)
    expect(warm.current).toBeNull()

    const next = warm.acquire(3)
    expect(next).not.toBe(pool)
    expect(next.limit).toBe(3)
  })

  it('replaces the pool on acquire with a different setting', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker, autoCount: () => 5 })

    const auto = warm.acquire(0)
    expect(auto.limit).toBe(5)
    await runAll(auto, workers, [1])
    warm.release()

    const explicit = warm.acquire(2)
    expect(explicit).not.toBe(auto)
    expect(workers[0].terminated).toBe(true)
  })

  it('preserves an OOM-shrunk limit when the warm pool is reused', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })

    const pool = warm.acquire(3)
    const job = pool.run(request(1))
    workers[0].reply({ type: 'error', id: 1, message: 'Out of memory', oom: true })
    expect(pool.limit).toBe(2)
    workers[1].finish()
    await job
    warm.release(3)

    const reused = warm.acquire(3)
    expect(reused).toBe(pool)
    expect(reused.limit).toBe(2)
  })

  it('trims excess idle workers to maxWarmWorkers on release', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker, maxWarmWorkers: 2 })

    const pool = warm.acquire(5)
    await runAll(pool, workers, [1, 2, 3, 4, 5])
    expect(pool.size).toBe(5)

    warm.release(5)
    expect(pool.size).toBe(2)
    expect(workers.filter((w) => w.terminated)).toHaveLength(3)
    expect(workers.filter((w) => !w.terminated)).toHaveLength(2)
  })

  it('disposes immediately on release when disposeNow is true (e.g. multi-threaded batch)', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })

    const pool = warm.acquire(2)
    await runAll(pool, workers, [1, 2])
    warm.release(2, true)
    expect(warm.current).toBeNull()
    expect(workers.every((w) => w.terminated)).toBe(true)
  })
})
