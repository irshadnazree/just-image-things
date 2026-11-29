import {
  Button,
  ChipGroup,
  Field,
  Glass,
  Input,
  NumberField,
  Progress,
  SegmentedControl,
  Select,
  Slider,
  Spinner,
  Switch,
} from '@irshadnazree/just-things-ui'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { GeneratorRunner } from './app/generator'
import type { GenerateProgress, GenerateResult } from './app/generator'
import { CancelledError } from './app/pool'
import { triggerDownload } from './app/sinks'
import { INTEGER_FORMAT, onInteger } from './app/number-field'
import { Section } from './components/controls'
import { SettingsDock } from './components/SettingsDock'
import { SiteHeader } from './components/SiteHeader'
import { formatBytes, formatDelta, formatDuration } from './lib/format-bytes'
import { FORMAT_BY_ID } from './lib/formats'
import type { EncodableFormat } from './lib/formats'
import {
  COMPLEXITY_LEVELS,
  DIMENSION_PRESETS,
  MAX_DIMENSION,
  MIN_DIMENSION,
  complexityLabel,
  formatGeneratedFilename,
  parseTargetSize,
  randomSeed,
  validateDimensions,
} from './lib/generate'
import type { SizeUnit } from './lib/generate'

const FORMAT_ORDER: Array<EncodableFormat> = [
  'webp',
  'avif',
  'jpeg',
  'png',
  'jxl',
  'gif',
  'tiff',
  'bmp',
  'ico',
  'qoi',
]

const TARGET_PRESETS: Array<{ label: string; value: string; unit: SizeUnit }> = [
  { label: '100 KB', value: '100', unit: 'KB' },
  { label: '500 KB', value: '500', unit: 'KB' },
  { label: '1 MB', value: '1', unit: 'MB' },
  { label: '5 MB', value: '5', unit: 'MB' },
]

type StoredResult = Omit<GenerateResult, 'preview'>
type Zoom = 'fit' | 'actual'

const ZOOM_OPTIONS: Array<{ value: Zoom; label: string }> = [
  { value: 'fit', label: 'Fit' },
  { value: 'actual', label: '1:1' },
]
const FORMAT_OPTIONS = FORMAT_ORDER.map((id) => ({ value: id, label: FORMAT_BY_ID[id].label }))
const DIMENSION_OPTIONS = DIMENSION_PRESETS.map((p) => ({ value: p.label, label: p.label }))
const COMPLEXITY_OPTIONS = COMPLEXITY_LEVELS.map((l) => ({ value: l.value, label: l.label }))
const TARGET_OPTIONS = TARGET_PRESETS.map((p) => ({ value: p.label, label: p.label }))

function drawBitmap(canvas: HTMLCanvasElement | null, bitmap: ImageBitmap) {
  const ctx = canvas?.getContext('bitmaprenderer')
  if (ctx) {
    ctx.transferFromImageBitmap(bitmap)
  } else {
    bitmap.close()
  }
}

function statusBannerText(result: StoredResult): { tone: 'warn' | 'info'; text: string } | null {
  const formatLabel = FORMAT_BY_ID[result.format].label
  if (result.targetBytes === null) { return null }
  const targetLabel = formatBytes(result.targetBytes)
  const actualLabel = formatBytes(result.bytes.byteLength)
  if (result.status === 'too-large') {
    return {
      tone: 'warn',
      text: `Target ${targetLabel} is larger than the maximum achievable size for ${result.width}×${result.height} ${formatLabel} (${actualLabel}). Showing the closest achievable result.`,
    }
  }
  if (result.status === 'too-small') {
    return {
      tone: 'warn',
      text: `Target ${targetLabel} is smaller than the minimum achievable size for ${result.width}×${result.height} ${formatLabel} (${actualLabel}). Showing the closest achievable result.`,
    }
  }
  if (result.status === 'closest') {
    return {
      tone: 'warn',
      text: `Could not reach within ±10% of ${targetLabel} in ${result.attempts} attempts. Showing the closest result (${actualLabel}, ${formatDelta(result.targetBytes, result.bytes.byteLength)}).`,
    }
  }
  if (result.complexityAdjusted) {
    return {
      tone: 'info',
      text: `Adjusted complexity to ${result.complexity} (${complexityLabel(result.complexity).toLowerCase()}) to match the ${targetLabel} target.`,
    }
  }
  return null
}

export default function GeneratePage() {
  const runner = useMemo(() => new GeneratorRunner(), [])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const runIdRef = useRef(0)
  const targetHintId = useId()
  const [viewport, setViewport] = useState({ width: 0, height: 0 })

  const [width, setWidth] = useState(1280)
  const [height, setHeight] = useState(720)
  const [complexity, setComplexity] = useState(45)
  const [seed, setSeed] = useState(42)
  const [format, setFormat] = useState<EncodableFormat>('webp')
  const [lossless, setLossless] = useState(false)
  const [targetValue, setTargetValue] = useState('')
  const [targetUnit, setTargetUnit] = useState<SizeUnit>('KB')

  const [zoom, setZoom] = useState<Zoom>('fit')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<GenerateProgress | null>(null)
  const [result, setResult] = useState<StoredResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cancelled, setCancelled] = useState(false)

  const formatInfo = FORMAT_BY_ID[format]
  const effectiveLossless = formatInfo.losslessToggle && lossless
  const dimensionError = validateDimensions(width, height)
  const parsedTarget = parseTargetSize(targetValue, targetUnit)
  const canGenerate = dimensionError === null && parsedTarget.error === null

  useEffect(() => () => runner.dispose(), [runner])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) { return }
    const ro = new ResizeObserver(() => setViewport({ width: el.clientWidth, height: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const executeGenerate = useCallback(async () => {
    if (!canGenerate) { return }
    const runId = ++runIdRef.current
    setRunning(true)
    setCancelled(false)
    setError(null)
    setProgress(null)
    try {
      const output = await runner.run(
        {
          width,
          height,
          complexity,
          seed,
          format,
          lossless: effectiveLossless,
          targetBytes: parsedTarget.bytes,
        },
        (p) => {
          if (runId === runIdRef.current) { setProgress(p) }
        },
      )
      const { preview, ...stored } = output
      if (runId !== runIdRef.current) {
        preview.close()
        return
      }
      drawBitmap(canvasRef.current, preview)
      setResult(stored)
      setRunning(false)
      setProgress(null)
    } catch (error_) {
      if (runId !== runIdRef.current) { return }
      if (error_ instanceof CancelledError) {
        setRunning(false)
        setProgress(null)
        return
      }
      setError(error_ instanceof Error ? error_.message : String(error_))
      setRunning(false)
      setProgress(null)
    }
  }, [canGenerate, runner, width, height, complexity, seed, format, effectiveLossless, parsedTarget.bytes])

  useEffect(() => {
    if (!canGenerate) { return }
    const timer = setTimeout(() => void executeGenerate(), 300)
    return () => clearTimeout(timer)
  }, [canGenerate, executeGenerate])

  const handleCancel = () => {
    runIdRef.current += 1
    runner.cancel()
    setRunning(false)
    setProgress(null)
    setCancelled(true)
  }

  const filename = result
    ? formatGeneratedFilename(result.width, result.height, result.bytes.byteLength, FORMAT_BY_ID[result.format].ext)
    : null

  const handleDownload = () => {
    if (!result || !filename) { return }
    triggerDownload(new Blob([result.bytes], { type: FORMAT_BY_ID[result.format].mime }), filename)
  }

  const ready = result !== null && !error
  const updating = ready && running
  const banner = result ? statusBannerText(result) : null

  let stageSize: React.CSSProperties | undefined
  if (result && ready) {
    if (zoom === 'actual') {
      stageSize = { width: result.width, height: result.height }
    } else if (viewport.width > 0 && viewport.height > 0) {
      const scale = Math.min(viewport.width / result.width, viewport.height / result.height, 1)
      stageSize = { width: Math.max(1, Math.floor(result.width * scale)), height: Math.max(1, Math.floor(result.height * scale)) }
    }
  }

  const summaryParts = [
    `${width}×${height}`,
    formatInfo.label,
    effectiveLossless ? 'lossless' : null,
    parsedTarget.bytes ? `target ${formatBytes(parsedTarget.bytes)}` : complexityLabel(complexity),
  ].filter(Boolean).join(' · ')

  const activeDimension = DIMENSION_PRESETS.find((p) => p.width === width && p.height === height)?.label ?? ''
  const activeTarget = TARGET_PRESETS.find((p) => p.value === targetValue && p.unit === targetUnit)?.label ?? ''

  return (
    <div className="app">
      <SiteHeader current="/generate" badgeTitle="Images are generated with WebAssembly in your browser" />

      <SettingsDock open={settingsOpen} onOpenChange={setSettingsOpen} title="Generator settings">
        <Section title="Dimensions">
          <div className="inline-fields">
            <NumberField
              aria-label="Width"
              value={width}
              min={MIN_DIMENSION}
              max={MAX_DIMENSION}
              format={INTEGER_FORMAT}
              suffix="px"
              onValueChange={onInteger(setWidth)}
            />
            <span className="times" aria-hidden>×</span>
            <NumberField
              aria-label="Height"
              value={height}
              min={MIN_DIMENSION}
              max={MAX_DIMENSION}
              format={INTEGER_FORMAT}
              suffix="px"
              onValueChange={onInteger(setHeight)}
            />
          </div>
          <ChipGroup
            aria-label="Dimension presets"
            columns="wrap"
            size="sm"
            options={DIMENSION_OPTIONS}
            value={activeDimension}
            onValueChange={(label) => {
              const preset = DIMENSION_PRESETS.find((p) => p.label === label)
              if (!preset) { return }
              setWidth(preset.width)
              setHeight(preset.height)
            }}
          />
          {dimensionError ? (
            <p className="note error-text" role="alert">
              {dimensionError}
            </p>
          ) : (
            <p className="note jt-num">
              {((width * height) / 1_000_000).toFixed(2)} MP · up to {MAX_DIMENSION.toLocaleString()} px per side, 40 MP max
            </p>
          )}
        </Section>

        <Section title="Colour complexity">
          <Field description="Higher complexity adds colours and fine detail, increasing encoded size.">
            <Slider
              label="Complexity"
              value={complexity}
              min={0}
              max={100}
              formatValue={(v) => `${v} · ${complexityLabel(v)}`}
              onValueChange={setComplexity}
            />
          </Field>
          <ChipGroup
            aria-label="Complexity presets"
            columns="wrap"
            size="sm"
            options={COMPLEXITY_OPTIONS}
            value={complexity}
            onValueChange={setComplexity}
          />
          <Field label="Seed" description="Same seed and settings always produce the exact same pixels.">
            <div className="seed-row">
              <NumberField
                value={seed}
                min={0}
                max={2_147_483_647}
                format={INTEGER_FORMAT}
                onValueChange={onInteger(setSeed)}
              />
              <Button variant="secondary" size="sm" onClick={() => setSeed(randomSeed())}>
                Randomize
              </Button>
            </div>
          </Field>
        </Section>

        <Section title="Format">
          <ChipGroup aria-label="Output format" options={FORMAT_OPTIONS} value={format} onValueChange={setFormat} />
          {formatInfo.note && <p className="note">{formatInfo.note}</p>}
          {formatInfo.losslessToggle && <Switch label="Lossless" checked={lossless} onCheckedChange={setLossless} />}
        </Section>

        <Section title="Target file size">
          <div className="target-size-row">
            <Field label="Expected size (optional)" invalid={parsedTarget.error !== null}>
              <Input
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                placeholder="Default quality"
                aria-describedby={targetHintId}
                value={targetValue}
                onChange={(e) => setTargetValue(e.target.value)}
              />
            </Field>
            <Select
              aria-label="Target size unit"
              value={targetUnit}
              onChange={(e) => setTargetUnit(e.target.value as SizeUnit)}
            >
              <option value="KB">KB</option>
              <option value="MB">MB</option>
            </Select>
            {targetValue !== '' && (
              <Button size="sm" variant="ghost" onClick={() => setTargetValue('')}>
                Clear
              </Button>
            )}
          </div>
          {parsedTarget.error ? (
            <p id={targetHintId} className="note error-text" role="alert">
              {parsedTarget.error}
            </p>
          ) : (
            <p id={targetHintId} className="note">
              Leave empty for default quality. Searches quality and complexity to land within ±10%.
            </p>
          )}
          <ChipGroup
            aria-label="Target size presets"
            columns="wrap"
            size="sm"
            options={TARGET_OPTIONS}
            value={activeTarget}
            onValueChange={(label) => {
              const preset = TARGET_PRESETS.find((p) => p.label === label)
              if (!preset) { return }
              setTargetValue(preset.value)
              setTargetUnit(preset.unit)
            }}
          />
        </Section>
      </SettingsDock>

      <main className="main">
        <div className="preview generate-preview">
          <div className="preview-bar">
            <span className="preview-title">
              Generated image
              {filename && <span className="jt-muted"> · {filename}</span>}
            </span>
            {running && <Spinner label="Generating image" />}
            <span className="spacer" />
            <SegmentedControl size="sm" aria-label="Zoom" value={zoom} options={ZOOM_OPTIONS} onValueChange={setZoom} />
            <Button size="sm" variant="primary" disabled={!result || running} onClick={handleDownload}>
              Download
            </Button>
          </div>

          {banner && !running && (
            <div className={`stale-band generate-banner ${banner.tone === 'warn' ? 'is-warn' : ''}`} role="status">
              <span>{banner.text}</span>
            </div>
          )}

          <div ref={viewportRef} className={`preview-viewport zoom-${zoom} ${updating ? 'is-updating' : ''}`}>
            <div className={`preview-stage preview-stage-static ${ready ? 'checker' : ''}`} style={stageSize}>
              <canvas ref={canvasRef} className="preview-canvas preview-canvas-after" hidden={!ready} />
              {error && <div className="preview-message error-text">Failed to generate: {error}</div>}
              {!ready && !error && (
                <div className="preview-message jt-muted">
                  {running ? 'Generating image…' : cancelled ? 'Generation cancelled. Click Generate to run again.' : 'Adjust settings to generate an image.'}
                </div>
              )}
            </div>
          </div>

          <div className={`preview-stats jt-num ${updating ? 'is-updating' : ''}`}>
            {result ? (
              <>
                <span>
                  {result.width}×{result.height} · {FORMAT_BY_ID[result.format].label}
                  {result.lossless ? ' (lossless)' : result.quality !== null ? ` · q=${result.quality}` : ''}
                  {' · '}complexity {result.complexity}
                </span>
                <span>
                  <strong>{formatBytes(result.bytes.byteLength)}</strong>
                  {result.targetBytes !== null && (
                    <>
                      {' '}
                      <span className="jt-muted">/ target {formatBytes(result.targetBytes)}</span>{' '}
                      <span className={result.status === 'matched' ? 'good' : 'bad'}>
                        {formatDelta(result.targetBytes, result.bytes.byteLength)}
                      </span>
                    </>
                  )}
                </span>
                {result.targetBytes !== null && (
                  <span className="jt-muted">
                    {result.attempts} {result.attempts === 1 ? 'attempt' : 'attempts'}
                  </span>
                )}
                <span className="jt-muted">{formatDuration(result.ms)}</span>
              </>
            ) : (
              <span className="jt-muted">
                {running ? 'Working…' : canGenerate ? 'Ready to generate' : 'Fix settings to generate'}
              </span>
            )}
          </div>
        </div>
      </main>

      <Glass level="chrome" className="run-bar">
        {running ? (
          <>
            <Progress
              aria-label="Generating image"
              value={progress ? progress.attempt : null}
              max={progress?.maxAttempts ?? 1}
            />
            <div className="run-stats jt-num" role="status" aria-live="polite">
              {progress && parsedTarget.bytes !== null ? (
                <>
                  <span>
                    <strong>Attempt {progress.attempt}</strong> of {progress.maxAttempts} · {formatBytes(progress.size)}
                  </span>
                  <span className="jt-muted">
                    Target {formatBytes(parsedTarget.bytes)} · tuning {progress.phase}
                  </span>
                </>
              ) : (
                <>
                  <span>
                    Generating {width}×{height} {formatInfo.label}…
                  </span>
                  <span className="jt-muted">Running locally in a worker</span>
                </>
              )}
            </div>
            <Button className="run-button" onClick={handleCancel}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <div className="run-settings">
              <span className="run-settings-text">{summaryParts}</span>
              <Button size="sm" onClick={() => setSettingsOpen(true)}>
                Settings
              </Button>
            </div>
            {cancelled && <p className="notice">Generation cancelled.</p>}
            <Button
              className="run-button"
              variant="primary"
              disabled={!canGenerate}
              onClick={() => void executeGenerate()}
            >
              Generate {formatInfo.label}
            </Button>
          </>
        )}
      </Glass>
    </div>
  )
}
