# Agent guide

## Processing a user's images

There are two ways for an AI agent to process images with `just image things`. Both run the exact same local WebAssembly pipeline (`runBatch`) and never upload images to any server.

### Option 1: Headless CLI (from this repository)

Use the agent CLI when you have shell access in this checkout. It builds the web app (`vite build --mode agent`), serves it on `127.0.0.1` with a per-run token, runs it in headless Chrome/Chromium/Edge/Brave, and writes outputs straight to disk.

```sh
bun install                      # once
bun run agent --help             # every option
bun run agent <folder-or-files...> [options] --json
```

- Originals are never modified (even `--conflict overwrite` refuses to overwrite an input file, symlinks inside input folders are skipped, and outputs are never written through symlinks; symlinks passed explicitly as arguments are read).
- Output goes to `<folder>_processed` next to a single input folder (or `./images_processed` for loose files); override with `-o <dir>`.
- Subfolder structure is preserved (`--flat` to flatten). Existing outputs get `-2`, `-3`… unless `--conflict overwrite|skip`.
- Always pass `--json` when invoking programmatically: a structured JSON report is printed to `stdout`, while progress goes to `stderr`.
- Run `--dry-run --json` first on large or unfamiliar folders to inspect matched files and resolved settings without launching a browser.
- Layering order when combining options: defaults → `--preset` → `--config <file.json>` → explicit CLI flags.
- Exit codes: `0` all done, `1` some files failed (inspect `files[].error` in JSON report), `2` bad arguments or setup/browser error.
- Requirements: Bun and a Chromium-based browser (auto-detected: Chrome, Chromium, Edge, Brave, Vivaldi, or Playwright Chromium cache). If none is found, pass `--browser <path>`, set `JIT_BROWSER`, or run `bunx playwright install chromium`.

### Option 2: Live website with a browser tool (zero UI clicking)

When using a browser automation tool (Playwright, Puppeteer, CDP, etc.) without a local clone, do not click through the settings UI:

1. Open `https://image.ruxera.com/?f=webp&q=75&long-edge=1600` (URL flags apply for this visit only without overwriting saved preferences).
2. Attach local image paths to the hidden automation input `input#jit-files`, or pass images inline with `await window.justImageThings.addImages([dataUrl, { data: base64, name }])` (or `run(flags, { images })`).
3. Evaluate `await window.justImageThings.run()` (or pass flags as a CLI string or object, e.g. `await window.justImageThings.run("-f avif -q 55 --long-edge 1920", { save: "zip" })`).
4. Read the returned JSON `RunReport` (`{ ok, cancelled, saved, total, failed, bytesIn, bytesOut, ms, files }`) and collect the downloaded file(s). `save` defaults to `"files"` for ≤10 images and `"zip"` for >10 images; `save: "none"` downloads nothing and returns each output in `files[]` as `dataUrl` (≤256 KB) or `blobUrl`.

- Other API helpers: `justImageThings.addImages(images)`, `justImageThings.configure(flags)`, `justImageThings.files()`, `justImageThings.settings()`, `justImageThings.clear()` (also revokes returned blob URLs), `justImageThings.help`.
- Test images: `await justImageThings.generate({ width, height, complexity, seed, format, lossless, targetBytes, save: "file" | "none" })` works on any page.
- Video frames: on `/video-frames`, attach a video to `input#jit-video-file` (or pass `video` inline), then `await justImageThings.extractVideoFrames({ mode, fps, everyN, startTime, endTime, maxFrames, format, quality, save: "zip" | "files" | "none" })`. The CLI stays image-only.
- WebMCP (`document.modelContext`, falling back to `navigator.modelContext`) tools are route-scoped: `/` gets `convert_images` and `list_queued_images` (read-only), `/generate` gets `generate_test_image`, `/video-frames` gets `extract_video_frames`.
- The site is cross-origin isolated (`Cross-Origin-Embedder-Policy: require-corp`): fetching remote images inside the page needs CORS/CORP headers on that server. Inline data: URLs always work.
- Full hosted agent documentation: `https://image.ruxera.com/llms.txt` and `https://image.ruxera.com/llms-full.txt`.

### Generating synthetic test images

To generate deterministic placeholder or QA test images by dimensions (up to `8192×8192`, `40 MP` max), colour complexity (`0–100`), seed, output format, and optional target file size (±10% binary search), direct users to `https://image.ruxera.com/generate`, or script it with `window.justImageThings.generate()` / the `generate_test_image` WebMCP tool.

### Mapping requests to flags

The same flag names work in the CLI (`--long-edge 1600`), URL params (`?long-edge=1600`), and `window.justImageThings.run(...)`.

| Request | Flags |
|---|---|
| "convert to WebP/AVIF/JPEG/PNG/JPEG XL/GIF/TIFF/BMP/ICO/QOI" | `-f webp` / `avif` / `jpeg` (`jpg`) / `png` / `jxl` (`jpegxl`) / `gif` / `tiff` (`tif`) / `bmp` / `ico` / `qoi` |
| "compress, keep the format" | `-f original` (or `--preset compress`; optionally `-q 75`; HEIC→JPEG, SVG→PNG) |
| "iPhone HEIC to JPEG" | `--preset heic-jpeg` (JPEG q=90) |
| "optimize for the web" | `--preset web` (WebP q=80, longest edge 2048px) |
| "smallest file size" | `--preset avif` (AVIF q=60; optionally `--effort 6`) |
| "favicon" | `--preset favicon` (or `-f ico --ico-sizes 16,32,48,256`) |
| "smaller / higher quality" | `-q 0-100` (defaults: jpeg 82, webp 80, avif 60, jxl 75) |
| "lossless" | `--lossless` (webp, avif, jxl) |
| "stronger compression / effort" | `--effort <n>` (png 0–6, webp 0–6, avif 0–10, jxl 1–9) |
| "reduce PNG/GIF colours" | `--colors <n>` (png: 0 or 2–256; gif: 2–256) |
| "transparent background for JPEG / baseline JPEG" | `--background #ffffff`, `--no-progressive` |
| "force re-encode even if bigger" | `--force-reencode` (by default, original bytes are kept if larger) |
| "max 1920 wide" / "max 1080 tall" / "longest side 2048" / "fit 1920x1080" / "half size" | `--max-width 1920` / `--max-height 1080` / `--long-edge 2048` / `--fit 1920x1080` / `--scale 50` (pick one; never upscales without `--upscale`, except `--scale`, which always applies its percentage; filter `--resize-method lanczos3\|mitchell\|catrom\|triangle`) |
| "rename to 001, 002…" | `--rename "{n:3}"` (tokens: `{name} {n} {n:3} {w} {h} {date} {fmt}`; `--start-at 1`) |
| "keep EXIF" / "keep GPS too" | `--keep-exif` (JPEG→JPEG only; GPS stripped unless `--keep-gps` is also passed) |
| "flatten subfolders / handle existing files" | `--flat`, `--conflict rename\|overwrite\|skip` |
| "limit parallelism / JSON config file" | `--workers 1-64`, `-c settings.json` (CLI only) |

## Working on the code

### UI components (`@irshadnazree/just-things-ui`)

- **Default to `@irshadnazree/just-things-ui` for all UI components.** Always check its exports (`node_modules/@irshadnazree/just-things-ui/dist/index.d.ts` or `README.md`) and use package components (`AppHeader`, `AppHeaderBadge`, `Button`, `Input`, `Textarea`, `Select`, `NumberField`, `Checkbox`, `Switch`, `Slider`, `SegmentedControl`, `ChipGroup`, `Field`, `Surface`, `Glass`, `Tag`, `Table`, `Dialog`, `ConfirmDialog`, `Sheet`, `EmptyState`, `Progress`, `Spinner`, `Skeleton`, `ToastProvider`/`useToast`, `ThemeToggle`) instead of creating new local UI primitives or adding custom controls to `src/shared/components/controls.tsx`.
- **If no usable component exists, stop and tell the user.** Do not build a new custom UI component or local primitive in this repo when `@irshadnazree/just-things-ui` lacks a needed control, surface, overlay, or capability — let the user know what is missing so it can be added to `just-things-ui` first.
- **Styling boundaries:** Keep `src/index.css` to page layout/arrangement and `--jt-*` tokens; avoid adding new custom control styles or restyling `just-things-ui` internals.

### Workflow & architecture

- Run `bun run test`, `bun run typecheck`, and `bun run lint` before committing (and `bun run build` when changing Vite/HTML/Cloudflare config).
- Linting uses `oxlint` with `@cloudflare/oxlint-config` and `@interfere/landmines` (`landmines/no-comments: error` disallows casual inline `//` comments in TS/TSX — use JSDoc `/** ... */` or `// WARNING: ...` only where genuinely warranted).
- File layout is feature-first. Each product area lives in `src/features/<feature>/` (`convert` = home `/`, `generate`, `video-frames`, `not-found`) with its page component, state, logic, and tests side by side, plus `components/` or `worker/` subfolders only when it has several of them. `src/engine/` is the shared image codec engine that convert and generate both run on (`processor.worker.ts`, `pool.ts`, `protocol.ts`, `decode.ts`, `resize.ts`, `encode.ts`, `target-size.ts`, `exif.ts`, `codecs/`). `src/shared/` holds code used by more than one feature: `shared/components/` (UI and UI helpers such as `SiteHeader`, `SettingsDock`, `controls`, `number-field`, `use-media-query`) and `shared/lib/` (formats, settings, flags, naming, sinks, router, seo, agent-io, format-bytes). `src/agent/` holds the agent-facing entry points (headless runner, `window.justImageThings`, WebMCP); `main.tsx`, `Router.tsx`, and `index.css` sit at the top of `src/`. Tests live in a `__tests__/` folder next to the code they cover.
- Dependency direction: `features/*` may import `engine/` and `shared/`; `engine/` may import `shared/`; `shared/` imports neither. Features never import each other; when a module gains a second feature as a user, move it into `shared/` (or `engine/` if it is codec/worker code). The one deliberate exception is `engine/processor.worker.ts`, which dispatches generate jobs to `features/generate/worker/generate.ts` because generation runs inside the engine's worker.
- Image processing lives in `src/engine/` (`decode.ts`, `resize.ts`, `encode.ts`, `processor.worker.ts`) and `src/features/convert/batch.ts` (naming, output paths). Both the UI (`src/features/convert/store.ts`) and headless agent mode (`src/agent/runner.ts`) go through `runBatch`, so keep batch behaviour changes there.
- Test image generation lives in `src/features/generate/synthesis.ts` (PRNG, pixel synthesis, target-size binary search), `src/features/generate/worker/generate.ts`, `src/features/generate/generator.ts`, and `src/features/generate/GeneratePage.tsx` (routed at `/generate` via `src/Router.tsx` and `src/shared/lib/router.ts`).
- Video frame extraction lives in `src/features/video-frames/video-frames.ts`, `src/features/video-frames/worker/video.worker.ts` (WebCodecs + `mediabunny`), `src/features/video-frames/video-engine.ts` (worker bridge + `<video>` fallback), `src/features/video-frames/components/FrameGrid.tsx`, `src/features/video-frames/components/FrameLightbox.tsx`, and `src/features/video-frames/VideoFramesPage.tsx` (routed at `/video-frames`; registers its scripting host from `src/features/video-frames/video-agent-bridge.ts`).
- Browser scripting: `src/agent/agent-api.ts` (`window.justImageThings`, route-scoped WebMCP tools synced from `src/Router.tsx`), `src/agent/webmcp.ts` (WebMCP registration), `src/shared/lib/agent-io.ts` (data:/base64 input, inline output), `src/features/generate/agent-generate.ts`, and `src/features/video-frames/video-agent-bridge.ts`. New agent tools or options must be reflected in `public/llms.txt`, `public/llms-full.txt`, and this file.
- Settings flags (`--long-edge 1600`, `?long-edge=1600`) are defined once in `src/shared/lib/flags.ts` and shared by the CLI (`cli/options.ts`), URL link settings, and `window.justImageThings` (`src/agent/agent-api.ts`). When adding or renaming a flag, preset, or format, update `public/llms.txt`, `public/llms-full.txt`, `AGENTS.md`, `cli/options.ts`, and `src/agent/agent-api.ts`.
- Static SEO & agent discovery assets live in `index.html`, `generate.html`, `video-frames.html`, `404.html`, `src/shared/lib/seo.ts`, and `public/` (`llms.txt`, `llms-full.txt`, `robots.txt`, `sitemap.xml`, `manifest.webmanifest`, `og-image.png`, `_headers`, `_redirects`).
- The headless CLI lives in `cli/`: `options.ts` parses flags into `Settings` (`src/shared/lib/settings.ts`), and `agent.ts` builds the site with `vite build --mode agent`, serves it on `127.0.0.1`, and exchanges files with the page.
