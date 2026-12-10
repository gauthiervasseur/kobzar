'use strict'

/**
 * Kobzar (formerly Marp Presenter) — main process.
 *
 * Drives a Marp-CLI-exported standalone HTML deck as a real dual-screen
 * presentation:
 *
 *   Audience window   frameless, fullscreen on the external display,
 *                     ?sync=<key> -> Marp's normal view.
 *   Presenter window  ?view=presenter&sync=<key> -> Marp's own presenter view
 *                     (current slide / next slide / notes / timer), live-synced
 *                     to the audience window through Marp's localStorage
 *                     `storage`-event protocol.
 *   Carousel window   our own frameless strip docked flush under the presenter
 *                     window, showing one real rendered thumbnail per slide;
 *                     clicking one jumps both windows to that slide.
 *
 * Plus a synced red annotation canvas injected into both deck documents by
 * src/preload/deck-preload.js.
 */

const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  globalShortcut,
  ipcMain,
  net,
  powerSaveBlocker,
  protocol,
  screen,
  session,
  shell,
} = require('electron')

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const { generateThumbnails, THUMB_PARTITION } = require('./thumbnails')
const { parseStudentsCsv } = require('./students')

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DECK_SCHEME = 'deck'
const DECK_HOST = 'local'
const CAROUSEL_HEIGHT = 140
const CAROUSEL_MIN_WIDTH = 240
const CAROUSEL_MIN_HEIGHT = 90

/** Verbose navigation/IPC tracing: `MP_DEBUG=1 npm start`. */
const DEBUG = Boolean(process.env.MP_DEBUG)

const DECK_PRELOAD = path.join(__dirname, '..', 'preload', 'deck-preload.js')
const CAROUSEL_DIR = path.join(__dirname, '..', 'carousel')
const CAROUSEL_HTML = path.join(CAROUSEL_DIR, 'carousel.html')
const CAROUSEL_PRELOAD = path.join(CAROUSEL_DIR, 'carousel-preload.js')
const HANDOUT_DIR = path.join(__dirname, '..', 'handout')
const HANDOUT_HTML = path.join(HANDOUT_DIR, 'handout.html')
const HANDOUT_PRELOAD = path.join(HANDOUT_DIR, 'handout-preload.js')

/** Print-resolution renders for the handout PDF — well above the small
 * carousel strip's 480px so the exported pages hold up on paper. Namespaced
 * into its own cache dir (see thumbnails.js) so the two never collide. */
const HANDOUT_WIDTH = 1600

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** @type {BrowserWindow|null} */ let audienceWin = null
/** @type {BrowserWindow|null} */ let presenterWin = null
/** @type {BrowserWindow|null} */ let carouselWin = null
/** @type {BrowserWindow|null} */ let handoutWin = null

/** true while the carousel follows the presenter window (under it, full
 * width). Becomes false as soon as the user drags or resizes it, after which
 * it stays where they put it until "Re-dock Carousel". */
let carouselDocked = true
/** Bounds the carousel was last placed at by dockCarousel(), so a move/resize
 * event caused by our own docking is not mistaken for a user drag. */
let carouselDockedBounds = null
let dockingNow = false
let carouselSaveTimer = null
/** Keep the carousel above other app windows. Off lets it sit in the normal
 * stack, so it can be covered like any other window. */
let carouselOnTop = true

let deckPath = null
let pendingOpenFile = null
let powerBlockerId = null
let drawMode = false
let blackout = false
let quitting = false
let currentIndex = 0

/** Every slide index the audience window has actually navigated to this run
 * — the "what did I really show" record behind the handout picker's "Select
 * Presented" option. Session-local by design: it answers "what happened in
 * this talk", not a cross-session log, so it starts empty on every launch. */
const presentedIndices = new Set()

const STUDENT_ROTATE_MS = 3 * 60 * 1000

/** @type {Array<{first:string,last:string,pronouns:string,field:string,company:string}>} */
let students = []
/** Shuffle bag: everyone is called once before anyone is called again. */
let studentBag = []
let currentStudent = null
let studentTimer = null

/**
 * The Marp sync channel both deck windows join.
 *
 * We *generate* this rather than letting Marp invent one and reading it back
 * out of localStorage. Marp reads `?sync=` unconditionally at boot
 * (`v('sync')` -> `B({key})`), independently of `?view=`, so handing the same
 * key to both windows is authoritative. Reading it back is not: a session that
 * dies without running the sync plugin's `pagehide` cleanup leaves its
 * `bespoke-marp-sync-*` entry behind, and `Object.keys(localStorage).find(...)`
 * then returns that *stale* key instead of the live one — which silently breaks
 * navigation sync. (Observed in testing: five leftover keys accumulated and the
 * presenter joined a dead channel.)
 */
const SYNC_KEY = crypto.randomBytes(8).toString('hex')

/** @type {{count:number, urls:string[], ready:boolean}} */
let thumbState = { count: 0, urls: [], ready: false }

/** Absolute directory prefixes the deck:// handler is allowed to read from. */
const allowedRoots = new Set()

// ---------------------------------------------------------------------------
// Must run before `ready`
// ---------------------------------------------------------------------------

// The app was called "Marp Presenter" (userData folder "marp-presenter").
// Carry its settings (remembered student list, audience screen, carousel
// placement) over once; the thumbnail caches are simply rebuilt.
try {
  const newSettings = path.join(app.getPath('userData'), 'settings.json')
  const oldSettings = path.join(app.getPath('appData'), 'marp-presenter', 'settings.json')
  if (!fs.existsSync(newSettings) && fs.existsSync(oldSettings)) {
    fs.mkdirSync(path.dirname(newSettings), { recursive: true })
    fs.copyFileSync(oldSettings, newSettings)
  }
} catch (err) {
  console.warn('[settings] could not migrate from Marp Presenter:', err.message)
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: DECK_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
])

// The audience window is unfocused by definition and the presenter window can
// be occluded; without these, Chromium throttles their timers and Marp's slide
// transitions / presenter timer stall.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

app.on('open-file', (event, filePath) => {
  event.preventDefault()
  if (app.isReady() && deckPath) return // one deck per launch
  pendingOpenFile = filePath
})

// ---------------------------------------------------------------------------
// deck:// protocol
// ---------------------------------------------------------------------------

function addAllowedRoot(p) {
  if (!p) return
  allowedRoots.add(path.resolve(p))
}

/**
 * Marp decks reference assets with *relative* paths (the sample deck uses
 * `../../res/foo.png`), so the deck:// URL must mirror the real filesystem
 * layout — one URL path segment per real path segment — otherwise relative
 * resolution lands on the wrong place.
 */
function deckUrl(filePath, query) {
  const segments = filePath
    .split(path.sep)
    .filter(Boolean)
    .map(encodeURIComponent)
  const qs = query ? `?${query}` : ''
  return `${DECK_SCHEME}://${DECK_HOST}/${segments.join('/')}${qs}`
}

function resolveSafe(requestUrl) {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(requestUrl).pathname)
  } catch {
    return null
  }
  if (pathname.includes('\0')) return null

  const abs = path.normalize(
    pathname.startsWith('/') ? pathname : `${path.sep}${pathname}`
  )
  for (const root of allowedRoots) {
    if (abs === root || abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) {
      return abs
    }
  }
  return null
}

async function handleDeckRequest(request) {
  const abs = resolveSafe(request.url)
  if (!abs) {
    console.warn('[deck://] refused', request.url)
    return new Response('Forbidden', { status: 403 })
  }
  try {
    return await net.fetch(pathToFileURL(abs).toString())
  } catch (err) {
    console.warn('[deck://] not found', abs, err.message)
    return new Response('Not Found', { status: 404 })
  }
}

function registerDeckProtocol() {
  // Registered on the default session (used by the audience / presenter
  // windows) *and* on the isolated thumbnail partition, which is a separate
  // session and therefore does not inherit custom protocol handlers.
  protocol.handle(DECK_SCHEME, handleDeckRequest)
  session
    .fromPartition(THUMB_PARTITION)
    .protocol.handle(DECK_SCHEME, handleDeckRequest)
}

// ---------------------------------------------------------------------------
// Deck file resolution
// ---------------------------------------------------------------------------

function deckFromArgv() {
  const args = process.argv.slice(app.isPackaged ? 1 : 2)
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue
    if (!/\.x?html?$/i.test(arg)) continue
    const abs = path.resolve(arg)
    try {
      if (fs.statSync(abs).isFile()) return abs
    } catch {
      /* ignore */
    }
  }
  return null
}

async function askForDeck() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Open a Marp-exported HTML deck',
    properties: ['openFile'],
    filters: [{ name: 'HTML deck', extensions: ['html', 'htm', 'xhtml'] }],
  })
  if (canceled || filePaths.length === 0) return null
  return filePaths[0]
}

// ---------------------------------------------------------------------------
// Display assignment
// ---------------------------------------------------------------------------

/** Primary first, then the others left-to-right — the order PowerPoint's
 * "Primary Monitor / Monitor 2 / Monitor 3" numbering follows. */
function orderedDisplays() {
  const primary = screen.getPrimaryDisplay()
  const others = screen
    .getAllDisplays()
    .filter((d) => d.id !== primary.id)
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
  return [primary, ...others]
}

/**
 * Resolve the saved "Audience Screen" choice — 'auto' (first external, the
 * default), 'primary', or a specific display id — against the displays that
 * are actually connected right now. A remembered monitor that is no longer
 * plugged in degrades to 'auto' rather than to nothing. The presenter always
 * goes on a *different* display from the audience when one exists.
 */
function pickDisplays() {
  const all = orderedDisplays()
  const primary = all[0]
  const pref = readSettings().audienceDisplay ?? 'auto'

  let audience = null
  if (pref === 'primary') audience = primary
  else if (pref !== 'auto') audience = all.find((d) => d.id === pref) || null
  if (!audience) audience = all[1] || primary

  const presenter = audience.id === primary.id ? all[1] || primary : primary
  return { audience, presenter, dual: presenter.id !== audience.id }
}

function setAudienceDisplay(choice) {
  writeSettings({ audienceDisplay: choice })
  applyDisplayLayout()
  buildMenu()
}

/** Re-place the live windows after the audience choice or the set of
 * connected displays changes. The presenter is only moved if it would
 * otherwise sit under the audience screen (or in the single-display layout),
 * so a presenter window the user arranged by hand is left alone. */
function applyDisplayLayout() {
  const { audience, presenter, dual } = pickDisplays()
  console.log(
    `[display] audience -> ${audience.label || audience.id}` +
      (dual ? `, presenter -> ${presenter.label || presenter.id}` : ' (single-display layout)')
  )

  if (audienceWin && !audienceWin.isDestroyed()) {
    // Simple fullscreen pins the window to its current screen; leave it before
    // moving, then re-enter on the new one.
    audienceWin.setSimpleFullScreen(false)
    audienceWin.setBounds(audienceBoundsFor(audience, dual))
    if (dual) audienceWin.setSimpleFullScreen(true)
  }

  if (presenterWin && !presenterWin.isDestroyed() && !presenterWin.isMinimized()) {
    const current = screen.getDisplayMatching(presenterWin.getBounds())
    if (!dual || current.id === audience.id) {
      presenterWin.setBounds(presenterBoundsFor(presenter, dual))
    }
  }
  if (carouselDocked) {
    dockCarousel()
  } else if (carouselWin && !carouselWin.isDestroyed() && !rectVisible(carouselWin.getBounds())) {
    // A free-floating carousel whose display was unplugged: bring it back.
    dockCarousel()
  }
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

function deckWebPreferences() {
  return {
    preload: DECK_PRELOAD,
    backgroundThrottling: false,
    zoomFactor: 1,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    // No `partition`: both deck windows MUST share the default session so the
    // `storage` events Marp's sync plugin relies on actually cross between them.
  }
}

function hardenZoom(contents) {
  contents.setVisualZoomLevelLimits(1, 1).catch(() => {})
  contents.setZoomFactor(1)
  contents.on('zoom-changed', () => contents.setZoomFactor(1))
}

/**
 * Fail loudly. Silent load/preload failures are the main way a *packaged* build
 * differs from `npm start` (paths move inside app.asar), and a deck that half
 * loads is worse than one that visibly errors.
 */
function reportFailures(label, contents) {
  contents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (code === -3) return // ERR_ABORTED: normal for in-page navigations
    console.error(
      `[${label}] load failed (${code} ${desc})${isMainFrame ? '' : ' [subframe]'}: ${url}`
    )
  })
  contents.on('preload-error', (_e, preloadPath, error) => {
    console.error(`[${label}] preload threw: ${preloadPath}\n`, error)
  })
  contents.on('render-process-gone', (_e, details) => {
    console.error(`[${label}] renderer gone:`, details)
  })
}

function audienceBoundsFor(display, dual) {
  if (dual) return display.bounds
  // Single-display fallback: left half, leaving the right half to the presenter.
  return {
    x: display.workArea.x,
    y: display.workArea.y,
    width: Math.round(display.workArea.width / 2),
    height: Math.round((display.workArea.width / 2) * 0.62),
  }
}

function createAudienceWindow({ audience: display, dual }) {
  audienceWin = new BrowserWindow({
    ...audienceBoundsFor(display, dual),
    title: 'Audience',
    frame: !dual,
    backgroundColor: '#000000',
    show: false,
    fullscreenable: true,
    webPreferences: deckWebPreferences(),
  })

  // Marp's presenter view is opened by us, never by Marp's own `window.open`
  // OSC button / `p` key — otherwise we would end up with two presenter views.
  audienceWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  hardenZoom(audienceWin.webContents)
  reportFailures('audience', audienceWin.webContents)

  if (dual) {
    audienceWin.setBounds(display.bounds)
    // `setSimpleFullScreen` (pre-Lion emulation) keeps the window in the current
    // Space; `setFullScreen` would move it to its own Space.
    audienceWin.setSimpleFullScreen(true)
  }

  audienceWin.once('ready-to-show', () => audienceWin.show())
  audienceWin.on('closed', () => {
    audienceWin = null
    if (!quitting) app.quit()
  })

  // Marp's navigation plugin `history.replaceState`s the URL hash to the
  // current 1-based slide number on every slide change, so this is a free,
  // authoritative "slide changed" signal.
  audienceWin.webContents.on('did-navigate-in-page', (_e, url) => {
    const idx = slideIndexFromUrl(url)
    if (DEBUG) console.log('[nav] did-navigate-in-page', url, '-> index', idx)
    if (idx !== null) {
      setCurrentIndex(idx)
      recordPresented(idx)
    }
  })

  audienceWin.loadURL(deckUrl(deckPath, `sync=${SYNC_KEY}`))
  return audienceWin
}

function slideIndexFromUrl(url) {
  try {
    const hash = new URL(url).hash.slice(1).split(':~:')[0]
    if (!/^\d+$/.test(hash)) return null
    const n = parseInt(hash, 10)
    if (!Number.isFinite(n) || n < 1) return null
    return n - 1
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const SYNC_PREFIX = 'bespoke-marp-sync-'

/**
 * Confirm the audience window's bespoke instance really joined `SYNC_KEY`, and
 * garbage-collect `bespoke-marp-sync-*` entries orphaned by earlier sessions
 * that were killed before their `pagehide` cleanup ran.
 *
 * Returns the key the presenter window should use: normally `SYNC_KEY`, or —
 * if Marp somehow ignored `?sync=` — whatever key it actually created, so we
 * degrade to "still synced" rather than "silently desynced".
 */
async function confirmSyncKey(contents, attempts = 15, delayMs = 100) {
  const js = `(() => { try {
    const P = ${JSON.stringify(SYNC_PREFIX)}
    const keep = P + ${JSON.stringify(SYNC_KEY)}
    const all = Object.keys(localStorage).filter(k => k.startsWith(P))
    const ours = all.includes(keep)
    const stale = all.filter(k => k !== keep)
    if (ours) for (const k of stale) localStorage.removeItem(k)
    return { ours, stale, all }
  } catch (e) { return null } })()`

  for (let i = 0; i < attempts; i++) {
    if (contents.isDestroyed()) return null
    let r = null
    try {
      r = await contents.executeJavaScript(js, true)
    } catch {
      /* page not ready yet */
    }
    if (r && r.ours) {
      if (r.stale.length) {
        console.log(`[sync] purged ${r.stale.length} orphaned sync key(s)`)
      }
      return SYNC_KEY
    }
    // Only consider adopting a foreign key once we have given Marp ample time
    // to boot — otherwise we would latch onto an orphan on the first poll.
    if (r && i >= attempts - 3 && r.all.length) {
      const adopted = r.all[r.all.length - 1].slice(SYNC_PREFIX.length)
      console.warn(`[sync] Marp ignored our ?sync=; adopting ${adopted}`)
      return adopted
    }
    await sleep(delayMs)
  }
  return null
}

function presenterBoundsFor(display, dual) {
  const wa = display.workArea
  if (dual) {
    return {
      x: wa.x,
      y: wa.y,
      width: wa.width,
      height: Math.max(360, wa.height - CAROUSEL_HEIGHT),
    }
  }
  // Single-display fallback: sit the presenter on the right half so it does not
  // completely cover the audience window.
  const half = Math.round(wa.width / 2)
  return {
    x: wa.x + half,
    y: wa.y,
    width: wa.width - half,
    height: Math.max(360, wa.height - CAROUSEL_HEIGHT),
  }
}

function createPresenterWindow({ presenter, dual }, syncKey) {
  const query = syncKey
    ? `view=presenter&sync=${encodeURIComponent(syncKey)}`
    : 'view=presenter'

  if (!syncKey) {
    console.warn(
      '[presenter] could not read Marp sync key from the audience window; ' +
        'opening presenter view unsynced (navigation will not mirror)'
    )
  }

  presenterWin = new BrowserWindow({
    ...presenterBoundsFor(presenter, dual),
    title: 'Presenter',
    backgroundColor: '#000000',
    show: false,
    webPreferences: deckWebPreferences(),
  })

  presenterWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  hardenZoom(presenterWin.webContents)
  reportFailures('presenter', presenterWin.webContents)

  presenterWin.once('ready-to-show', () => {
    presenterWin.show()
    presenterWin.focus()
  })

  // Only a docked carousel follows the presenter; a free one stays put.
  for (const ev of ['move', 'resize', 'restore', 'show']) {
    presenterWin.on(ev, () => {
      if (carouselDocked) dockCarousel()
    })
  }
  presenterWin.on('minimize', () => carouselWin && carouselWin.hide())
  presenterWin.on('restore', () => carouselWin && carouselWin.showInactive())

  presenterWin.on('closed', () => {
    presenterWin = null
    if (!quitting) app.quit()
  })

  presenterWin.loadURL(deckUrl(deckPath, query))
  return presenterWin
}

/** The last user-placed carousel rect, if it is still on a connected display. */
function restoredCarouselBounds() {
  const b = readSettings().carouselBounds
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return null
  if (!rectVisible(b)) return null
  return {
    x: b.x,
    y: b.y,
    width: Math.max(CAROUSEL_MIN_WIDTH, b.width),
    height: Math.max(CAROUSEL_MIN_HEIGHT, b.height),
  }
}

/** True when `r` overlaps some display's work area. */
function rectVisible(r) {
  return screen.getAllDisplays().some(({ workArea: wa }) =>
    r.x < wa.x + wa.width &&
    r.x + r.width > wa.x &&
    r.y < wa.y + wa.height &&
    r.y + r.height > wa.y
  )
}

function createCarouselWindow() {
  // Resume where the user left a free-floating carousel; otherwise dock it.
  const free = readSettings().carouselDocked === false ? restoredCarouselBounds() : null
  carouselDocked = !free

  carouselWin = new BrowserWindow({
    ...(free ?? { width: 800, height: CAROUSEL_HEIGHT }),
    title: 'Slides',
    frame: false,
    resizable: true,
    movable: true,
    minWidth: CAROUSEL_MIN_WIDTH,
    minHeight: CAROUSEL_MIN_HEIGHT,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor: '#141414',
    show: false,
    // Carousel is only ever `showInactive()`d, never focused, so it never wins
    // a spot in the app's own window stack on its own merit — anything that
    // re-activates a sibling window (presenter focus, Space switches, even
    // clicking into another app and back) can otherwise leave it reordered
    // behind that sibling even though their bounds never overlap. `floating`
    // keeps it above normal-level windows regardless of activation order.
    alwaysOnTop: carouselOnTop,
    webPreferences: {
      preload: CAROUSEL_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      zoomFactor: 1,
    },
  })

  carouselWin.setAlwaysOnTop(carouselOnTop, 'floating')
  carouselWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  hardenZoom(carouselWin.webContents)
  reportFailures('carousel', carouselWin.webContents)

  // 'moved'/'resized' fire for our own docking too; onCarouselFrameChanged
  // tells those apart from a user drag or resize.
  carouselWin.on('moved', onCarouselFrameChanged)
  carouselWin.on('resized', onCarouselFrameChanged)
  carouselWin.on('close', () => {
    clearTimeout(carouselSaveTimer)
    saveCarouselState()
  })

  carouselWin.once('ready-to-show', () => {
    if (carouselDocked) dockCarousel()
    carouselWin.showInactive()
    raiseCarousel()
    pushThumbnails()
    pushCurrentIndex()
    if (DEBUG) {
      setTimeout(() => {
        carouselWin.webContents
          .executeJavaScript(
            `({ tiles: document.querySelectorAll('.tile').length,
                loaded: [...document.querySelectorAll('.tile img')].filter(i => i.naturalWidth > 0).length })`,
            true
          )
          .then((r) => console.log('[carousel] rendered', JSON.stringify(r)))
          .catch(() => {})
      }, 2500)
    }
  })

  carouselWin.on('closed', () => {
    carouselWin = null
  })

  carouselWin.loadFile(CAROUSEL_HTML)
  return carouselWin
}

function dockCarousel() {
  if (!carouselWin || carouselWin.isDestroyed()) return
  if (!presenterWin || presenterWin.isDestroyed()) return
  if (presenterWin.isMinimized()) return

  const b = presenterWin.getBounds()
  const display = screen.getDisplayMatching(b)
  const wa = display.workArea

  let y = b.y + b.height
  const maxY = wa.y + wa.height - CAROUSEL_HEIGHT
  if (y > maxY) y = maxY

  const wasDocked = carouselDocked
  carouselDocked = true
  dockingNow = true
  carouselWin.setBounds({
    x: b.x,
    y,
    width: Math.max(CAROUSEL_MIN_WIDTH, b.width),
    height: CAROUSEL_HEIGHT,
  })
  dockingNow = false
  carouselDockedBounds = carouselWin.getBounds()
  if (!wasDocked) scheduleCarouselSave()
  raiseCarousel()
}

/** Fires for every move/resize. A change we did not make ourselves (not our
 * own dock, and not an echo of it) means the user placed the carousel, so it
 * stops following the presenter and remembers its new place. */
function onCarouselFrameChanged() {
  if (!carouselWin || carouselWin.isDestroyed()) return
  if (dockingNow) return
  if (carouselDockedBounds && sameRect(carouselWin.getBounds(), carouselDockedBounds)) return
  carouselDocked = false
  scheduleCarouselSave()
}

function sameRect(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** Debounced: a drag fires many move events. */
function scheduleCarouselSave() {
  clearTimeout(carouselSaveTimer)
  carouselSaveTimer = setTimeout(saveCarouselState, 400)
}

function saveCarouselState() {
  if (!carouselWin || carouselWin.isDestroyed()) return
  writeSettings({
    carouselDocked,
    carouselBounds: carouselWin.getBounds(),
  })
}

/** Force the carousel back to the top of its window level. See the
 * `alwaysOnTop` comment on its constructor for why this is needed at all. */
function raiseCarousel() {
  if (!carouselWin || carouselWin.isDestroyed()) return
  if (!carouselOnTop) return
  carouselWin.moveTop()
}

// ---------------------------------------------------------------------------
// Carousel <-> main
// ---------------------------------------------------------------------------

function pushThumbnails() {
  if (!carouselWin || carouselWin.isDestroyed()) return
  carouselWin.webContents.send('carousel:thumbnails', thumbState)
}

function pushCurrentIndex() {
  if (!carouselWin || carouselWin.isDestroyed()) return
  carouselWin.webContents.send('carousel:current-index', currentIndex)
}

function setCurrentIndex(index) {
  if (index === currentIndex) return
  currentIndex = index
  pushCurrentIndex()
}

/** Record that slide `index` really appeared on the audience screen, and let
 * a currently-open handout picker's "Select Presented" button update live
 * rather than only reflecting a stale count from before it was opened. */
function recordPresented(index) {
  const before = presentedIndices.size
  presentedIndices.add(index)
  if (presentedIndices.size === before) return // already known, nothing changed
  if (handoutWin && !handoutWin.isDestroyed()) {
    handoutWin.webContents.send('handout:presented', sortedPresented())
  }
}

function sortedPresented() {
  return Array.from(presentedIndices).sort((a, b) => a - b)
}

function resetPresented() {
  presentedIndices.clear()
  if (handoutWin && !handoutWin.isDestroyed()) {
    handoutWin.webContents.send('handout:presented', [])
  }
  console.log('[handout] presented-slides tracking reset')
}

ipcMain.handle('carousel:get-thumbnails', () => thumbState)
ipcMain.handle('carousel:get-current-index', () => currentIndex)
ipcMain.handle('handout:get-presented', () => sortedPresented())

ipcMain.on('carousel:jump', (_e, index) => {
  if (!audienceWin || audienceWin.isDestroyed()) return
  const n = Number(index)
  if (!Number.isInteger(n) || n < 0) return

  // The mechanism Marp itself uses for deep-linking: its navigation plugin
  // installs a `hashchange` listener that calls `deck.slide(index, {fragment:0})`.
  // Jumping the *audience* window propagates to the presenter window through
  // the same localStorage sync path arrow-key navigation already uses — no
  // overview-grid flash, no extra sync code.
  const target = `#${n + 1}`
  audienceWin.webContents
    .executeJavaScript(
      `if (location.hash !== ${JSON.stringify(target)}) location.hash = ${JSON.stringify(target)};`,
      true
    )
    .catch((err) => console.warn('[carousel] jump failed', err.message))

  // Keep keyboard navigation usable straight after a click.
  if (presenterWin && !presenterWin.isDestroyed()) {
    presenterWin.focus()
    raiseCarousel()
  }
})

// ---------------------------------------------------------------------------
// Annotation relay (dumb pass-through, presenter -> audience)
// ---------------------------------------------------------------------------

ipcMain.on('annot:point', (_e, batch) => {
  if (audienceWin && !audienceWin.isDestroyed()) {
    audienceWin.webContents.send('annot:point', batch)
  }
})

ipcMain.on('annot:clear', () => {
  if (audienceWin && !audienceWin.isDestroyed()) {
    audienceWin.webContents.send('annot:clear')
  }
})

function setDrawMode(on) {
  drawMode = on
  if (presenterWin && !presenterWin.isDestroyed()) {
    presenterWin.webContents.send('annot:mode', drawMode)
    presenterWin.focus()
    // `focus()` re-activates the app and can leave a never-focused sibling
    // window (the carousel is only ever shown via `showInactive()`) reordered
    // behind it in the app's own window stack. `setAlwaysOnTop` at creation
    // stops that stack ever winning against the carousel; `moveTop()` here is
    // a belt-and-suspenders re-assertion right when we know focus is moving.
    raiseCarousel()
  }
  console.log(`[annot] draw mode ${drawMode ? 'ON' : 'off'}`)
}

function toggleDrawMode() {
  setDrawMode(!drawMode)
}

function clearAnnotations() {
  for (const win of [audienceWin, presenterWin]) {
    if (win && !win.isDestroyed()) win.webContents.send('annot:clear')
  }
  console.log('[annot] cleared')
}

// ---------------------------------------------------------------------------
// Blackout ("B" key, triggered from either deck window's own keydown — see
// deck-preload.js for why this is a plain page-level key and not a
// globalShortcut). Deliberately not tied to the annotation state above: a
// presenter should be able to black the audience screen and keep talking
// from notes, independent of whether they were mid-drawing.
// ---------------------------------------------------------------------------

function setBlackout(on) {
  blackout = on
  for (const win of [audienceWin, presenterWin]) {
    if (win && !win.isDestroyed()) win.webContents.send('blackout:state', blackout)
  }
  console.log(`[blackout] ${blackout ? 'ON' : 'off'}`)
}

function toggleBlackout() {
  setBlackout(!blackout)
}

ipcMain.on('blackout:toggle', toggleBlackout)

// ---------------------------------------------------------------------------
// Student cold-call roster: a CSV of students, one shown at a time on the
// presenter view (never the audience), rotating every STUDENT_ROTATE_MS. The
// last-loaded roster is remembered across launches so a recurring class does
// not need re-importing every session.
// ---------------------------------------------------------------------------

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json')

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))
  } catch {
    return {}
  }
}

function writeSettings(patch) {
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify({ ...readSettings(), ...patch }, null, 2))
  } catch (err) {
    console.warn('[settings] could not save:', err.message)
  }
}

function pushStudent() {
  if (presenterWin && !presenterWin.isDestroyed()) {
    presenterWin.webContents.send('student:show', currentStudent)
  }
}

function nextStudent() {
  if (students.length === 0) return
  if (studentBag.length === 0) {
    studentBag = students.slice()
    for (let i = studentBag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[studentBag[i], studentBag[j]] = [studentBag[j], studentBag[i]]
    }
    // A fresh round must not open with whoever closed the previous one.
    if (studentBag.length > 1 && studentBag[studentBag.length - 1] === currentStudent) {
      ;[studentBag[0], studentBag[studentBag.length - 1]] = [studentBag[studentBag.length - 1], studentBag[0]]
    }
  }
  currentStudent = studentBag.pop()
  pushStudent()
}

function restartStudentTimer() {
  clearInterval(studentTimer)
  studentTimer = students.length ? setInterval(nextStudent, STUDENT_ROTATE_MS) : null
}

/** Skip to someone else now (e.g. the current student is absent) and give
 * the new pick a full rotation window. */
function skipStudent() {
  nextStudent()
  restartStudentTimer()
}

function loadStudents(filePath, { quiet = false } = {}) {
  let parsed
  try {
    parsed = parseStudentsCsv(fs.readFileSync(filePath))
  } catch (err) {
    if (!quiet) dialog.showErrorBox('Could not read student list', err.message)
    return false
  }
  if (parsed.length === 0) {
    if (!quiet) {
      dialog.showErrorBox(
        'No students found',
        'Expected a CSV with columns for first name, last name, pronouns, field of work and company.'
      )
    }
    return false
  }
  students = parsed
  studentBag = []
  currentStudent = null
  nextStudent()
  restartStudentTimer()
  writeSettings({ studentsCsv: filePath })
  console.log(`[students] loaded ${students.length} from ${filePath}`)
  return true
}

async function promptLoadStudents() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Load student list (CSV)',
    properties: ['openFile'],
    filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }],
  })
  if (!canceled && filePaths.length) loadStudents(filePaths[0])
}

function clearStudents() {
  students = []
  studentBag = []
  currentStudent = null
  restartStudentTimer()
  writeSettings({ studentsCsv: null })
  pushStudent()
}

ipcMain.handle('student:get', () => currentStudent)
ipcMain.on('student:skip', skipStudent)

// ---------------------------------------------------------------------------
// Handout export: a picker window listing every slide as a checkable
// thumbnail, and a "2 slides per page" PDF built from whichever ones are
// checked — a client-facing leave-behind, distinct from the live-presenting
// windows above.
//
// Two very different resolutions are involved, and it matters a lot which
// one is used where: the PICKER only ever needs to browse and click, so it
// reuses the exact same low-res cache the carousel already renders (`?view=
// overview` at THUMB_WIDTH) — instant if you've already presented this deck
// this session, and cheap even cold. Print-resolution (HANDOUT_WIDTH)
// rendering is deferred to export time and scoped to `indices` — the actual
// checked slides — never the whole deck. A deck with hundreds of slides is a
// real case (seen in testing: an 883-slide deck), and rendering all of it at
// 1600px just to populate a picker grid is what breaks that case, not a
// hypothetical.
// ---------------------------------------------------------------------------

async function getPickerSlides() {
  const result = await generateThumbnails({
    deckPath,
    deckUrl: (q) => deckUrl(deckPath, q),
    cacheRoot: path.join(app.getPath('userData'), 'thumb-cache'), // shared with the carousel
    onProgress: (done, total) => {
      if (handoutWin && !handoutWin.isDestroyed()) {
        handoutWin.webContents.send('handout:progress', { done, total })
      }
    },
  })
  return {
    deckName: path.basename(deckPath, path.extname(deckPath)),
    urls: result.files.map((p) => pathToFileURL(p).toString()),
  }
}

ipcMain.handle('handout:get-slides', getPickerSlides)

/** Two slides per portrait page — the standard "leave-behind" handout layout. */
function buildHandoutHtml(picks) {
  const pages = []
  for (let i = 0; i < picks.length; i += 2) {
    const slides = picks
      .slice(i, i + 2)
      .map(
        ({ file, index }) => `
        <div class="slide">
          <img src="${pathToFileURL(file).toString()}" />
          <div class="num">Slide ${index + 1}</div>
        </div>`
      )
      .join('')
    pages.push(`<section class="page">${slides}</section>`)
  }

  return `<!doctype html>
<html><head><meta charset="utf-8" />
<style>
  @page { size: letter portrait; margin: 0; }
  html, body { margin: 0; padding: 0; background: #fff; }
  .page {
    width: 8.5in; height: 11in; box-sizing: border-box;
    padding: 0.7in 0.85in;
    display: flex; flex-direction: column; justify-content: center; gap: 0.55in;
    page-break-after: always;
  }
  .page:last-child { page-break-after: auto; }
  .slide img {
    display: block; width: 100%; height: auto;
    border: 1px solid #ccc; border-radius: 4px;
  }
  .num {
    margin-top: 6px; text-align: right;
    font: 10px -apple-system, Helvetica, Arial, sans-serif; color: #888;
  }
</style></head>
<body>${pages.join('')}</body></html>`
}

async function performHandoutExport(rawIndices) {
  const requested = Array.isArray(rawIndices)
    ? [...new Set(rawIndices.map(Number))].filter((n) => Number.isInteger(n) && n >= 0)
    : []
  if (requested.length === 0) return { ok: false, error: 'No slides selected' }

  const deckBase = path.basename(deckPath, path.extname(deckPath))
  const { canceled, filePath } = await dialog.showSaveDialog(handoutWin, {
    title: 'Export Handout PDF',
    defaultPath: path.join(app.getPath('desktop'), `${deckBase}-handout.pdf`),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  })
  if (canceled || !filePath) return { ok: false, canceled: true }

  // Render ONLY the checked slides, at print resolution — never the rest of
  // the deck. `indices` handles out-of-range values by dropping them, so a
  // stale selection from a since-swapped deck degrades rather than crashes.
  const result = await generateThumbnails({
    deckPath,
    deckUrl: (q) => deckUrl(deckPath, q),
    cacheRoot: path.join(app.getPath('userData'), 'handout-cache'),
    width: HANDOUT_WIDTH,
    indices: requested,
  })
  if (result.files.length === 0) return { ok: false, error: 'No matching slides to export' }

  // `result.files` is in ascending slide order but doesn't carry the index
  // back out — recover it from the (index-derived) filename rather than
  // re-deriving it from `requested`, which may include values that got
  // silently dropped as out of range above.
  const picks = result.files.map((file) => ({
    file,
    index: parseInt(path.basename(file, '.png'), 10),
  }))
  const html = buildHandoutHtml(picks)
  const tmpHtml = path.join(app.getPath('temp'), `marp-handout-${Date.now()}.html`)
  fs.writeFileSync(tmpHtml, html, 'utf8')

  const printWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })

  try {
    await printWin.loadFile(tmpHtml)
    // Local PNGs we just wrote ourselves, but `loadFile()` resolving does not
    // guarantee every <img> has actually decoded yet — wait for real paint
    // data before handing the page to printToPDF.
    await printWin.webContents.executeJavaScript(`
      Promise.all(Array.prototype.slice.call(document.images).map((img) =>
        img.complete ? null : new Promise((res) => {
          img.addEventListener('load', res, { once: true })
          img.addEventListener('error', res, { once: true })
        })
      ))
    `)

    const pdfBuffer = await printWin.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      margins: { marginType: 'none' },
    })
    fs.writeFileSync(filePath, pdfBuffer)
    console.log(`[handout] exported ${picks.length} slide(s) -> ${filePath}`)
    shell.showItemInFolder(filePath)
    return { ok: true, path: filePath }
  } catch (err) {
    console.error('[handout] export failed:', err)
    return { ok: false, error: err.message }
  } finally {
    if (!printWin.isDestroyed()) printWin.destroy()
    fs.unlink(tmpHtml, () => {})
  }
}

ipcMain.handle('handout:export', (_e, rawIndices) => performHandoutExport(rawIndices))

function createHandoutWindow() {
  if (handoutWin && !handoutWin.isDestroyed()) {
    handoutWin.show()
    handoutWin.focus()
    return handoutWin
  }

  handoutWin = new BrowserWindow({
    width: 1100,
    height: 780,
    title: 'Export Handout',
    backgroundColor: '#141414',
    webPreferences: {
      preload: HANDOUT_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      zoomFactor: 1,
    },
  })

  handoutWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  hardenZoom(handoutWin.webContents)
  reportFailures('handout', handoutWin.webContents)

  // Deliberately no `closed` -> app.quit(): this is an auxiliary tool window,
  // not one of the core presenting windows: closing it should not tear down
  // a live presentation.
  handoutWin.on('closed', () => {
    handoutWin = null
  })

  handoutWin.loadFile(HANDOUT_HTML)
  return handoutWin
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

/** PowerPoint-style "Slide Show Monitor" picker. Built from the displays
 * connected right now, so buildMenu() is re-run on every hot-plug. */
function audienceScreenMenu() {
  const pref = readSettings().audienceDisplay ?? 'auto'
  const all = orderedDisplays()
  const known = pref === 'auto' || pref === 'primary' || all.some((d) => d.id === pref)
  const item = (label, choice) => ({
    label,
    type: 'radio',
    checked: choice === pref || (choice === 'auto' && !known),
    click: () => setAudienceDisplay(choice),
  })
  const describe = (d) =>
    `${d.label ? `${d.label}, ` : ''}${d.size.width}×${d.size.height}`

  return [
    item('Automatic', 'auto'),
    item(`Primary Monitor  (${describe(all[0])})`, 'primary'),
    ...all.slice(1).map((d, i) => item(`Monitor ${i + 2}  (${describe(d)})`, d.id)),
  ]
}

function buildMenu() {
  // Deliberately no Window menu: Cmd+W must not be able to close a deck window
  // mid-talk. Annotation actions are listed without accelerators because the
  // real bindings are globalShortcuts (they must work even when focus is in
  // another app, e.g. a clicker).
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'Presentation',
        submenu: [
          {
            label: 'Toggle Draw Mode  (⌘⇧D)',
            click: toggleDrawMode,
          },
          {
            label: 'Clear Annotations  (⌘⇧X)',
            click: clearAnnotations,
          },
          { type: 'separator' },
          {
            label: 'Black Out Audience Screen  (B)',
            click: toggleBlackout,
          },
          { type: 'separator' },
          {
            label: 'Audience Screen',
            submenu: audienceScreenMenu(),
          },
          {
            label: 'Re-dock Carousel',
            click: dockCarousel,
          },
          {
            label: 'Keep Carousel on Top',
            type: 'checkbox',
            checked: carouselOnTop,
            click: (item) => {
              carouselOnTop = item.checked
              if (carouselWin && !carouselWin.isDestroyed()) {
                carouselWin.setAlwaysOnTop(carouselOnTop, 'floating')
              }
              writeSettings({ carouselOnTop })
            },
          },
          { type: 'separator' },
          {
            label: 'Export Handout PDF…',
            click: createHandoutWindow,
          },
          {
            label: 'Reset Presented-Slides Tracking',
            click: resetPresented,
          },
          { type: 'separator' },
          {
            label: 'Load Student List (CSV)…',
            click: promptLoadStudents,
          },
          {
            label: 'Next Student  (S)',
            click: skipStudent,
          },
          {
            label: 'Clear Student List',
            click: clearStudents,
          },
        ],
      },
    ])
  )
}

function registerShortcuts() {
  const ok1 = globalShortcut.register('CommandOrControl+Shift+D', toggleDrawMode)
  const ok2 = globalShortcut.register('CommandOrControl+Shift+X', clearAnnotations)
  if (!ok1) console.warn('[shortcut] failed to register Cmd+Shift+D')
  if (!ok2) console.warn('[shortcut] failed to register Cmd+Shift+X')
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  carouselOnTop = readSettings().carouselOnTop !== false
  buildMenu()

  addAllowedRoot(app.getAppPath())
  addAllowedRoot(app.getPath('userData'))
  addAllowedRoot(os.homedir())

  registerDeckProtocol()

  deckPath = pendingOpenFile || deckFromArgv() || (await askForDeck())
  if (!deckPath) {
    console.log('[boot] no deck selected, quitting')
    app.quit()
    return
  }
  deckPath = path.resolve(deckPath)
  console.log('[boot] deck:', deckPath)

  // Decks reference assets relatively (`../../res/...`), so allow a bounded set
  // of ancestors of the deck as well as the deck's own directory.
  let dir = path.dirname(deckPath)
  for (let i = 0; i < 4; i++) {
    addAllowedRoot(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  powerBlockerId = powerSaveBlocker.start('prevent-display-sleep')

  const savedRoster = readSettings().studentsCsv
  if (savedRoster && fs.existsSync(savedRoster)) loadStudents(savedRoster, { quiet: true })

  const displays = pickDisplays()
  console.log(
    `[boot] ${screen.getAllDisplays().length} display(s), ` +
      `${displays.dual ? 'dual-screen' : 'single-display fallback'} layout`
  )

  createAudienceWindow(displays)

  audienceWin.webContents.once('did-finish-load', async () => {
    try {
      const syncKey = await confirmSyncKey(audienceWin.webContents)
      console.log('[boot] Marp sync key:', syncKey ?? '(none)')
      createPresenterWindow(displays, syncKey)
      createCarouselWindow()
    } catch (err) {
      console.error('[boot] window setup failed:', err)
    }

    // Thumbnails last: the live windows get first claim on the CPU. Kept out of
    // the try above so a window-setup failure cannot cancel it (or vice versa).
    runThumbnails().catch((err) =>
      console.error('[thumbs] generation failed:', err)
    )
  })

  registerShortcuts()

  // A projector plugged in (or yanked) mid-session: refresh the picker and
  // re-place the audience window per the saved choice.
  for (const ev of ['display-added', 'display-removed']) {
    screen.on(ev, () => {
      buildMenu()
      applyDisplayLayout()
    })
  }
}

async function runThumbnails() {
  const t0 = Date.now()
  const result = await generateThumbnails({
    deckPath,
    deckUrl: (q) => deckUrl(deckPath, q),
    cacheRoot: path.join(app.getPath('userData'), 'thumb-cache'),
  })
  thumbState = {
    count: result.files.length,
    urls: result.files.map((p) => pathToFileURL(p).toString()),
    ready: true,
  }
  console.log(
    `[thumbs] ${result.files.length} thumbnail(s) ` +
      `(${result.cached ? 'cache hit' : 'rendered'}) in ${Date.now() - t0}ms ` +
      `-> ${result.dir}`
  )
  pushThumbnails()
}

app.whenReady().then(boot)

app.on('window-all-closed', () => app.quit())

app.on('before-quit', () => {
  quitting = true
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId)
    powerBlockerId = null
  }
})
