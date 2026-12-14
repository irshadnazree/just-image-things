import { Button, Dialog, DialogContent, Spinner, Tag } from '@irshadnazree/just-things-ui'
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { formatFrameLabel, formatTimecode } from '../lib/video-frames'
import type { FrameRecord, VideoMetadata } from '../lib/video-frames'

const PREVIEW_DEBOUNCE_MS = 80

interface FrameLightboxProps {
  frames: Array<FrameRecord>
  activeIndex: number
  meta: VideoMetadata
  /** Whether frames can be selected; the Select button and S shortcut only show in select mode. */
  selectMode: boolean
  selected: ReadonlySet<number>
  copiedIndex: number | null
  busyCopyIndex: number | null
  renderPreview: (sourceTimestamp: number, signal: AbortSignal) => Promise<Blob>
  onClose: () => void
  onChangeIndex: (index: number) => void
  onToggleSelect: (index: number) => void
  onCopy: (frame: FrameRecord) => void
  onDownload: (frame: FrameRecord) => void
}

const Chevron = ({ d }: { d: string }) => (
  <svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
    <path d={d} strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/**
 * Popup frame viewer. Dialog handles focus trapping, Escape, scroll locking and
 * returning focus; this component adds frame stepping and the S / C / D shortcuts.
 */
export function FrameLightbox({
  frames,
  activeIndex,
  meta,
  selectMode,
  selected,
  copiedIndex,
  busyCopyIndex,
  renderPreview,
  onClose,
  onChangeIndex,
  onToggleSelect,
  onCopy,
  onDownload,
}: FrameLightboxProps) {
  const frame = frames[activeIndex]
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const [loadedFull, setLoadedFull] = useState<{ index: number; url: string } | null>(null)
  const [failedIndex, setFailedIndex] = useState<number | null>(null)

  useEffect(() => {
    if (!frame) { return }
    const controller = new AbortController()
    let objectUrl: string | null = null
    const timer = setTimeout(() => {
      void renderPreview(frame.sourceTimestamp, controller.signal)
        .then((blob) => {
          if (controller.signal.aborted) { return }
          objectUrl = URL.createObjectURL(blob)
          setLoadedFull({ index: frame.index, url: objectUrl })
        })
        .catch((error_: unknown) => {
          if (controller.signal.aborted) { return }
          if (error_ instanceof DOMException && error_.name === 'AbortError') { return }
          setFailedIndex(frame.index)
        })
    }, PREVIEW_DEBOUNCE_MS)

    return () => {
      clearTimeout(timer)
      controller.abort()
      if (objectUrl) { URL.revokeObjectURL(objectUrl) }
    }
  }, [frame, renderPreview])

  useEffect(() => {
    if (!frame) { return }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        if (activeIndex > 0) { onChangeIndex(activeIndex - 1) }
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        if (activeIndex < frames.length - 1) { onChangeIndex(activeIndex + 1) }
      } else if (selectMode && (e.key === 's' || e.key === 'S') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        onToggleSelect(frame.index)
      } else if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        onCopy(frame)
      } else if ((e.key === 'd' || e.key === 'D') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        onDownload(frame)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [activeIndex, frame, frames.length, onChangeIndex, onCopy, onDownload, onToggleSelect, selectMode])

  if (!frame) { return null }

  const fullUrl = loadedFull && loadedFull.index === frame.index ? loadedFull.url : null
  const failed = failedIndex === frame.index
  const loadingFull = fullUrl === null && !failed
  const isSelected = selected.has(frame.index)
  const isCopied = copiedIndex === frame.index
  const isCopying = busyCopyIndex === frame.index
  const fullLabel = formatFrameLabel(frame.frameNumber, frame.numbering, true)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) { onClose() }
      }}
    >
      <DialogContent
        className="lightbox"
        showClose={false}
        initialFocus={() => closeButtonRef.current}
        aria-label={`${fullLabel} preview`}
      >
        <div className="lightbox-bar">
          <div className="lightbox-info jt-num">
            <strong>{fullLabel}</strong>
            <span className="jt-num jt-muted">{formatTimecode(frame.timestamp)}</span>
            <span className="jt-muted">
              {meta.width}×{meta.height}
            </span>
            {frame.isKeyframe && <Tag tone="accent">Keyframe</Tag>}
            {loadingFull && <Spinner label="Loading full resolution frame" />}
            {failed && <span className="note error-text">Full resolution unavailable — showing thumbnail</span>}
          </div>
          <div className="lightbox-actions">
            {selectMode && (
              <Button
                size="sm"
                variant={isSelected ? 'primary' : 'secondary'}
                onClick={() => onToggleSelect(frame.index)}
              >
                {isSelected ? 'Selected' : 'Select'}
              </Button>
            )}
            <Button size="sm" variant="secondary" disabled={isCopying} onClick={() => onCopy(frame)}>
              {isCopied ? 'Copied' : isCopying ? 'Copying…' : 'Copy'}
            </Button>
            <Button size="sm" variant="primary" onClick={() => onDownload(frame)}>
              Download
            </Button>
            <Button
              ref={closeButtonRef}
              size="sm"
              variant="ghost"
              onClick={onClose}
              aria-label="Close preview"
            >
              Close
            </Button>
          </div>
        </div>

        <div className="lightbox-stage">
          <Button
            iconOnly
            className="lightbox-nav"
            disabled={activeIndex <= 0}
            aria-label="Previous frame"
            onClick={() => onChangeIndex(activeIndex - 1)}
          >
            <Chevron d="M10 3.5 5.5 8l4.5 4.5" />
          </Button>

          <div
            className="lightbox-media"
            style={{ '--frame-ar': meta.width > 0 && meta.height > 0 ? meta.width / meta.height : 16 / 9 } as CSSProperties}
          >
            <div className="lightbox-frame checker">
              <img
                src={fullUrl ?? frame.thumbUrl}
                alt={`${fullLabel} at ${formatTimecode(frame.timestamp)}`}
                className="lightbox-img"
              />
            </div>
          </div>

          <Button
            iconOnly
            className="lightbox-nav"
            disabled={activeIndex >= frames.length - 1}
            aria-label="Next frame"
            onClick={() => onChangeIndex(activeIndex + 1)}
          >
            <Chevron d="M6 3.5 10.5 8 6 12.5" />
          </Button>
        </div>

        <div className="lightbox-foot jt-muted jt-num">
          <span>
            {activeIndex + 1} / {frames.length}
          </span>
          <span className="for-pointer">
            ←/→ step{selectMode ? ' · S select' : ''} · C copy · D download · Esc close
          </span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
