import { formatFromName } from '../../shared/lib/formats'
import type { EncodableFormat } from '../../shared/lib/formats'
import type { Settings } from '../../shared/lib/settings'
import type { PreviewRequest, PreviewResult, WorkerResponse } from '../../engine/protocol'
import { createProcessorWorker } from '../../engine/pool'

type Pending = { req: PreviewRequest; resolve: (r: PreviewResult | null) => void; reject: (e: Error) => void }

/** Debounce for continuous (slider/typing) setting changes; discrete clicks render immediately. */
export const CONTINUOUS_DEBOUNCE_MS = 100

/** Serialises the discrete, click-driven settings whose changes should re-render the preview immediately. */
export function previewDiscreteKey(settings: Settings): string {
  return JSON.stringify([
    settings.format,
    settings.lossless,
    settings.jpeg.progressive,
    settings.resize.mode,
    settings.resize.allowUpscale,
    settings.resize.method,
    settings.metadata,
  ])
}

/** Serialises every setting that affects the preview output (everything but output, workers and rename). */
export function previewVisualKey(settings: Settings): string {
  const { output: _output, workers: _workers, rename: _rename, ...visual } = settings
  return JSON.stringify(visual)
}

/** Stable identity for a queued source file, used by the preview worker's decode cache. */
export function previewSourceKey(itemId: number, file: File): string {
  return `${itemId}|${file.name}|${file.size}|${file.lastModified}`
}

const WASM_FIRST_FORMATS = new Set(['svg', 'heic', 'tiff', 'qoi'])

/** Whether the browser can paint this file natively (via createImageBitmap) before the worker replies. */
export function canDecodeNativePreview(fileName: string): boolean {
  const format = formatFromName(fileName)
  return format === null || !WASM_FIRST_FORMATS.has(format)
}

/**
 * A dedicated worker for live previews so they never queue behind a batch.
 * Only the newest request matters: anything superseded resolves to null.
 */
export class PreviewRunner {
  private worker: Worker | null = null
  private running: Pending | null = null
  private next: Pending | null = null
  private readonly createWorker: () => Worker

  constructor(createWorker: () => Worker = createProcessorWorker) {
    this.createWorker = createWorker
  }

  request(req: PreviewRequest): Promise<PreviewResult | null> {
    return new Promise((resolve, reject) => {
      this.next?.resolve(null)
      this.next = { req, resolve, reject }
      this.pump()
    })
  }

  /** Spawn the worker and pre-load the active codec while nothing is queued. */
  warmup(format: EncodableFormat | 'original', effortPng: number): void {
    const worker = this.ensureWorker()
    if (!this.running && !this.next) {
      const mtThreads = Math.max(2, Math.min(8, navigator.hardwareConcurrency || 4))
      worker.postMessage({ type: 'warmup', format, effortPng, mtThreads })
    }
  }

  /** Drop the worker's cached decoded sources and outputs. */
  clearCache(): void {
    this.worker?.postMessage({ type: 'clear-cache' })
  }

  dispose() {
    if (this.worker) {
      this.worker.onmessage = null
      this.worker.onerror = null
      this.worker.terminate()
    }
    this.worker = null
    this.running?.resolve(null)
    this.next?.resolve(null)
    this.running = this.next = null
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      const worker = this.createWorker()
      worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
        if (this.worker !== worker) {
          if (e.data.type === 'preview') {
            e.data.before?.close()
            e.data.after.close()
          }
          return
        }
        this.finish(e.data)
      }
      worker.onerror = (e) => {
        e.preventDefault()
        worker.terminate()
        if (this.worker !== worker) { return }
        this.worker = null
        this.finish({ type: 'error', id: -1, message: e.message || 'Preview worker crashed', oom: true })
      }
      this.worker = worker
    }
    return this.worker
  }

  private pump() {
    if (this.running || !this.next) { return }
    this.running = this.next
    this.next = null
    this.ensureWorker().postMessage(this.running.req)
  }

  private finish(data: WorkerResponse) {
    const job = this.running
    this.running = null
    if (job) {
      if (data.type === 'preview') {
        if (this.next) {
          data.before?.close()
          data.after.close()
          job.resolve(null)
        } else {
          job.resolve(data)
        }
      } else if (data.type === 'error') {
        job.reject(new Error(data.message))
      }
    } else if (data.type === 'preview') {
      data.before?.close()
      data.after.close()
    }
    this.pump()
  }
}
