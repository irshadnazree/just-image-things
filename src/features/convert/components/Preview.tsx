import { Button, Glass, Loader, SegmentedControl, Spinner } from '@irshadnazree/just-things-ui'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CONTINUOUS_DEBOUNCE_MS,
  PreviewRunner,
  canDecodeNativePreview,
  previewDiscreteKey,
  previewSourceKey,
  previewVisualKey,
} from '../preview'
import { useStore } from '../store'
import { rasterizeSvg } from '../svg'
import { FORMAT_BY_ID, INPUT_LABELS, formatFromName } from '../../../shared/lib/formats'
import type { InputFormat } from '../../../shared/lib/formats'
import { formatBytes, formatDelta, formatDuration } from '../../../shared/lib/format-bytes'
import type { PreviewResult } from '../../../engine/protocol'

type Meta = Omit<PreviewResult, 'before' | 'after' | 'type'>
type Zoom = 'fit' | 'actual'
type BeforeMeta = { id: number; width: number; height: number; inputFormat: InputFormat | null }

const ZOOM_OPTIONS: Array<{ value: Zoom; label: string }> = [
  { value: 'fit', label: 'Fit' },
  { value: 'actual', label: '1:1' },
]

const FADE_EXIT_MS = 280

function useFadePresence(visible: boolean, exitMs = FADE_EXIT_MS) {
  const [rendered, setRendered] = useState(visible)
  if (visible && !rendered) {
    setRendered(true)
  }
  useEffect(() => {
    if (visible || !rendered) { return }
    const timer = setTimeout(() => setRendered(false), exitMs)
    return () => clearTimeout(timer)
  }, [visible, rendered, exitMs])
  return { mounted: visible || rendered, leaving: !visible && rendered }
}

function draw(canvas: HTMLCanvasElement | null, bitmap: ImageBitmap) {
  const ctx = canvas?.getContext('bitmaprenderer')
  if (ctx) {
    ctx.transferFromImageBitmap(bitmap)
  } else {
    bitmap.close()
  }
}

export function Preview({ runner: externalRunner }: { runner?: PreviewRunner } = {}) {
  const item = useStore((s) => s.items.find((i) => i.id === s.selectedId) ?? null)
  const settings = useStore((s) => s.settings)
  const runner = useMemo(() => externalRunner ?? new PreviewRunner(), [externalRunner])
  const ownsRunner = runner !== externalRunner
  const beforeRef = useRef<HTMLCanvasElement>(null)
  const afterRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const [meta, setMeta] = useState<Meta | null>(null)
  const [shownId, setShownId] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<{ id: number; message: string } | null>(null)
  const [pos, setPos] = useState(50)
  const [zoom, setZoom] = useState<Zoom>('fit')
  const [collapsed, setCollapsed] = useState(false)
  const [beforeMeta, setBeforeMeta] = useState<BeforeMeta | null>(null)
  const beforeReadyIdRef = useRef<number | null>(null)
  const prevItemIdRef = useRef<number | undefined>(undefined)
  const prevCollapsedRef = useRef<boolean | undefined>(undefined)
  const prevDiscreteKeyRef = useRef<string | undefined>(undefined)
  const centeredScrollKeyRef = useRef<string | null>(null)

  useEffect(() => (ownsRunner ? () => runner.dispose() : undefined), [runner, ownsRunner])

  useLayoutEffect(() => {
    const el = viewportRef.current
    if (!el) { return }
    setViewport({ width: el.clientWidth, height: el.clientHeight })
    const ro = new ResizeObserver(() => setViewport({ width: el.clientWidth, height: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [collapsed])

  const toggleCollapsed = () => {
    if (!collapsed) {
      beforeReadyIdRef.current = null
      setBeforeMeta(null)
      setShownId(null)
      setLoading(false)
    }
    setCollapsed(!collapsed)
  }

  const visualKey = previewVisualKey(settings)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the visual settings on purpose
  const previewSettings = useMemo(() => settings, [visualKey])
  const discreteKey = previewDiscreteKey(previewSettings)

  const file = item?.file
  const itemId = item?.id

  useEffect(() => {
    if (!file || itemId === undefined || collapsed) { return }
    if (!canDecodeNativePreview(file.name)) { return }
    let stale = false
    const decodeNative = async () => {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image', colorSpaceConversion: 'default' })
        .catch(() => null)
      if (!bitmap) { return }
      if (stale || !beforeRef.current) {
        bitmap.close()
        return
      }
      const { width, height } = bitmap
      draw(beforeRef.current, bitmap)
      beforeReadyIdRef.current = itemId
      setBeforeMeta({ id: itemId, width, height, inputFormat: formatFromName(file.name) })
    }
    queueMicrotask(() => {
      if (!stale) { void decodeNative() }
    })
    return () => {
      stale = true
    }
  }, [file, itemId, collapsed])

  useEffect(() => {
    let stale = false
    if (!file || itemId === undefined || collapsed) {
      prevItemIdRef.current = itemId
      prevCollapsedRef.current = collapsed
      prevDiscreteKeyRef.current = discreteKey
      queueMicrotask(() => {
        if (!stale) { setLoading(false) }
      })
      return () => {
        stale = true
      }
    }
    const immediate =
      prevItemIdRef.current !== itemId || prevCollapsedRef.current !== collapsed || prevDiscreteKeyRef.current !== discreteKey
    const render = async () => {
      setLoading(true)
      setError(null)
      prevItemIdRef.current = itemId
      prevCollapsedRef.current = collapsed
      prevDiscreteKeyRef.current = discreteKey
      try {
        const isSvg = /\.svg$/i.test(file.name)
        const raster = isSvg ? await rasterizeSvg(file, previewSettings) : undefined
        if (stale) { return }
        const skipBefore = !isSvg && beforeReadyIdRef.current === itemId
        const sourceKey = isSvg ? undefined : previewSourceKey(itemId, file)
        const result = await runner.request({
          type: 'preview',
          id: itemId,
          file,
          name: file.name,
          settings: previewSettings,
          raster,
          skipBefore,
          sourceKey,
        })
        if (stale) {
          result?.before?.close()
          result?.after.close()
          return
        }
        if (!result) {
          setLoading(false)
          return
        }
        const { before, after, type: _type, ...rest } = result
        if (before) {
          if (!isSvg && beforeReadyIdRef.current === itemId) {
            before.close()
          } else {
            draw(beforeRef.current, before)
            beforeReadyIdRef.current = itemId
            setBeforeMeta({ id: itemId, width: rest.sourceWidth, height: rest.sourceHeight, inputFormat: rest.inputFormat })
          }
        }
        draw(afterRef.current, after)
        setMeta(rest)
        setShownId(itemId)
        setLoading(false)
      } catch (error_) {
        if (stale) { return }
        setError({ id: itemId, message: error_ instanceof Error ? error_.message : String(error_) })
        setShownId(null)
        setBeforeMeta(null)
        beforeReadyIdRef.current = null
        setLoading(false)
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    if (immediate) {
      queueMicrotask(() => {
        if (!stale) { void render() }
      })
    } else {
      timer = setTimeout(() => void render(), CONTINUOUS_DEBOUNCE_MS)
    }
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [file, itemId, previewSettings, discreteKey, runner, collapsed])

  const setFromPointer = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) { return }
    setPos(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)))
  }

  const activeError = error !== null && error.id === itemId ? error.message : null
  const isLoading = loading && !collapsed && item !== null
  const afterReady = shownId === itemId && beforeMeta?.id === itemId && meta !== null && !activeError
  const hasBefore = beforeMeta?.id === itemId && !activeError
  const stageVisible = afterReady || hasBefore

  // WARNING: canvases with a bitmaprenderer context ignore object-fit, so the stage is sized to the image here.
  const dims = afterReady
    ? { width: meta.width, height: meta.height }
    : hasBefore && beforeMeta
      ? { width: beforeMeta.width, height: beforeMeta.height }
      : null
  let stageSize: React.CSSProperties | undefined
  if (dims) {
    if (zoom === 'actual') {
      stageSize = { width: dims.width, height: dims.height }
    } else if (viewport.width > 0 && viewport.height > 0) {
      const scale = Math.min(viewport.width / dims.width, viewport.height / dims.height, 1)
      stageSize = { width: Math.floor(dims.width * scale), height: Math.floor(dims.height * scale) }
    }
  }
  const dimsWidth = dims?.width ?? 0
  const dimsHeight = dims?.height ?? 0
  const scrollCenterKey =
    zoom === 'actual' && stageVisible && dimsWidth > 0 && dimsHeight > 0 ? `${itemId ?? ''}:${zoom}` : null

  useLayoutEffect(() => {
    if (!scrollCenterKey) {
      if (zoom !== 'actual') { centeredScrollKeyRef.current = null }
      return
    }
    if (centeredScrollKeyRef.current === scrollCenterKey) { return }
    const el = viewportRef.current
    if (!el) { return }
    centeredScrollKeyRef.current = scrollCenterKey
    el.scrollLeft = Math.max(0, Math.floor((dimsWidth - el.clientWidth) / 2))
    el.scrollTop = Math.max(0, Math.floor((dimsHeight - el.clientHeight) / 2))
  }, [scrollCenterKey, zoom, dimsWidth, dimsHeight])

  const viewportVars =
    viewport.width > 0 && viewport.height > 0
      ? ({ '--preview-vp-w': `${viewport.width}px`, '--preview-vp-h': `${viewport.height}px` } as React.CSSProperties)
      : undefined
  const outLabel = meta ? FORMAT_BY_ID[meta.format].label : ''
  const updating = afterReady && isLoading
  const target = settings.format === 'original' ? null : FORMAT_BY_ID[settings.format].label
  const updatingLabel = target && target !== outLabel ? `Updating to ${target}…` : 'Updating…'
  const showSpinner = isLoading && !stageVisible
  const showOverlay = isLoading && stageVisible
  const spinner = useFadePresence(showSpinner)
  const overlay = useFadePresence(showOverlay)
  const overlayMounted = stageVisible && overlay.mounted

  return (
    <div className={`preview ${collapsed ? 'is-collapsed' : ''}`}>
      <div className="preview-bar">
        <span className="preview-title">
          Preview
          {item && <span className="jt-muted"> · {item.file.name}</span>}
        </span>
        <span className="spacer" />
        {!collapsed && (
          <SegmentedControl
            size="sm"
            aria-label="Zoom"
            value={zoom}
            options={ZOOM_OPTIONS}
            onValueChange={setZoom}
          />
        )}
        <Button size="sm" variant="ghost" onClick={toggleCollapsed} aria-expanded={!collapsed}>
          {collapsed ? 'Show' : 'Hide'}
        </Button>
      </div>

      {!collapsed && (
        <>
          <div className="preview-body">
            <div
              ref={viewportRef}
              className={`preview-viewport zoom-${zoom} ${updating ? 'is-updating' : ''}`}
              style={viewportVars}
            >
              <div
                key={itemId ?? 'empty'}
                ref={stageRef}
                className={`preview-stage ${stageVisible ? 'checker is-revealed' : 'is-pending'}`}
                style={stageSize}
                onPointerDown={(e) => {
                  if (!afterReady) { return }
                  e.currentTarget.setPointerCapture(e.pointerId)
                  setFromPointer(e.clientX)
                }}
                onPointerMove={(e) => {
                  if (afterReady && e.currentTarget.hasPointerCapture(e.pointerId)) { setFromPointer(e.clientX) }
                }}
              >
                <canvas ref={afterRef} className="preview-canvas preview-canvas-after" hidden={!afterReady} />
                <canvas
                  ref={beforeRef}
                  className="preview-canvas"
                  hidden={!stageVisible}
                  style={afterReady ? { clipPath: `inset(0 ${100 - pos}% 0 0)` } : undefined}
                />
                {afterReady && (
                  <div
                    className="compare-handle"
                    style={{ left: `${pos}%` }}
                    role="slider"
                    tabIndex={0}
                    aria-label="Compare original and output"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(pos)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowLeft') { setPos((p) => Math.max(0, p - 5)) }
                      if (e.key === 'ArrowRight') { setPos((p) => Math.min(100, p + 5)) }
                    }}
                  >
                    <span className="compare-knob" aria-hidden>⟷</span>
                  </div>
                )}
                {overlayMounted && (
                  <div className={`preview-loader-track ${overlay.leaving ? 'is-leaving' : ''}`}>
                    <Loader
                      variant="overlay"
                      size="fill"
                      label={overlay.leaving ? undefined : 'Rendering preview'}
                      className="preview-loader"
                    />
                  </div>
                )}
                {stageVisible && (
                  <>
                    <Glass level="overlay" render={<span />} className="corner corner-left">
                      Original
                    </Glass>
                    <Glass level="overlay" render={<span />} className="corner corner-right">
                      {afterReady ? (updating ? updatingLabel : outLabel) : target ? `Rendering ${target}…` : 'Rendering…'}
                    </Glass>
                  </>
                )}
              </div>
            </div>
            {spinner.mounted && (
              <div className={`preview-spinner ${spinner.leaving ? 'is-leaving' : ''}`}>
                <Spinner size="lg" label={spinner.leaving ? undefined : 'Rendering preview'} />
              </div>
            )}
            {activeError && <div className="preview-message error-text">Can’t preview: {activeError}</div>}
            {!item && <div className="preview-message jt-muted">Select an image to preview</div>}
          </div>
          <div className={`preview-stats jt-num ${updating ? 'is-updating' : ''}`}>
            {afterReady && item ? (
              <>
                <span>
                  <span className="jt-muted">Original </span>
                  {INPUT_LABELS[meta.inputFormat]} · {meta.sourceWidth}×{meta.sourceHeight} · {formatBytes(item.file.size)}
                </span>
                <span className="arrow" aria-hidden>→</span>
                {updating ? (
                  <span>
                    <span className="jt-muted">Output </span>
                    {target ?? 'new settings'} · rendering…
                  </span>
                ) : (
                  <>
                    <span>
                      <span className="jt-muted">Output </span>
                      {outLabel} · {meta.width}×{meta.height} · <strong>{formatBytes(meta.size)}</strong>{' '}
                      <span className={meta.size < item.file.size ? 'good' : 'bad'}>{formatDelta(item.file.size, meta.size)}</span>
                    </span>
                    <span className="jt-muted">{formatDuration(meta.ms)}</span>
                  </>
                )}
              </>
            ) : hasBefore && beforeMeta && item ? (
              <>
                <span>
                  <span className="jt-muted">Original </span>
                  {beforeMeta.inputFormat ? `${INPUT_LABELS[beforeMeta.inputFormat]} · ` : ''}
                  {beforeMeta.width}×{beforeMeta.height} · {formatBytes(item.file.size)}
                </span>
                <span className="arrow" aria-hidden>→</span>
                <span>
                  <span className="jt-muted">Output </span>
                  {target ?? 'new settings'} · rendering…
                </span>
              </>
            ) : (
              <span className="jt-muted">{item ? 'Rendering…' : ''}</span>
            )}
          </div>
        </>
      )}
    </div>
  )
}
