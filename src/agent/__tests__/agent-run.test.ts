import { afterEach, describe, expect, it } from 'vitest'
import { addImages, clear, run } from '../agent-api'
import { useStore } from '../../features/convert/store'

const PNG = (name: string) => ({ data: 'AAAA', name, mime: 'image/png' })

afterEach(() => {
  clear()
})

describe('run() input validation', () => {
  it('leaves settings and the queue untouched when an inline image is malformed', async () => {
    const before = useStore.getState().settings
    const images = [PNG('a.png'), { data: 'AAAA', name: 'notes.txt', mime: 'text/plain' }]
    await expect(run('-f avif -q 40', { images })).rejects.toThrow(/Image 2/)
    expect(useStore.getState().settings).toBe(before)
    expect(useStore.getState().items).toHaveLength(0)
  })

  it('leaves settings and the queue untouched when the flags are invalid', async () => {
    const before = useStore.getState().settings
    await expect(run('--quality 500', { images: [PNG('a.png')] })).rejects.toThrow()
    expect(useStore.getState().settings).toBe(before)
    expect(useStore.getState().items).toHaveLength(0)
  })
})

describe('store.start() with an aborted signal', () => {
  it('aborts the new sink and never starts the batch', async () => {
    addImages([PNG('a.png')])
    const controller = new AbortController()
    controller.abort()
    await expect(useStore.getState().start({ save: 'zip', signal: controller.signal })).resolves.toBeNull()
    expect(useStore.getState().running).toBe(false)
    expect(useStore.getState().stats).toBeNull()
    expect(useStore.getState().items.map((i) => i.status)).toEqual(['idle'])
  })
})
