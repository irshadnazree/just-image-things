import { isGeneratePath, isHomePath, isVideoFramesPath } from './router'

const SITE_ORIGIN = 'https://image.ruxera.com'

export interface RouteSeo {
  title: string
  description: string
  canonical: string
  ogDescription: string
  /** Robots directive; defaults to the indexable value in the static HTML. */
  robots?: string
}

export const HOME_SEO: RouteSeo = {
  title: 'just image things — Batch Image Converter, Compressor & Resizer',
  description:
    'Batch convert, compress, resize & rename HEIC, WebP, AVIF, JPEG XL, PNG, JPEG, SVG & ICO locally in your browser with WebAssembly. Free, private, no uploads.',
  canonical: `${SITE_ORIGIN}/`,
  ogDescription:
    'Batch convert, compress, resize & rename HEIC, WebP, AVIF, JPEG XL, PNG, JPEG, SVG & ICO locally in your browser with WebAssembly. Nothing is uploaded.',
}

export const GENERATE_SEO: RouteSeo = {
  title: 'Test Image Generator by Size & Format — just image things',
  description:
    'Generate deterministic test images locally by dimensions, complexity, seed, and target file size in WebP, AVIF, JPEG, PNG, JXL, GIF, TIFF, BMP, ICO, or QOI.',
  canonical: `${SITE_ORIGIN}/generate`,
  ogDescription:
    'Generate deterministic test images locally in your browser by dimensions, colour complexity, seed, format, and target file size. Nothing is uploaded.',
}

export const VIDEO_FRAMES_SEO: RouteSeo = {
  title: 'Video Frame Extractor & Parser — just image things',
  description:
    'Extract and preview every frame of a video locally in your browser with hardware-accelerated WebCodecs. Copy single frames or batch download selected frames as PNG, WebP, or JPEG.',
  canonical: `${SITE_ORIGIN}/video-frames`,
  ogDescription:
    'Inspect every frame of a video locally in your browser using hardware-accelerated WebCodecs. Copy any frame or download selected frames at full resolution — nothing is uploaded.',
}

export const NOT_FOUND_SEO: RouteSeo = {
  title: 'Page not found — just image things',
  description: 'This page does not exist. Convert, compress, and resize images, generate test images, or extract video frames locally in your browser.',
  canonical: `${SITE_ORIGIN}/`,
  ogDescription: 'This page does not exist. Every just image things tool runs locally in your browser.',
  robots: 'noindex, follow',
}

const INDEXABLE_ROBOTS = 'index, follow, max-image-preview:large, max-snippet:-1'

export function seoForPath(pathname: string): RouteSeo {
  if (isGeneratePath(pathname)) { return GENERATE_SEO }
  if (isVideoFramesPath(pathname)) { return VIDEO_FRAMES_SEO }
  if (isHomePath(pathname)) { return HOME_SEO }
  return NOT_FOUND_SEO
}

function setMeta(selector: string, content: string) {
  const el = document.querySelector<HTMLMetaElement>(selector)
  if (el) { el.content = content }
}

/** Keep document title, canonical URL, and social tags aligned with client-side route transitions. */
export function applyRouteSeo(pathname: string) {
  const seo = seoForPath(pathname)
  document.title = seo.title
  setMeta('meta[name="description"]', seo.description)
  setMeta('meta[name="robots"]', seo.robots ?? INDEXABLE_ROBOTS)
  setMeta('meta[property="og:title"]', seo.title)
  setMeta('meta[property="og:description"]', seo.ogDescription)
  setMeta('meta[property="og:url"]', seo.canonical)
  setMeta('meta[name="twitter:title"]', seo.title)
  setMeta('meta[name="twitter:description"]', seo.ogDescription)
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  if (canonical) { canonical.href = seo.canonical }
}
