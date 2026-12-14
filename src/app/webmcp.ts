/** WebMCP `ToolAnnotations` (draft spec). */
export interface WebMcpToolAnnotations {
  readOnlyHint?: boolean
  untrustedContentHint?: boolean
  consequentialHint?: boolean
  debugging?: boolean
}

/** A WebMCP tool. `execute` resolves to a plain JSON-serializable result. */
export interface WebMcpTool {
  name: string
  description: string
  inputSchema: object
  annotations?: WebMcpToolAnnotations
  execute(input: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>
}

/**
 * The parts of `ModelContext` this site uses. Older builds lack `signal` support and return
 * `void` from `registerTool`; pre-Chrome-148 builds unregister with `unregisterTool(name)`.
 */
export interface ModelContextLike {
  registerTool?(tool: WebMcpTool, options?: { signal?: AbortSignal }): unknown
  unregisterTool?(name: string): unknown
  waitForToolsUntil?(promise: Promise<unknown>): unknown
}

type ModelContextHost = { modelContext?: ModelContextLike } | undefined

/** `document.modelContext` (current draft), falling back to the legacy `navigator.modelContext`. */
export function getModelContext(
  doc: ModelContextHost = typeof document === 'undefined' ? undefined : (document as ModelContextHost),
  nav: ModelContextHost = typeof navigator === 'undefined' ? undefined : (navigator as ModelContextHost),
): ModelContextLike | null {
  try {
    return doc?.modelContext ?? nav?.modelContext ?? null
  } catch {
    return null
  }
}

const noop = () => {}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as PromiseLike<unknown>).then === 'function'
}

function tryUnregister(mc: ModelContextLike, name: string) {
  try {
    Promise.resolve(mc.unregisterTool?.(name)).catch(noop)
  } catch {
    noop()
  }
}

const owners = new WeakMap<ModelContextLike, Map<string, symbol>>()

function ownersFor(mc: ModelContextLike): Map<string, symbol> {
  let map = owners.get(mc)
  if (!map) {
    map = new Map()
    owners.set(mc, map)
  }
  return map
}

function releaseOwnership(mc: ModelContextLike, name: string, token: symbol) {
  const map = ownersFor(mc)
  if (map.get(name) !== token) { return }
  map.delete(name)
  tryUnregister(mc, name)
}

/**
 * Register tools with WebMCP and return a cleanup that unregisters them (aborting the
 * registration signal and, for older builds, calling `unregisterTool`). Never throws or
 * leaves an unhandled rejection: WebMCP is a draft API and must not break the page.
 */
export function registerWebMcpTools(tools: ReadonlyArray<WebMcpTool>, mc: ModelContextLike | null = getModelContext()): () => void {
  if (!mc || typeof mc.registerTool !== 'function' || !tools.length) { return noop }
  const controller = new AbortController()
  const toolOwners = ownersFor(mc)
  const registered: Array<{ name: string; token: symbol }> = []
  const pending: Array<Promise<unknown>> = []
  let disposed = false
  for (const tool of tools) {
    const token = Symbol(tool.name)
    const previous = toolOwners.get(tool.name)
    const disown = () => {
      if (toolOwners.get(tool.name) !== token) { return }
      if (previous) {
        toolOwners.set(tool.name, previous)
      } else {
        toolOwners.delete(tool.name)
      }
    }
    try {
      toolOwners.set(tool.name, token)
      const result = mc.registerTool(tool, { signal: controller.signal })
      if (isThenable(result)) {
        pending.push(
          Promise.resolve(result).then(
            () => {
              if (disposed) {
                releaseOwnership(mc, tool.name, token)
              } else {
                registered.push({ name: tool.name, token })
              }
            },
            disown,
          ),
        )
      } else {
        registered.push({ name: tool.name, token })
        pending.push(Promise.resolve())
      }
    } catch {
      disown()
      continue
    }
  }
  if (pending.length && typeof mc.waitForToolsUntil === 'function') {
    try {
      Promise.resolve(mc.waitForToolsUntil(Promise.all(pending).then(noop))).catch(noop)
    } catch {
      noop()
    }
  }
  return () => {
    if (disposed) { return }
    disposed = true
    for (const { name, token } of registered) {
      releaseOwnership(mc, name, token)
    }
    controller.abort()
  }
}
