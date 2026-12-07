'use strict'

/**
 * One-shot per-slide thumbnail renderer with an on-disk cache.
 *
 * Why it works the way it does (validated against the bundled bespoke.js
 * inside a real Marp CLI 4.5.0 export):
 *
 *  - Marp reads `?view=` straight from the query string at boot
 *    (`u = ['', 'presenter', 'overview', 'next']`, `body.dataset.bespokeView`),
 *    so `?view=overview` is a first-class top-level view — no clicking the OSC
 *    grid button, and crucially not the same-origin <iframe> that the *in-page*
 *    overview toggle creates.
 *  - In normal view every non-active slide is `content-visibility:hidden;
 *    opacity:0`, so it cannot be captured. Overview view flips all of them to
 *    `content-visibility:visible; opacity:1`, which is the only reason this
 *    approach can capture slide N without navigating to it.
 *  - Overview view also decorates each slide with selection chrome
 *    (`background-image: conic-gradient(...)`, `filter: drop-shadow(...)`,
 *    `margin:-6px; padding:6px`) — all zeroed below so it does not bleed into
 *    the PNG.
 *  - We capture ONE slide at a time blown up to the full viewport and call
 *    `capturePage()` with no rect, which sidesteps every rect / DPR / scroll
 *    clipping edge case the responsive grid would introduce.
 *  - The hidden window lives on its own session partition so its sync plugin
 *    (enabled in overview view) cannot leak a spurious `bespoke-marp-sync-*`
 *    entry into the live deck's shared `deck://local` localStorage.
 */

const { BrowserWindow } = require('electron')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

/** Bump when the render approach changes, so stale cached PNGs cannot linger. */
const THUMB_RENDERER_VERSION = 1

/** Default target width in CSS px (height derives from the deck aspect ratio). */
const THUMB_WIDTH = 480

/** Isolated session partition for the hidden render window. */
const THUMB_PARTITION = 'thumbs'

const SLIDE_SELECTOR = '.bespoke-marp-parent > svg.bespoke-marp-slide'

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

/**
 * Cache key: SHA-256 of the deck's actual *bytes* (not mtime — this deck tree
 * lives under Synology Drive sync, which rewrites mtimes) folded with the
 * target thumbnail size and the renderer version.
 */
function cacheKey(deckPath, width) {
  const bytes = sha256File(deckPath)
  return crypto
    .createHash('sha256')
    .update(`${bytes}|${width}|${THUMB_RENDERER_VERSION}`)
    .digest('hex')
    .slice(0, 32)
}

const thumbName = (i) => `${String(i).padStart(2, '0')}.png`

/**
 * Deck *shape* (slide count, aspect ratio) is cached separately from the
 * per-slide PNGs themselves. This is what lets a caller ask for one slide out
 * of an 800-slide deck without either (a) re-opening a hidden window to learn
 * the count every time, or (b) that first lookup silently implying "render
 * all 800". See `generateThumbnails`'s `indices` param.
 */
async function readMeta(dir, width) {
  let meta
  try {
    meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8'))
  } catch {
    return null
  }
  if (
    !meta ||
    meta.version !== THUMB_RENDERER_VERSION ||
    meta.width !== width ||
    !Number.isInteger(meta.count) ||
    meta.count <= 0
  ) {
    return null
  }
  return meta
}

async function existingFile(dir, index) {
  const file = path.join(dir, thumbName(index))
  try {
    const st = await fsp.stat(file)
    return st.isFile() && st.size > 0 ? file : null
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Cheap fingerprint of a captured frame, used for stale-frame detection. */
function frameDigest(image) {
  try {
    if (!image || image.isEmpty()) return null
    return crypto.createHash('sha1').update(image.toBitmap()).digest('hex')
  } catch {
    return null
  }
}

/**
 * Runs inside the hidden window. Waits for the deck to be genuinely paintable
 * (slides present, fonts loaded, every <img> settled — the sample deck
 * references local images) and reports slide count + deck aspect ratio.
 */
const PREPARE_JS = `(async () => {
  const t0 = Date.now()
  const sel = ${JSON.stringify(SLIDE_SELECTOR)}
  while (document.querySelectorAll(sel).length === 0 && Date.now() - t0 < 15000) {
    await new Promise(r => setTimeout(r, 50))
  }
  const slides = Array.prototype.slice.call(document.querySelectorAll(sel))
  window.__thumbSlides = slides

  try { await document.fonts.ready } catch (e) {}

  const imgs = Array.prototype.slice.call(document.images)
  await Promise.all(imgs.map(img => {
    if (img.complete && img.naturalWidth >= 0) return null
    return new Promise(res => {
      let done = false
      const fin = () => { if (!done) { done = true; res() } }
      img.addEventListener('load', fin, { once: true })
      img.addEventListener('error', fin, { once: true })
      setTimeout(fin, 10000)
    })
  }))

  // A persistent <style> we rewrite once per slide.
  let style = document.getElementById('__thumb_style__')
  if (!style) {
    style = document.createElement('style')
    style.id = '__thumb_style__'
    document.head.appendChild(style)
  }

  const svg = document.querySelector('svg[data-marpit-svg]')
  const vb = (svg && svg.getAttribute('viewBox') || '0 0 1280 720')
    .trim().split(/\\s+/).map(Number)

  return {
    count: slides.length,
    deckWidth: vb[2] > 0 ? vb[2] : 1280,
    deckHeight: vb[3] > 0 ? vb[3] : 720,
    images: imgs.length,
    brokenImages: imgs.filter(i => i.complete && i.naturalWidth === 0).length,
  }
})()`

/**
 * Isolate slide `index`: hide every other slide, blow this one up to the full
 * viewport, and strip overview view's selection chrome. Marked with a
 * `data-thumb` attribute rather than `:nth-of-type` so it cannot be thrown off
 * by anything bespoke injects into the slide container.
 */
const isolateJs = (index) => `(async () => {
  const slides = window.__thumbSlides || []
  if (!slides[${index}]) return false
  for (const el of slides) el.removeAttribute('data-thumb')
  slides[${index}].setAttribute('data-thumb', '1')

  document.getElementById('__thumb_style__').textContent = \`
    html, body { margin:0 !important; padding:0 !important; overflow:hidden !important; }
    body { background:#000 !important; }
    .bespoke-marp-parent {
      display:block !important; padding:0 !important; margin:0 !important;
      gap:0 !important; grid-template-columns:none !important;
    }
    .bespoke-marp-parent > svg.bespoke-marp-slide { display:none !important; }
    .bespoke-marp-parent > svg.bespoke-marp-slide[data-thumb] {
      display:block !important;
      position:fixed !important; inset:0 !important;
      width:100vw !important; height:100vh !important;
      margin:0 !important; padding:0 !important;
      background:none !important; background-image:none !important;
      filter:none !important; outline:0 !important; border:0 !important;
      transform:none !important; scroll-margin:0 !important;
      opacity:1 !important; content-visibility:visible !important;
      pointer-events:none !important; z-index:0 !important;
    }
    .bespoke-marp-overview-header, .bespoke-marp-osc,
    .bespoke-marp-overview, .bespoke-progress-parent,
    .bespoke-marp-note { display:none !important; }
  \`

  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  await new Promise(r => setTimeout(r, 40))
  return true
})()`

/**
 * @param {object} opts
 * @param {string} opts.deckPath        absolute path to the exported deck
 * @param {(query:string)=>string} opts.deckUrl  builds a deck:// URL
 * @param {string} opts.cacheRoot       cache root directory (callers namespace
 *   this per use — e.g. `thumb-cache` for the small carousel strip vs.
 *   `handout-cache` for print-resolution exports — so the two never collide)
 * @param {number} [opts.width]         target width in CSS px; default THUMB_WIDTH
 * @param {number[]} [opts.indices]     render only these slide indices (0-based).
 *   Omit to render the whole deck (the carousel's use case). Passing a small
 *   subset of an otherwise huge deck (the handout export's use case) skips
 *   both the browser cost AND the disk/memory cost of every unrequested slide
 *   — critical once a deck runs into the hundreds of slides.
 * @param {(done:number,total:number)=>void} [opts.onProgress]
 * @returns {Promise<{files:string[], dir:string, cached:boolean, total:number}>}
 *   `total` is the deck's real slide count, independent of how many of
 *   `indices` were actually requested.
 */
async function generateThumbnails({ deckPath, deckUrl, cacheRoot, width = THUMB_WIDTH, indices, onProgress }) {
  const key = cacheKey(deckPath, width)
  const dir = path.join(cacheRoot, key)
  await fsp.mkdir(dir, { recursive: true })

  let meta = await readMeta(dir, width)

  // If we already know the deck's shape, resolve `wanted` and find out how
  // much of it is already on disk *before* paying for a hidden window at all.
  let wanted = null
  let missing = null
  if (meta) {
    wanted = Array.isArray(indices)
      ? [...new Set(indices)].filter((i) => i >= 0 && i < meta.count).sort((a, b) => a - b)
      : Array.from({ length: meta.count }, (_, i) => i)

    const existing = await Promise.all(wanted.map((i) => existingFile(dir, i)))
    missing = wanted.filter((_, k) => !existing[k])
    if (missing.length === 0) {
      return {
        files: wanted.map((i) => path.join(dir, thumbName(i))),
        dir,
        cached: true,
        total: meta.count,
      }
    }
  }

  const win = new BrowserWindow({
    show: false,
    width,
    height: Math.round((width * 9) / 16),
    backgroundColor: '#161616',
    webPreferences: {
      partition: THUMB_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      zoomFactor: 1,
      // NOT `offscreen: true` — that is a frame-streaming OSR pipeline, not a
      // one-shot batch capture path, and has historically pinned DPR to 1.
    },
  })

  const produced = new Map()

  try {
    const wc = win.webContents
    wc.setAudioMuted(true)
    await wc.loadURL(deckUrl('view=overview'))

    const info = await wc.executeJavaScript(PREPARE_JS, true)
    if (!info || !info.count) {
      console.warn('[thumbs] no slides found in deck')
      return { files: [], dir, cached: false, total: 0 }
    }
    if (info.brokenImages) {
      console.warn(
        `[thumbs] ${info.brokenImages}/${info.images} image(s) failed to load`
      )
    }

    // Now that the deck's real shape is known, resolve `wanted`/`missing` if
    // the meta-less fast path above couldn't (first time this deck+width has
    // ever been rendered).
    if (!meta) {
      wanted = Array.isArray(indices)
        ? [...new Set(indices)].filter((i) => i >= 0 && i < info.count).sort((a, b) => a - b)
        : Array.from({ length: info.count }, (_, i) => i)
      const existing = await Promise.all(wanted.map((i) => existingFile(dir, i)))
      missing = wanted.filter((_, k) => !existing[k])
    }

    const thumbHeight = Math.max(
      1,
      Math.round((width * info.deckHeight) / info.deckWidth)
    )

    // Record the deck's shape immediately — independent of how many slides we
    // are about to actually render — so a *later* call asking for a different
    // subset never needs to re-open a browser just to learn the slide count.
    if (!meta) {
      meta = {
        version: THUMB_RENDERER_VERSION,
        width,
        height: thumbHeight,
        count: info.count,
        deck: deckPath,
        createdAt: new Date().toISOString(),
      }
      await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
    }

    if (missing.length > 0) {
      win.setContentSize(width, thumbHeight)
      // Give the renderer a chance to reflow at the new viewport size.
      await sleep(120)

      console.log(
        `[thumbs] rendering ${missing.length}/${info.count} slide(s) at ` +
          `${width}x${thumbHeight} (deck ${info.deckWidth}x${info.deckHeight})`
      )

      // Warm-up: a hidden window's compositor surface still holds the *pre-
      // isolation* overview-grid frame, and the very first `capturePage()`
      // returns that stale frame (observed: slide 0 came out as the raw
      // overview grid while every later slide was correct). Isolate the first
      // slide we're about to render and throw one capture away so the surface
      // is known-fresh before the real loop.
      await wc.executeJavaScript(isolateJs(missing[0]), true)
      try {
        await wc.capturePage(undefined, { stayHidden: true })
      } catch {
        /* warm-up only */
      }

      let previousDigest = null

      for (const i of missing) {
        const ok = await wc.executeJavaScript(isolateJs(i), true)
        if (!ok) {
          console.warn(`[thumbs] slide ${i} disappeared, skipping`)
          continue
        }

        // No rect argument on purpose; `stayHidden` keeps the window from
        // being flipped visible for each capture.
        let image = await wc.capturePage(undefined, { stayHidden: true })

        // Belt-and-braces against the stale-frame behaviour above: an
        // identical frame two captures in a row means the compositor had not
        // caught up, so give it a moment and take one more shot.
        let digest = frameDigest(image)
        if (previousDigest !== null && digest !== null && digest === previousDigest) {
          await sleep(120)
          const retry = await wc.capturePage(undefined, { stayHidden: true })
          const retryDigest = frameDigest(retry)
          if (retryDigest !== previousDigest) {
            image = retry
            digest = retryDigest
          } else {
            console.warn(`[thumbs] slide ${i} rendered identically to the previous capture`)
          }
        }
        previousDigest = digest

        if (image.isEmpty()) {
          console.warn(`[thumbs] empty capture for slide ${i}`)
          continue
        }
        const size = image.getSize()
        if (size.width !== width || size.height !== thumbHeight) {
          image = image.resize({ width, height: thumbHeight, quality: 'better' })
        }

        const file = path.join(dir, thumbName(i))
        await fsp.writeFile(file, image.toPNG())
        produced.set(i, file)
        if (onProgress) {
          try {
            onProgress(produced.size, missing.length)
          } catch {
            /* progress callback is best-effort */
          }
        }
      }
    }
  } finally {
    // `close()` rather than `destroy()` so the sync plugin's `pagehide`
    // reference-count cleanup runs, even on its isolated partition.
    if (!win.isDestroyed()) win.close()
  }

  const files = wanted
    .map((i) => produced.get(i) || path.join(dir, thumbName(i)))
    .filter((f, k) => produced.has(wanted[k]) || fs.existsSync(f))

  return { files, dir, cached: missing.length === 0, total: meta.count }
}

module.exports = {
  generateThumbnails,
  THUMB_PARTITION,
  THUMB_RENDERER_VERSION,
  THUMB_WIDTH,
}
