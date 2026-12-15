import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
  Button,
  ChipGroup,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTitle,
  Field,
  Input,
  NumberField,
  SegmentedControl,
  Select,
  Slider,
  Surface,
  Switch,
  Tooltip,
} from '@irshadnazree/just-things-ui'
import { useMemo, useRef, useState } from 'react'
import { useStore } from '../store'
import { autoWorkerCount } from '../../../engine/pool'
import { supportsFolderOutput } from '../../../shared/lib/sinks'
import { INTEGER_FORMAT, onInteger } from '../../../shared/components/number-field'
import { useIsPhone } from '../../../shared/components/use-media-query'
import { FORMAT_BY_ID } from '../../../shared/lib/formats'
import type { EncodableFormat, LossyFormat } from '../../../shared/lib/formats'
import { NAME_TOKENS, renderName } from '../../../shared/lib/naming'
import { BUILTIN_PRESETS, EFFORT_RANGE, ICO_SIZES } from '../../../shared/lib/settings'
import type { ResizeMode, Settings } from '../../../shared/lib/settings'
import { Section } from '../../../shared/components/controls'

const LOSSY: Array<LossyFormat> = ['jpeg', 'webp', 'avif', 'jxl']
const FORMAT_ORDER: Array<EncodableFormat | 'original'> = ['webp', 'avif', 'jpeg', 'png', 'jxl', 'gif', 'tiff', 'bmp', 'ico', 'qoi', 'original']
const TOKEN_SEPARATOR = /[-_.\s]/
const isLossy = (f: Settings['format']): f is LossyFormat => (LOSSY as Array<string>).includes(f)
const hasEffort = (f: Settings['format']): f is keyof Settings['effort'] => f in EFFORT_RANGE
const FORMAT_OPTIONS = FORMAT_ORDER.map((id) =>
  id === 'original'
    ? { value: id, label: 'Same as input', span: 2 as const }
    : { value: id, label: FORMAT_BY_ID[id].label },
)
const ICO_SIZE_OPTIONS = ICO_SIZES.map((size) => ({ value: size, label: String(size) }))

const useRunLocksControls = () => useStore((st) => st.running)

function SavePresetDialog({
  open,
  onOpenChange,
  onSave,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSave: (name: string) => void
}) {
  const [name, setName] = useState('')
  const trimmed = name.trim()
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) { setName('') }
      }}
    >
      <DialogContent>
        <DialogTitle>Save preset</DialogTitle>
        <form
          className="dialog-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!trimmed) { return }
            onSave(trimmed)
            onOpenChange(false)
            setName('')
          }}
        >
          <DialogBody>
            <Field label="Name" description="Saves the current settings on this device.">
              <Input value={name} placeholder="Blog images" onChange={(e) => setName(e.target.value)} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
            <Button type="submit" variant="primary" disabled={!trimmed}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PresetBar() {
  const presets = useStore((s) => s.presets)
  const applyPreset = useStore((s) => s.applyPreset)
  const savePreset = useStore((s) => s.savePreset)
  const deletePreset = useStore((s) => s.deletePreset)
  const [value, setValue] = useState('')
  const [naming, setNaming] = useState(false)
  const all = [...BUILTIN_PRESETS, ...presets]
  const selected = all.find((p) => p.id === value)

  return (
    <div className="preset-bar">
      <Select
        className="preset-select"
        aria-label="Presets"
        placeholder="Presets…"
        value={value || null}
        items={[
          { type: 'group', label: 'Built-in', items: BUILTIN_PRESETS.map((p) => ({ value: p.id, label: p.name })) },
          ...(presets.length > 0
            ? [{ type: 'group' as const, label: 'Yours', items: presets.map((p) => ({ value: p.id, label: p.name })) }]
            : []),
        ]}
        onValueChange={(id) => {
          setValue(id ?? '')
          const preset = all.find((p) => p.id === id)
          if (preset) { applyPreset(preset) }
        }}
      />
      {selected && !selected.builtin ? (
        <Button
          variant="ghost"
          onClick={() => {
            deletePreset(selected.id)
            setValue('')
          }}
        >
          Delete preset
        </Button>
      ) : (
        <Button variant="ghost" onClick={() => setNaming(true)}>
          Save preset
        </Button>
      )}
      <SavePresetDialog open={naming} onOpenChange={setNaming} onSave={savePreset} />
    </div>
  )
}

function FormatSection() {
  const s = useStore((st) => st.settings)
  const update = useStore((st) => st.update)
  const f = s.format
  const info = f === 'original' ? null : FORMAT_BY_ID[f]
  const lossless = (f === 'webp' || f === 'avif' || f === 'jxl') && s.lossless[f]
  const locked = useRunLocksControls()

  return (
    <Section title="Format">
      <ChipGroup
        aria-label="Output format"
        options={FORMAT_OPTIONS}
        value={f}
        disabled={locked}
        onValueChange={(id) => update((d) => void (d.format = id))}
      />
      {f === 'original' && <p className="note">Each file keeps its format. HEIC becomes JPEG and SVG becomes PNG.</p>}
      {info?.note && <p className="note">{info.note}</p>}

      {f === 'original' &&
        LOSSY.map((lf) => (
          <Slider
            key={lf}
            label={`${FORMAT_BY_ID[lf].label} quality`}
            value={s.quality[lf]}
            min={1}
            max={100}
            disabled={locked}
            onValueChange={(v) => update((d) => void (d.quality[lf] = v))}
          />
        ))}

      {(f === 'webp' || f === 'avif' || f === 'jxl') && (
        <Switch
          label="Lossless"
          checked={s.lossless[f]}
          disabled={locked}
          onCheckedChange={(v) => update((d) => void (d.lossless[f] = v))}
        />
      )}
      {isLossy(f) && !lossless && (
        <Slider
          label="Quality"
          value={s.quality[f]}
          min={1}
          max={100}
          disabled={locked}
          onValueChange={(v) => update((d) => void (d.quality[f] = v))}
        />
      )}
      {hasEffort(f) && (
        <Field description={EFFORT_RANGE[f].hint}>
          <Slider
            label={f === 'png' ? 'Optimisation' : 'Effort'}
            value={s.effort[f]}
            min={EFFORT_RANGE[f].min}
            max={EFFORT_RANGE[f].max}
            disabled={locked}
            onValueChange={(v) => update((d) => void (d.effort[f] = v))}
          />
        </Field>
      )}
      {f === 'jpeg' && (
        <>
          <Switch
            label="Progressive"
            checked={s.jpeg.progressive}
            disabled={locked}
            onCheckedChange={(v) => update((d) => void (d.jpeg.progressive = v))}
          />
          <label className="jt-field">
            <span className="jt-field__label">Fill for transparent areas</span>
            <input
              type="color"
              value={s.jpeg.background}
              onChange={(e) => update((d) => void (d.jpeg.background = e.target.value))}
            />
          </label>
        </>
      )}
      {(f === 'png' || f === 'gif') && (
        <Field label="Colours" description={f === 'png' ? 'Fewer colours = much smaller files, like pngquant' : undefined}>
          <Select
            value={String(f === 'png' ? s.png.colors : s.gif.colors)}
            items={[
              ...(f === 'png' ? [{ value: '0', label: 'All (lossless)' }] : []),
              ...[256, 128, 64, 32, 16, 8].map(String),
            ]}
            onValueChange={(v) => {
              if (v === null) { return }
              update((d) => {
                if (f === 'png') {
                  d.png.colors = Number(v)
                } else {
                  d.gif.colors = Number(v)
                }
              })
            }}
          />
        </Field>
      )}
      {f === 'ico' && (
        <Field label="Icon sizes">
          <ChipGroup
            mode="multiple"
            columns="wrap"
            size="sm"
            options={ICO_SIZE_OPTIONS}
            value={s.ico.sizes}
            disabled={locked}
            onValueChange={(sizes) =>
              update((d) => {
                if (sizes.length) { d.ico.sizes = [...sizes].sort((a, b) => a - b) }
              })
            }
          />
        </Field>
      )}
    </Section>
  )
}

const RESIZE_MODES: Array<{ value: ResizeMode; label: string }> = [
  { value: 'none', label: 'Keep original size' },
  { value: 'longEdge', label: 'Longest edge' },
  { value: 'maxWidth', label: 'Max width' },
  { value: 'maxHeight', label: 'Max height' },
  { value: 'fit', label: 'Fit inside box' },
  { value: 'percent', label: 'Scale by percent' },
]

function ResizeSection() {
  const r = useStore((st) => st.settings.resize)
  const isIco = useStore((st) => st.settings.format === 'ico')
  const update = useStore((st) => st.update)
  const locked = useRunLocksControls()
  const set = <K extends keyof Settings['resize']>(key: K, v: Settings['resize'][K]) =>
    update((d) => void (d.resize[key] = v))

  return (
    <Section title="Resize">
      {isIco ? (
        <p className="note">Icons are sized by the icon sizes above.</p>
      ) : (
        <>
          <Select<ResizeMode>
            aria-label="Resize mode"
            value={r.mode}
            items={RESIZE_MODES.map((m) => ({ value: m.value, label: m.label }))}
            onValueChange={(v) => v && set('mode', v)}
          />
          {r.mode !== 'none' && (
            <div className="inline-fields">
              {r.mode === 'longEdge' && (
                <NumberField
                  aria-label="Longest edge"
                  value={r.longEdge}
                  min={1}
                  max={100_000}
                  format={INTEGER_FORMAT}
                  suffix="px"
                  disabled={locked}
                  onValueChange={onInteger((v) => set('longEdge', v))}
                />
              )}
              {(r.mode === 'maxWidth' || r.mode === 'fit') && (
                <NumberField
                  aria-label="Width"
                  value={r.width}
                  min={1}
                  max={100_000}
                  format={INTEGER_FORMAT}
                  suffix="px wide"
                  disabled={locked}
                  onValueChange={onInteger((v) => set('width', v))}
                />
              )}
              {r.mode === 'fit' && <span className="times">×</span>}
              {(r.mode === 'maxHeight' || r.mode === 'fit') && (
                <NumberField
                  aria-label="Height"
                  value={r.height}
                  min={1}
                  max={100_000}
                  format={INTEGER_FORMAT}
                  suffix="px tall"
                  disabled={locked}
                  onValueChange={onInteger((v) => set('height', v))}
                />
              )}
              {r.mode === 'percent' && (
                <NumberField
                  aria-label="Percent"
                  value={r.percent}
                  min={1}
                  max={1000}
                  format={INTEGER_FORMAT}
                  suffix="%"
                  disabled={locked}
                  onValueChange={onInteger((v) => set('percent', v))}
                />
              )}
            </div>
          )}
          {r.mode !== 'none' && r.mode !== 'percent' && (
            <Switch
              label="Allow upscaling"
              description="Off: smaller images are left alone"
              checked={r.allowUpscale}
              disabled={locked}
              onCheckedChange={(v) => set('allowUpscale', v)}
            />
          )}
          {r.mode !== 'none' && (
            <Field label="Filter">
              <Select<Settings['resize']['method']>
                value={r.method}
                items={[
                  { value: 'lanczos3', label: 'Lanczos (sharp)' },
                  { value: 'mitchell', label: 'Mitchell (balanced)' },
                  { value: 'catrom', label: 'Catmull-Rom' },
                  { value: 'triangle', label: 'Bilinear (soft)' },
                ]}
                onValueChange={(v) => v && set('method', v)}
              />
            </Field>
          )}
        </>
      )}
    </Section>
  )
}

const EXAMPLE_DATE = new Date()

function RenameSection() {
  const rename = useStore((st) => st.settings.rename)
  const format = useStore((st) => st.settings.format)
  const sample = useStore((st) => st.items.find((i) => i.id === st.selectedId) ?? st.items[0])
  const update = useStore((st) => st.update)
  const locked = useRunLocksControls()
  const inputRef = useRef<HTMLInputElement>(null)

  const example = useMemo(() => {
    const original = sample?.file.name ?? 'IMG_0042.HEIC'
    const ext = format === 'original' ? (original.split('.').at(-1) ?? '').toLowerCase() : FORMAT_BY_ID[format].ext
    const name = renderName(rename.template, {
      original,
      n: rename.startAt,
      width: 2048,
      height: 1536,
      format: ext,
      date: EXAMPLE_DATE,
    })
    return { original, result: `${name}.${ext}` }
  }, [sample, rename, format])

  const insert = (token: string) => {
    const el = inputRef.current
    const t = rename.template
    const start = el?.selectionStart ?? t.length
    const end = el?.selectionEnd ?? t.length
    const before = t.slice(0, start)
    const after = t.slice(end)
    const lead = before && !TOKEN_SEPARATOR.test(before.at(-1) ?? '') ? '-' : ''
    const trail = after && !TOKEN_SEPARATOR.test(after[0] ?? '') ? '-' : ''
    const piece = lead + token + trail
    const caret = start + lead.length + token.length
    update((d) => void (d.rename.template = before + piece + after))
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(caret, caret)
    })
  }

  return (
    <Section title="Rename">
      <Input
        ref={inputRef}
        aria-label="Name template"
        value={rename.template}
        spellCheck={false}
        onChange={(e) => update((d) => void (d.rename.template = e.target.value))}
      />
      <div className="chip-row">
        {NAME_TOKENS.map((t) => (
          <Tooltip key={t.token} content={t.label}>
            <Button size="sm" onClick={() => insert(t.token)}>
              <code>{t.token}</code>
            </Button>
          </Tooltip>
        ))}
      </div>
      {/\{n(:\d+)?\}/.test(rename.template) && (
        <Field label="Start at">
          <NumberField
            value={rename.startAt}
            min={0}
            max={100_000}
            format={INTEGER_FORMAT}
            disabled={locked}
            onValueChange={onInteger((v) => update((d) => void (d.rename.startAt = v)))}
          />
        </Field>
      )}
      <p className="example">
        <code className="jt-muted">{example.original}</code>
        <span aria-hidden> → </span>
        <code>{example.result}</code>
      </p>
    </Section>
  )
}

function MetadataSection() {
  const m = useStore((st) => st.settings.metadata)
  const update = useStore((st) => st.update)
  const locked = useRunLocksControls()
  return (
    <Section title="Metadata" level={3}>
      <SegmentedControl
        aria-label="Metadata"
        disabled={locked}
        value={m.keepExif ? 'keep' : 'strip'}
        options={[
          { value: 'strip', label: 'Strip all' },
          { value: 'keep', label: 'Keep EXIF' },
        ]}
        onValueChange={(v) => update((d) => void (d.metadata.keepExif = v === 'keep'))}
      />
      {m.keepExif ? (
        <>
          <p className="note">Only works for JPEG to JPEG. Other outputs are always stripped.</p>
          <Switch
            label="Remove location (GPS)"
            checked={m.stripGps}
            disabled={locked}
            onCheckedChange={(v) => update((d) => void (d.metadata.stripGps = v))}
          />
        </>
      ) : (
        <p className="note">Camera details, location and other metadata are removed.</p>
      )}
    </Section>
  )
}

/** Where files go. Wide screens show it beside the run button; phones show it in the settings sheet. */
export function DestinationPicker() {
  const o = useStore((st) => st.settings.output)
  const count = useStore((st) => st.items.length)
  const folder = useStore((st) => st.outputFolder)
  const chooseFolder = useStore((st) => st.chooseFolder)
  const update = useStore((st) => st.update)
  const locked = useRunLocksControls()
  const set = (v: Settings['output']['destination']) => update((d) => void (d.output.destination = v))

  return (
    <div className="destination">
      <span className="destination-label">Save to</span>
      <SegmentedControl
        aria-label="Save to"
        disabled={locked}
        value={o.destination}
        options={[
          {
            value: 'folder',
            label: 'Folder',
            disabled: !supportsFolderOutput,
            title: supportsFolderOutput ? undefined : 'Saving to a folder needs Chrome, Edge or another Chromium browser',
          },
          { value: 'zip', label: 'ZIP' },
          { value: 'files', label: 'Downloads' },
        ]}
        onValueChange={set}
      />
      {o.destination === 'folder' ? (
        <div className="folder-row">
          <span className={folder ? undefined : 'jt-muted'}>
            {folder ? `Into “${folder.name}”` : 'Asks when you convert'}
          </span>
          <Button size="sm" variant="ghost" onClick={() => void chooseFolder()}>
            {folder ? 'Change' : 'Choose now'}
          </Button>
        </div>
      ) : (
        <p className="note">
          {o.destination === 'zip' && count !== 1 ? 'Downloads as one ZIP file' : 'Each image downloads on its own'}
        </p>
      )}
    </div>
  )
}

function OutputSection() {
  const o = useStore((st) => st.settings.output)
  const update = useStore((st) => st.update)
  const isPhone = useIsPhone()
  if (!isPhone && o.destination !== 'folder') { return null }

  return (
    <Section title="Saving">
      <div className="dest-in-panel">
        <DestinationPicker />
      </div>
      {o.destination === 'folder' && (
        <Field label="If a file already exists">
          <Select<Settings['output']['conflict']>
            value={o.conflict}
            items={[
              { value: 'rename', label: 'Add a number' },
              { value: 'overwrite', label: 'Overwrite it' },
              { value: 'skip', label: 'Skip' },
            ]}
            onValueChange={(v) => v && update((d) => void (d.output.conflict = v))}
          />
        </Field>
      )}
    </Section>
  )
}

function OutputOptionsSection() {
  const o = useStore((st) => st.settings.output)
  const update = useStore((st) => st.update)
  const locked = useRunLocksControls()
  const set = <K extends keyof Settings['output']>(key: K, v: Settings['output'][K]) =>
    update((d) => void (d.output[key] = v))

  return (
    <Section title="Files" level={3}>
      {o.destination !== 'files' && (
        <Switch
          label="Keep subfolders"
          checked={o.keepStructure}
          disabled={locked}
          onCheckedChange={(v) => set('keepStructure', v)}
        />
      )}
      <Switch
        label="Keep original if smaller"
        description="Same format, same size, and re-encoding didn't help"
        checked={o.skipIfLarger}
        disabled={locked}
        onCheckedChange={(v) => set('skipIfLarger', v)}
      />
    </Section>
  )
}

function PerformanceSection() {
  const workers = useStore((st) => st.settings.workers)
  const update = useStore((st) => st.update)
  const auto = autoWorkerCount()
  const cores = navigator.hardwareConcurrency || 4

  return (
    <Section title="Performance" level={3}>
      <Field label="Parallel workers" description={`This device reports ${cores} cores. Lowers itself if memory runs out.`}>
        <Select
          value={String(workers)}
          items={[
            { value: '0', label: `Auto (${auto})` },
            ...Array.from({ length: Math.min(cores, 16) }, (_, i) => String(i + 1)),
          ]}
          onValueChange={(v) => v !== null && update((d) => void (d.workers = Number(v)))}
        />
      </Field>
    </Section>
  )
}

function followWhileOpening(item: HTMLElement | null) {
  if (!item) { return }
  let scroller = item.parentElement
  while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) { scroller = scroller.parentElement }
  const panel = item.querySelector('.jt-accordion__panel')
  if (!scroller || !panel) { return }
  const pad = Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0
  const startedAt = performance.now()
  const step = () => {
    if (!item.hasAttribute('data-open')) { return }
    const box = scroller.getBoundingClientRect()
    const rect = item.getBoundingClientRect()
    const by = Math.min(rect.bottom - (box.bottom - pad), rect.top - box.top)
    if (by > 0) { scroller.scrollTop += by }
    const elapsed = performance.now() - startedAt
    if (elapsed < 1000 && (elapsed < 100 || panel.getAnimations().length > 0)) { requestAnimationFrame(step) }
  }
  requestAnimationFrame(step)
}

function AdvancedSection() {
  const itemRef = useRef<HTMLDivElement>(null)
  return (
    <Surface padding="none" className="advanced">
      <Accordion
        hiddenUntilFound
        onValueChange={(value, details) => {
          if (value.includes('advanced') && details.reason !== 'find-in-page') { followWhileOpening(itemRef.current) }
        }}
      >
        <AccordionItem value="advanced" ref={itemRef}>
          <AccordionHeader render={({ children, ...props }) => <h2 {...props}>{children}</h2>}>
            <AccordionTrigger>Advanced</AccordionTrigger>
          </AccordionHeader>
          <AccordionPanel className="advanced-body">
            <MetadataSection />
            <OutputOptionsSection />
            <PerformanceSection />
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </Surface>
  )
}

export function SettingsPanel() {
  const running = useStore((s) => s.running)
  const fromLink = useStore((s) => s.linkSettings !== null)
  return (
    <>
      {running && <p className="note locked-note">Settings are locked while converting.</p>}
      {fromLink && <p className="note">Using settings from the link. They apply to this visit only.</p>}
      <PresetBar />
      <fieldset disabled={running} className="settings-fields">
        <FormatSection />
        <ResizeSection />
        <RenameSection />
        <OutputSection />
        <AdvancedSection />
      </fieldset>
    </>
  )
}
