import { describe, expect, it } from 'vitest'
import { clear, syncWebMcpForRoute, webMcpToolsForPath } from '../agent-api'
import { useStore } from '../../features/convert/store'
import { getModelContext, registerWebMcpTools } from '../webmcp'
import type { ModelContextLike, WebMcpTool } from '../webmcp'

type Registration = { tool: WebMcpTool; signal?: AbortSignal }

function fakeContext(opts: { legacy?: boolean; result?: () => unknown; waitForToolsUntil?: boolean } = {}) {
  const registrations: Array<Registration> = []
  const active = new Set<string>()
  const unregistered: Array<string> = []
  const waited: Array<Promise<unknown>> = []
  const mc: ModelContextLike = {
    registerTool(tool, options) {
      if (active.has(tool.name)) { throw new Error(`Duplicate tool ${tool.name}`) }
      registrations.push({ tool, signal: options?.signal })
      active.add(tool.name)
      options?.signal?.addEventListener('abort', () => active.delete(tool.name), { once: true })
      return opts.result ? opts.result() : Promise.resolve(undefined)
    },
  }
  if (opts.legacy) {
    mc.unregisterTool = (name) => {
      unregistered.push(name)
      active.delete(name)
    }
  }
  if (opts.waitForToolsUntil) {
    mc.waitForToolsUntil = (promise) => {
      waited.push(promise)
    }
  }
  return { mc, registrations, active, unregistered, waited }
}

const tool = (name: string): WebMcpTool => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: {} },
  execute: async () => name,
})

const settled = (ctx: { waited: Array<Promise<unknown>> }) => Promise.all(ctx.waited)

const names = (pathname: string) => webMcpToolsForPath(pathname).map((t) => t.name)

describe('getModelContext', () => {
  it('prefers document.modelContext over the legacy navigator.modelContext', () => {
    const doc = fakeContext().mc
    const nav = fakeContext().mc
    expect(getModelContext({ modelContext: doc }, { modelContext: nav })).toBe(doc)
  })

  it('falls back to navigator.modelContext', () => {
    const nav = fakeContext().mc
    expect(getModelContext({}, { modelContext: nav })).toBe(nav)
    expect(getModelContext(undefined, { modelContext: nav })).toBe(nav)
  })

  it('returns null without WebMCP', () => {
    expect(getModelContext({}, {})).toBeNull()
    expect(getModelContext(undefined, undefined)).toBeNull()
  })
})

describe('registerWebMcpTools', () => {
  it('registers with an AbortSignal and aborts it on cleanup', () => {
    const ctx = fakeContext()
    const cleanup = registerWebMcpTools([tool('a'), tool('b')], ctx.mc)
    expect([...ctx.active]).toEqual(['a', 'b'])
    expect(ctx.registrations.every((r) => r.signal && !r.signal.aborted)).toBe(true)
    cleanup()
    expect(ctx.active.size).toBe(0)
    expect(ctx.registrations.every((r) => r.signal?.aborted)).toBe(true)
  })

  it('also calls the legacy unregisterTool when it exists', async () => {
    const syncCtx = fakeContext({ legacy: true, result: () => undefined })
    const syncCleanup = registerWebMcpTools([tool('a')], syncCtx.mc)
    syncCleanup()
    syncCleanup()
    expect(syncCtx.unregistered).toEqual(['a'])

    const rejectedCtx = fakeContext({ legacy: true, result: () => Promise.reject(new Error('duplicate')) })
    const rejectedCleanup = registerWebMcpTools([tool('b')], rejectedCtx.mc)
    await Promise.resolve()
    rejectedCleanup()
    await Promise.resolve()
    expect(rejectedCtx.unregistered).toEqual([])
  })

  it('hands the settled registrations to waitForToolsUntil', async () => {
    const ctx = fakeContext({ waitForToolsUntil: true })
    registerWebMcpTools([tool('a')], ctx.mc)
    expect(ctx.waited).toHaveLength(1)
    await expect(ctx.waited[0]).resolves.toBeUndefined()
  })

  it('survives registerTool throwing or rejecting', async () => {
    const throwing: ModelContextLike = {
      registerTool() {
        throw new Error('draft API changed')
      },
      waitForToolsUntil() {
        throw new Error('nope')
      },
    }
    expect(() => registerWebMcpTools([tool('a')], throwing)()).not.toThrow()

    const rejecting = fakeContext({ result: () => Promise.reject(new Error('rejected')), legacy: true, waitForToolsUntil: true })
    rejecting.mc.unregisterTool = () => {
      throw new Error('gone')
    }
    const cleanup = registerWebMcpTools([tool('a')], rejecting.mc)
    await expect(rejecting.waited[0]).resolves.toBeUndefined()
    expect(() => cleanup()).not.toThrow()

    const voidReturn = fakeContext({ result: () => undefined })
    expect(() => registerWebMcpTools([tool('a')], voidReturn.mc)()).not.toThrow()
  })

  it('keeps the second StrictMode mount active when the first async registration settles after cleanup', async () => {
    const ctx = fakeContext({ legacy: true, waitForToolsUntil: true })
    registerWebMcpTools([tool('a'), tool('b')], ctx.mc)()
    const cleanup = registerWebMcpTools([tool('a'), tool('b')], ctx.mc)
    await settled(ctx)
    expect([...ctx.active]).toEqual(['a', 'b'])
    expect(ctx.unregistered).toEqual([])
    cleanup()
    expect(ctx.active.size).toBe(0)
    expect(ctx.unregistered).toEqual(['a', 'b'])
  })

  it('keeps the newer registration when the stale one settles last', async () => {
    const deferred: Array<() => void> = []
    const ctx = fakeContext({
      legacy: true,
      waitForToolsUntil: true,
      result: () =>
        new Promise<void>((resolve) => {
          deferred.push(resolve)
        }),
    })
    registerWebMcpTools([tool('a')], ctx.mc)()
    const cleanup = registerWebMcpTools([tool('a')], ctx.mc)
    deferred[1]()
    await ctx.waited[1]
    deferred[0]()
    await ctx.waited[0]
    expect([...ctx.active]).toEqual(['a'])
    expect(ctx.unregistered).toEqual([])
    cleanup()
    expect(ctx.unregistered).toEqual(['a'])
  })

  it('still unregisters a disposed registration that settles late when nothing replaced it', async () => {
    const deferred: Array<() => void> = []
    const ctx = fakeContext({
      legacy: true,
      waitForToolsUntil: true,
      result: () =>
        new Promise<void>((resolve) => {
          deferred.push(resolve)
        }),
    })
    registerWebMcpTools([tool('a')], ctx.mc)()
    deferred[0]()
    await settled(ctx)
    expect(ctx.unregistered).toEqual(['a'])
  })

  it('is a no-op without WebMCP or tools', () => {
    expect(() => registerWebMcpTools([tool('a')], null)()).not.toThrow()
    expect(() => registerWebMcpTools([tool('a')], {})()).not.toThrow()
    const ctx = fakeContext()
    registerWebMcpTools([], ctx.mc)()
    expect(ctx.registrations).toHaveLength(0)
  })
})

describe('route-scoped WebMCP tools', () => {
  it('maps each route to its own tools', () => {
    expect(names('/')).toEqual(['convert_images', 'list_queued_images'])
    expect(names('/index.html')).toEqual(['convert_images', 'list_queued_images'])
    expect(names('/generate')).toEqual(['generate_test_image'])
    expect(names('/video-frames/')).toEqual(['extract_video_frames'])
    expect(names('/404')).toEqual([])
    expect(names('/generate/extra')).toEqual([])
  })

  it('marks read-only tools with readOnlyHint', () => {
    const hints = Object.fromEntries(
      ['/', '/generate', '/video-frames'].flatMap((p) => webMcpToolsForPath(p).map((t) => [t.name, t.annotations?.readOnlyHint])),
    )
    expect(hints).toEqual({
      convert_images: false,
      list_queued_images: true,
      generate_test_image: false,
      extract_video_frames: false,
    })
  })

  it('swaps tools cleanly when navigating between routes', async () => {
    const ctx = fakeContext({ legacy: true, result: () => undefined })
    const cleanupHome = syncWebMcpForRoute('/', ctx.mc)
    expect([...ctx.active]).toEqual(['convert_images', 'list_queued_images'])

    cleanupHome()
    const cleanupGenerate = syncWebMcpForRoute('/generate', ctx.mc)
    expect([...ctx.active]).toEqual(['generate_test_image'])

    const cleanupVideo = syncWebMcpForRoute('/video-frames', ctx.mc)
    expect([...ctx.active]).toEqual(['extract_video_frames'])
    cleanupGenerate()
    expect([...ctx.active]).toEqual(['extract_video_frames'])

    cleanupVideo()
    const cleanupMissing = syncWebMcpForRoute('/404', ctx.mc)
    expect(ctx.active.size).toBe(0)
    cleanupMissing()

    await Promise.resolve()
    expect(ctx.unregistered).toEqual(['convert_images', 'list_queued_images', 'generate_test_image', 'extract_video_frames'])
  })

  it('keeps route tools after a StrictMode double mount with async legacy registration', async () => {
    const ctx = fakeContext({ legacy: true, waitForToolsUntil: true })
    syncWebMcpForRoute('/', ctx.mc)()
    const cleanup = syncWebMcpForRoute('/', ctx.mc)
    await settled(ctx)
    expect([...ctx.active]).toEqual(['convert_images', 'list_queued_images'])
    expect(ctx.unregistered).toEqual([])
    cleanup()
    expect(ctx.active.size).toBe(0)
  })

  it('re-registers after a StrictMode-style cleanup and re-run', () => {
    const ctx = fakeContext()
    syncWebMcpForRoute('/', ctx.mc)()
    const cleanup = syncWebMcpForRoute('/', ctx.mc)
    expect([...ctx.active]).toEqual(['convert_images', 'list_queued_images'])
    cleanup()
    expect(ctx.active.size).toBe(0)
  })

  it('validates tool input before doing any work and returns object shape for list_queued_images', async () => {
    const listTool = webMcpToolsForPath('/').find((t) => t.name === 'list_queued_images')
    await expect(listTool?.execute({})).resolves.toEqual({ files: [] })
    const generate = webMcpToolsForPath('/generate')[0]
    await expect(generate.execute({ width: 0 })).rejects.toThrow(/between 1 and 8,192/)
    await expect(generate.execute({ format: 'original' })).rejects.toThrow(/cannot be generated/)
    await expect(generate.execute({ format: 'heic' })).rejects.toThrow(/Unknown format/)
    const video = webMcpToolsForPath('/video-frames')[0]
    await expect(video.execute({ mode: 'everything' })).rejects.toThrow(/mode must be one of/)
    await expect(video.execute({ fps: 500 })).rejects.toThrow(/fps must be between 1 and 120/)
    await expect(video.execute({})).rejects.toThrow(/input#jit-video-file/)
  })
})

describe('clear', () => {
  it('throws instead of silently ignoring the call while a run is active', () => {
    useStore.setState({ running: true })
    try {
      expect(() => clear()).toThrow(/run is already in progress/)
    } finally {
      useStore.setState({ running: false })
    }
    expect(() => clear()).not.toThrow()
  })
})
