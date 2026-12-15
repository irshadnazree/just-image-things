import { describe, expect, it } from 'vitest'
import { AsyncQueue, MemorySink, ZipSink } from '../sinks'

describe('AsyncQueue and ZipSink backpressure failure propagation', () => {
  it('rejects blocked and subsequent pushes when AsyncQueue fails', async () => {
    const queue = new AsyncQueue<number>()
    await queue.push(1)
    await queue.push(2)
    await queue.push(3)

    const blocked = queue.push(4)
    queue.fail(new Error('Disk full'))

    await expect(blocked).rejects.toThrow('Disk full')
    await expect(queue.push(5)).rejects.toThrow('Disk full')
  })

  it('unblocks ZipSink.write on createWritable rejection and mid-archive pipeTo failure', async () => {
    let rejectWritable: ((err: Error) => void) | null = null
    const pendingHandle = {
      createWritable: () =>
        new Promise<FileSystemWritableFileStream>((_resolve, reject) => {
          rejectWritable = reject
        }),
    } as unknown as FileSystemFileHandle

    const sink1 = ZipSink.fromHandle('frames.zip', pendingHandle)
    const writes = Array.from({ length: 6 }, (_, i) => sink1.write(`frame-${i}.png`, new Uint8Array([i, 1, 2, 3]).buffer))
    await Promise.resolve()
    ;(rejectWritable as ((err: Error) => void) | null)?.(new Error('Permission denied'))

    expect((await Promise.allSettled(writes)).some((r) => r.status === 'rejected')).toBe(true)
    await expect(sink1.write('late.png', new Uint8Array([9]).buffer)).rejects.toThrow('Permission denied')
    await expect(sink1.finish()).rejects.toThrow('Permission denied')

    const failingWritable = new WritableStream<Uint8Array>({
      write() {
        throw new Error('Quota exceeded')
      },
    }) as unknown as FileSystemWritableFileStream
    const sink2 = ZipSink.fromHandle('frames.zip', {
      createWritable: () => Promise.resolve(failingWritable),
    } as unknown as FileSystemFileHandle)

    await expect(async () => {
      for (let i = 0; i < 12; i++) {
        await sink2.write(`frame-${i}.png`, new Uint8Array(64).buffer)
      }
      await sink2.finish()
    }).rejects.toThrow(/Quota exceeded/)
  })
})

describe('MemorySink', () => {
  it('collects outputs in memory and clears them on abort', async () => {
    const sink = new MemorySink()
    expect(sink.kind).toBe('none')
    const a = new Uint8Array([1, 2, 3]).buffer
    const b = new Uint8Array([4]).buffer
    await expect(sink.write('dir/a.webp', a)).resolves.toEqual({ path: 'dir/a.webp', skipped: false })
    await sink.write('b.webp', b)
    await sink.finish()
    expect(sink.size).toBe(2)
    expect(sink.get('dir/a.webp')).toBe(a)
    expect(sink.get('missing.webp')).toBeUndefined()
    expect(sink.entries()).toEqual([
      { path: 'dir/a.webp', data: a },
      { path: 'b.webp', data: b },
    ])

    sink.abort()
    expect(sink.size).toBe(0)
    expect(sink.entries()).toEqual([])
  })
})
