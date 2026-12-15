import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../shared/lib/settings'
import type { ProcessRequest, ProcessResult, WorkerResponse } from '../protocol'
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
    const id = this.last.id
    const res: ProcessResult = {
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
    this.reply(res)
  }
}

const request = (id: number): ProcessRequest => ({
  type: 'process',
  id,
  file: new Blob([]),
  name: `${id}.png`,
  settings: DEFAULT_SETTINGS,
})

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
  for (const worker of workers) {
    if (!worker.terminated && worker.sent.length && ids.includes(worker.last.id)) { worker.finish() }
  }
  return Promise.all(results)
}

describe('WorkerPool', () => {
  it('shrinks limit, replaces crashed worker, and retries after OOM', async () => {
    const { workers, createWorker } = factory()
    const pool = new WorkerPool(2, createWorker)
    const limits: Array<number> = []
    pool.onLimitChange = (limit) => limits.push(limit)

    const first = pool.run(request(1))
    const second = pool.run(request(2))
    const [crashed, healthy] = workers

    crashed.reply({ type: 'error', id: 1, message: 'memory access out of bounds', oom: true })
    expect(crashed.terminated).toBe(true)
    expect(pool.limit).toBe(1)
    expect(limits).toEqual([1])

    healthy.finish()
    await expect(second).resolves.toMatchObject({ id: 2 })
    expect(healthy.last.id).toBe(1)
    healthy.finish()
    await expect(first).resolves.toMatchObject({ id: 1 })
    expect(pool.size).toBe(1)
  })

  it('cancels in-flight and queued jobs, recovers afterwards, and keeps idle workers alive', async () => {
    const { workers, createWorker } = factory()
    const pool = new WorkerPool(2, createWorker)

    await runAll(pool, workers, [1, 2])
    pool.cancelAll()
    expect(workers.some((w) => w.terminated)).toBe(false)
    expect(pool.size).toBe(2)

    const running = pool.run(request(3))
    const queued = pool.run(request(4))
    const extra = pool.run(request(5))
    pool.cancelAll()
    await expect(running).rejects.toBeInstanceOf(CancelledError)
    await expect(queued).rejects.toBeInstanceOf(CancelledError)
    await expect(extra).rejects.toBeInstanceOf(CancelledError)
    expect(workers.every((w) => w.terminated)).toBe(true)
    expect(pool.size).toBe(0)

    const after = pool.run(request(6))
    workers[2].finish()
    await expect(after).resolves.toMatchObject({ id: 6 })
  })
})

describe('WarmWorkerPool', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('reuses warm workers, trims excess idle workers, and preserves OOM-shrunk limits', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker, maxWarmWorkers: 2 })

    const pool = warm.acquire(4)
    await runAll(pool, workers, [1, 2, 3, 4])
    warm.release(4)
    expect(pool.size).toBe(2)
    expect(workers.filter((w) => w.terminated)).toHaveLength(2)

    const reused = warm.acquire(4)
    expect(reused).toBe(pool)
    const job = reused.run(request(5))
    expect(workers).toHaveLength(4)
    const active = workers.find((w) => !w.terminated && w.sent.at(-1)?.id === 5)!
    active.reply({ type: 'error', id: 5, message: 'Out of memory', oom: true })
    expect(reused.limit).toBe(3)
    const retry = workers.find((w) => !w.terminated && w.sent.at(-1)?.id === 5)!
    retry.finish()
    await job
    warm.release(4)

    expect(warm.acquire(4)).toBe(pool)
    expect(pool.limit).toBe(3)
  })

  it('disposes after the idle timeout (60s default) unless re-acquired before expiry', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker })

    const pool = warm.acquire(1)
    await runAll(pool, workers, [1])
    warm.release(1)

    vi.advanceTimersByTime(DEFAULT_IDLE_MS - 1)
    expect(warm.acquire(1)).toBe(pool)
    vi.advanceTimersByTime(DEFAULT_IDLE_MS * 2)
    expect(workers[0].terminated).toBe(false)
    expect(warm.current).toBe(pool)

    warm.release(1)
    vi.advanceTimersByTime(DEFAULT_IDLE_MS)
    expect(workers[0].terminated).toBe(true)
    expect(warm.current).toBeNull()
    expect(warm.acquire(1)).not.toBe(pool)
  })

  it('disposes immediately on setting change when idle, on mismatched acquire, or with disposeNow', async () => {
    const { workers, createWorker } = factory()
    const warm = new WarmWorkerPool({ createWorker, autoCount: () => 5 })

    const auto = warm.acquire(0)
    expect(auto.limit).toBe(5)
    await runAll(auto, workers, [1])
    warm.release(0)

    warm.onWorkersSettingChange(0)
    expect(warm.current).toBe(auto)

    warm.onWorkersSettingChange(3)
    expect(warm.current).toBeNull()
    expect(workers[0].terminated).toBe(true)

    const second = warm.acquire(2)
    await runAll(second, workers, [2])
    warm.release(2, true)
    expect(warm.current).toBeNull()
    expect(workers.every((w) => w.terminated)).toBe(true)

    const third = warm.acquire(2)
    await runAll(third, workers, [3])
    warm.release(2)
    const thirdWorker = workers.at(-1)!
    expect(thirdWorker.terminated).toBe(false)
    const fourth = warm.acquire(4)
    expect(fourth).not.toBe(third)
    expect(fourth.limit).toBe(4)
    expect(thirdWorker.terminated).toBe(true)
  })

  it('keeps an in-flight run alive across setting change and disposes on release', async () => {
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
    expect(warm.acquire(3).limit).toBe(3)
  })
})
