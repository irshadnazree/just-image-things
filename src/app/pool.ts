import type { ProcessRequest, ProcessResult, WorkerResponse } from '../worker/protocol'

export class CancelledError extends Error {
  constructor() {
    super('Cancelled')
    this.name = 'CancelledError'
  }
}

interface Job {
  msg: ProcessRequest
  resolve: (r: ProcessResult) => void
  reject: (e: Error) => void
  retries: number
}

export function createProcessorWorker(): Worker {
  return new Worker(new URL('../worker/processor.worker.ts', import.meta.url), { type: 'module' })
}

/** Default parallelism: leave a core for the UI, and don't outrun the reported device memory. */
export function autoWorkerCount(): number {
  const cores = navigator.hardwareConcurrency || 4
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  let count = Math.max(1, cores - 1)
  if (memory) { count = Math.min(count, Math.max(1, Math.floor(memory * 1.5))) }
  return Math.min(count, 16)
}

/**
 * A pool of image workers. When a worker runs out of memory it is replaced and the pool
 * shrinks by one, so huge batches settle at whatever the machine can sustain.
 */
export class WorkerPool {
  private idle: Array<Worker> = []
  private busy = new Map<Worker, Job>()
  private queue: Array<Job> = []
  private readonly createWorker: () => Worker
  limit: number
  onLimitChange?: (limit: number) => void

  constructor(limit: number, createWorker: () => Worker = createProcessorWorker) {
    this.limit = Math.max(1, limit)
    this.createWorker = createWorker
  }

  /** Workers currently alive (idle plus busy). */
  get size(): number {
    return this.idle.length + this.busy.size
  }

  run(msg: ProcessRequest): Promise<ProcessResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ msg, resolve, reject, retries: 0 })
      this.pump()
    })
  }

  /** Reject everything queued or running and stop the workers mid-encode. */
  cancelAll() {
    for (const job of this.queue) { job.reject(new CancelledError()) }
    this.queue = []
    for (const [worker, job] of this.busy) {
      worker.terminate()
      job.reject(new CancelledError())
    }
    this.busy.clear()
  }

  /** Terminate idle workers beyond `maxIdle` so an idle warm pool bounds its WASM memory footprint. */
  trimIdle(maxIdle: number) {
    const keep = Math.max(0, maxIdle)
    while (this.idle.length > keep) {
      this.idle.pop()?.terminate()
    }
  }

  dispose() {
    this.cancelAll()
    for (const w of this.idle) { w.terminate() }
    this.idle = []
  }

  private pump() {
    while (this.busy.size < this.limit) {
      const job = this.queue.shift()
      if (!job) { break }
      const worker = this.idle.pop() ?? this.spawn()
      this.busy.set(worker, job)
      worker.postMessage(job.msg)
    }
  }

  private spawn(): Worker {
    const worker = this.createWorker()
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.handleMessage(worker, e.data)
    worker.onerror = (e) => {
      e.preventDefault()
      this.handleCrash(worker, e.message || 'Worker crashed')
    }
    return worker
  }

  private handleMessage(worker: Worker, data: WorkerResponse) {
    const job = this.busy.get(worker)
    if (!job) { return }
    if (data.type === 'error' && data.oom) {
      this.handleCrash(worker, data.message)
      return
    }
    this.busy.delete(worker)
    if (data.type === 'done') {
      job.resolve(data)
    } else if (data.type === 'error') {
      job.reject(new Error(data.message))
    }
    if (this.idle.length + this.busy.size >= this.limit) {
      worker.terminate()
    } else {
      this.idle.push(worker)
    }
    this.pump()
  }

  // WARNING: WASM memory is unusable after an OOM, so replace the worker rather than reuse it.
  private handleCrash(worker: Worker, message: string) {
    const job = this.busy.get(worker)
    this.busy.delete(worker)
    worker.terminate()
    if (this.limit > 1) {
      this.limit -= 1
      this.onLimitChange?.(this.limit)
    }
    if (job) {
      if (job.retries < 2) {
        job.retries += 1
        this.queue.unshift(job)
      } else {
        job.reject(new Error(`Out of memory: ${message}`))
      }
    }
    this.pump()
  }
}

/** How long a warm pool may sit unused before its workers are terminated. */
export const DEFAULT_IDLE_MS = 60_000

/** Maximum idle workers kept alive between batches to bound resident WASM heaps. */
export const DEFAULT_MAX_WARM_WORKERS = 4

/** Options for {@link WarmWorkerPool}. */
export interface WarmWorkerPoolOptions {
  /** Idle time in milliseconds before an unused pool is disposed. */
  idleMs?: number
  /** Maximum idle workers kept warm between batches (excess idle workers are terminated on release). */
  maxWarmWorkers?: number
  /** Worker factory passed to each {@link WorkerPool} (injectable for tests). */
  createWorker?: () => Worker
  /** Worker count used when the requested setting is `0` (auto). */
  autoCount?: () => number
}

/**
 * Keeps one {@link WorkerPool} alive between batches so its workers (and their compiled WASM
 * codecs) are reused. The pool is keyed by the requested `workers` setting (`0` means auto):
 * reusing it preserves any out-of-memory shrinkage, a different setting replaces it, excess idle
 * workers are trimmed on release, and an unused pool is disposed after `idleMs`.
 */
export class WarmWorkerPool {
  private pool: WorkerPool | null = null
  private setting = 0
  private active = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly idleMs: number
  private readonly maxWarmWorkers: number
  private readonly createWorker: () => Worker
  private readonly autoCount: () => number

  constructor(options: WarmWorkerPoolOptions = {}) {
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.maxWarmWorkers = options.maxWarmWorkers ?? DEFAULT_MAX_WARM_WORKERS
    this.createWorker = options.createWorker ?? createProcessorWorker
    this.autoCount = options.autoCount ?? autoWorkerCount
  }

  /** The pool currently held, warm or in use. */
  get current(): WorkerPool | null {
    return this.pool
  }

  /** Take the pool for a batch, reusing the warm one when `requestedWorkers` matches it. */
  acquire(requestedWorkers: number): WorkerPool {
    this.clearTimer()
    if (!this.pool || this.setting !== requestedWorkers) {
      this.pool?.dispose()
      this.pool = new WorkerPool(requestedWorkers || this.autoCount(), this.createWorker)
      this.setting = requestedWorkers
    }
    this.active = true
    return this.pool
  }

  /**
   * Hand the pool back when a batch ends. It is kept warm until the idle timeout (trimmed to
   * `maxWarmWorkers`), or disposed immediately when `disposeNow` is set (e.g. after a
   * multi-threaded WASM batch whose fixed pthread/rayon pools shouldn't linger) or when
   * `currentRequestedWorkers` shows the setting changed while the batch ran.
   */
  release(currentRequestedWorkers?: number, disposeNow = false) {
    this.active = false
    const pool = this.pool
    if (!pool) { return }
    pool.onLimitChange = undefined
    if (disposeNow || (currentRequestedWorkers !== undefined && currentRequestedWorkers !== this.setting)) {
      this.dispose()
      return
    }
    pool.trimIdle(this.maxWarmWorkers)
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      if (!this.active) { this.dispose() }
    }, this.idleMs)
  }

  /** Drop an idle pool built for a different `workers` setting; a running batch keeps its pool until release. */
  onWorkersSettingChange(nextWorkers: number) {
    if (this.active || !this.pool || nextWorkers === this.setting) { return }
    this.dispose()
  }

  /** Terminate the pool's workers now and forget it. */
  dispose() {
    this.clearTimer()
    this.pool?.dispose()
    this.pool = null
    this.active = false
  }

  private clearTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
