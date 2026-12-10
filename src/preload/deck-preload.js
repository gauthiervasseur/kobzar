'use strict'

/**
 * Shared preload for the Audience and Presenter deck windows.
 *
 * Runs in the isolated world but shares the page's DOM, so it can attach an
 * annotation canvas without any `executeJavaScript` injection and without a
 * contextBridge round trip. It also re-runs automatically on every document
 * load for free.
 *
 * Role is decided by Marp's own `?view=` query param. Note that Marp strips
 * `?sync=` from the URL via `replaceState` during boot but leaves `view=`
 * alone, and the preload runs before any page script, so reading it here is
 * safe either way.
 */

const { ipcRenderer } = require('electron')

// Marp's presenter view embeds a `?view=next` iframe, and its in-page overview
// is a `?view=overview` iframe. Only ever instrument the top-level document.
if (window.top === window.self) {
  const IS_PRESENTER =
    new URLSearchParams(location.search).get('view') === 'presenter'

  const ACTIVE_SELECTOR =
    '.bespoke-marp-parent > svg.bespoke-marp-slide.bespoke-marp-active'
  const PARENT_SELECTOR = '.bespoke-marp-parent'

  const INK = '#ff2d2d'
  const LINE_WIDTH = 4

  /** @type {HTMLCanvasElement|null} */ let canvas = null
  /** @type {CanvasRenderingContext2D|null} */ let ctx = null
  /** @type {Element|null} */ let activeSlide = null

  let drawMode = false
  let hidden = false

  /** Strokes in normalized (0..1) slide coordinates, so resizes rescale cleanly. */
  /** @type {Array<Array<{nx:number, ny:number}>>} */ let strokes = []
  /** @type {Array<{nx:number, ny:number}>|null} */ let currentStroke = null

  /** Outgoing rAF-batched points (presenter only). */
  let pending = []
  let rafId = 0

  let resizeObserver = null

  // -------------------------------------------------------------------------
  // Canvas lifecycle
  // -------------------------------------------------------------------------

  function ensureCanvas() {
    if (canvas && canvas.isConnected) return canvas

    canvas = document.createElement('canvas')
    canvas.id = '__marp_annotation__'
    canvas.setAttribute('data-kobzar-annotation', '')
    Object.assign(canvas.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '0px',
      height: '0px',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      pointerEvents: 'none',
      zIndex: '2147483000',
      touchAction: 'none',
      display: 'none',
    })
    document.body.appendChild(canvas)
    ctx = canvas.getContext('2d')

    if (IS_PRESENTER) attachPointerHandlers(canvas)
    return canvas
  }

  /**
   * The *rendered slide content* box of a Marp slide, which is NOT the same as
   * the <svg> element's own box.
   *
   * Marp emits `<svg data-marpit-svg viewBox="0 0 1280 720">` sized to the full
   * viewport with no `preserveAspectRatio`, i.e. the default `xMidYMid meet`:
   * the slide is scaled to fit and centred, leaving letterbox bars on whichever
   * axis has slack. The audience display and the presenter's slide pane have
   * different aspect ratios, so normalizing against the element box would put
   * the same normalized point on visibly different parts of the slide in the two
   * windows. Normalizing against the *content* box makes the two agree.
   */
  function slideContentRect(slide) {
    const rect = slide.getBoundingClientRect()

    const par = slide.getAttribute('preserveAspectRatio')
    if (par && /\bnone\b/.test(par)) return rect

    let vw = 0
    let vh = 0
    const vb = slide.viewBox && slide.viewBox.baseVal
    if (vb && vb.width && vb.height) {
      vw = vb.width
      vh = vb.height
    } else {
      const parts = (slide.getAttribute('viewBox') || '')
        .trim()
        .split(/[\s,]+/)
        .map(Number)
      vw = parts[2]
      vh = parts[3]
    }
    if (!vw || !vh || rect.width < 2 || rect.height < 2) return rect

    const scale = Math.min(rect.width / vw, rect.height / vh)
    const width = vw * scale
    const height = vh * scale
    return {
      left: rect.left + (rect.width - width) / 2,
      top: rect.top + (rect.height - height) / 2,
      width,
      height,
    }
  }

  /** Position/size the canvas to exactly cover this window's active slide. */
  function layout() {
    if (!canvas) return
    const slide = document.querySelector(ACTIVE_SELECTOR)
    if (!slide) {
      canvas.style.display = 'none'
      return
    }

    const rect = slideContentRect(slide)
    if (rect.width < 2 || rect.height < 2) {
      canvas.style.display = 'none'
      return
    }

    const dpr = window.devicePixelRatio || 1
    const w = Math.round(rect.width * dpr)
    const h = Math.round(rect.height * dpr)

    canvas.style.left = `${rect.left}px`
    canvas.style.top = `${rect.top}px`
    canvas.style.width = `${rect.width}px`
    canvas.style.height = `${rect.height}px`
    canvas.style.display = hidden ? 'none' : 'block'

    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.strokeStyle = INK
      ctx.lineWidth = LINE_WIDTH
    }
    render()
  }

  function cssSize() {
    if (!canvas) return { w: 0, h: 0 }
    return {
      w: parseFloat(canvas.style.width) || 0,
      h: parseFloat(canvas.style.height) || 0,
    }
  }

  /** Full re-render from the normalized stroke list (used after any resize). */
  function render() {
    if (!ctx || !canvas) return
    const { w, h } = cssSize()
    ctx.clearRect(0, 0, w, h)
    for (const stroke of strokes) drawStroke(stroke)
    if (currentStroke) drawStroke(currentStroke)
  }

  function drawStroke(stroke) {
    if (!ctx || stroke.length === 0) return
    const { w, h } = cssSize()
    ctx.beginPath()
    if (stroke.length === 1) {
      // A tap: render a dot so single clicks are still visible.
      ctx.arc(stroke[0].nx * w, stroke[0].ny * h, LINE_WIDTH / 2, 0, Math.PI * 2)
      ctx.fillStyle = INK
      ctx.fill()
      return
    }
    ctx.moveTo(stroke[0].nx * w, stroke[0].ny * h)
    for (let i = 1; i < stroke.length; i++) {
      ctx.lineTo(stroke[i].nx * w, stroke[i].ny * h)
    }
    ctx.stroke()
  }

  function clearLocal() {
    strokes = []
    currentStroke = null
    pending = []
    render()
  }

  // -------------------------------------------------------------------------
  // Presenter: capture pointer input
  // -------------------------------------------------------------------------

  function setDrawMode(on) {
    drawMode = Boolean(on)
    if (!canvas) return
    canvas.style.pointerEvents = drawMode ? 'auto' : 'none'
    canvas.style.cursor = drawMode ? 'crosshair' : ''
    // Visible affordance so the presenter knows draw mode is live.
    canvas.style.boxShadow = drawMode ? `inset 0 0 0 2px ${INK}` : 'none'
    if (!drawMode) endStroke()
  }

  function normalize(event) {
    const { w, h } = cssSize()
    if (!w || !h || !canvas) return null
    const rect = canvas.getBoundingClientRect()
    return {
      nx: (event.clientX - rect.left) / rect.width,
      ny: (event.clientY - rect.top) / rect.height,
    }
  }

  function queue(type, pt) {
    pending.push({ type, nx: pt ? pt.nx : 0, ny: pt ? pt.ny : 0 })
    if (rafId) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      if (pending.length === 0) return
      const batch = pending
      pending = []
      try {
        ipcRenderer.send('annot:point', batch)
      } catch {
        /* window tearing down */
      }
    })
  }

  function endStroke() {
    if (!currentStroke) return
    if (currentStroke.length) strokes.push(currentStroke)
    currentStroke = null
    render()
  }

  function attachPointerHandlers(el) {
    el.addEventListener('pointerdown', (event) => {
      if (!drawMode) return
      const pt = normalize(event)
      if (!pt) return
      event.preventDefault()
      try {
        el.setPointerCapture(event.pointerId)
      } catch {
        /* not capturable */
      }
      currentStroke = [pt]
      render()
      queue('down', pt)
    })

    el.addEventListener('pointermove', (event) => {
      if (!drawMode || !currentStroke) return
      const pt = normalize(event)
      if (!pt) return
      event.preventDefault()
      currentStroke.push(pt)
      render()
      queue('move', pt)
    })

    const finish = (event) => {
      if (!currentStroke) return
      const pt = normalize(event)
      if (pt) {
        currentStroke.push(pt)
        queue('move', pt)
      }
      queue('up', pt)
      endStroke()
      try {
        el.releasePointerCapture(event.pointerId)
      } catch {
        /* already released */
      }
    }

    el.addEventListener('pointerup', finish)
    el.addEventListener('pointercancel', finish)
    el.addEventListener('lostpointercapture', () => endStroke())
    el.addEventListener('contextmenu', (e) => {
      if (drawMode) e.preventDefault()
    })
  }

  // -------------------------------------------------------------------------
  // Incoming remote points (audience) / control messages (both)
  // -------------------------------------------------------------------------

  function applyBatch(batch) {
    if (!Array.isArray(batch)) return
    for (const p of batch) {
      if (!p || typeof p.nx !== 'number' || typeof p.ny !== 'number') continue
      if (p.type === 'down') {
        if (currentStroke && currentStroke.length) strokes.push(currentStroke)
        currentStroke = [{ nx: p.nx, ny: p.ny }]
      } else if (p.type === 'move') {
        if (!currentStroke) currentStroke = []
        currentStroke.push({ nx: p.nx, ny: p.ny })
      } else if (p.type === 'up') {
        if (currentStroke) {
          strokes.push(currentStroke)
          currentStroke = null
        }
      }
    }
    render()
  }

  if (!IS_PRESENTER) {
    ipcRenderer.on('annot:point', (_e, batch) => applyBatch(batch))
  }

  ipcRenderer.on('annot:clear', () => clearLocal())

  if (IS_PRESENTER) {
    ipcRenderer.on('annot:mode', (_e, on) => setDrawMode(on))
  }

  // -------------------------------------------------------------------------
  // Blackout ("B" key — the PowerPoint/Keynote convention most presentation
  // remotes already send). A plain, unmodified page-level keydown, exactly
  // like Marp's own f/p/o/arrow bindings (confirmed by reading the bundle:
  // Marp does not use "b" for anything, so there is no conflict), rather than
  // an Electron globalShortcut — a bare letter key registered OS-wide would
  // swallow every "b" typed into any other app while this app is running.
  // ---------------------------------------------------------------------
  // Blacks out the audience window only; the presenter keeps seeing notes /
  // next-slide / timer as normal (that's the point of blackout: the audience
  // sees nothing while the presenter keeps talking from their own view), with
  // just a small badge so it's obvious blackout is on and not, say, a frozen
  // window.

  // "S" (next student) rides the same plain-key path, for the same reasons.
  const KEY_CHANNELS = { b: 'blackout:toggle', s: 'student:skip' }

  document.addEventListener('keydown', (event) => {
    if (event.repeat) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const channel = KEY_CHANNELS[event.key.toLowerCase()]
    if (!channel) return
    event.preventDefault()
    try {
      ipcRenderer.send(channel)
    } catch {
      /* window tearing down */
    }
  })

  /** @type {HTMLElement|null} */ let blackoutEl = null
  /** @type {HTMLElement|null} */ let blackoutBadge = null

  function setBlackout(on) {
    if (!IS_PRESENTER) {
      if (on && !blackoutEl) {
        blackoutEl = document.createElement('div')
        blackoutEl.id = '__marp_blackout__'
        Object.assign(blackoutEl.style, {
          position: 'fixed',
          inset: '0',
          background: '#000',
          zIndex: '2147483647',
          pointerEvents: 'none',
        })
        document.body.appendChild(blackoutEl)
      } else if (!on && blackoutEl) {
        blackoutEl.remove()
        blackoutEl = null
      }
      return
    }

    if (on && !blackoutBadge) {
      blackoutBadge = document.createElement('div')
      blackoutBadge.id = '__marp_blackout_badge__'
      blackoutBadge.textContent = '■ Audience screen blacked out — press B to restore'
      Object.assign(blackoutBadge.style, {
        position: 'fixed',
        top: 'calc(var(--mp-student-h, 0px) + 10px)',
        left: '50%',
        transform: 'translateX(-50%)',
        background: '#ff2d2d',
        color: '#fff',
        font: '600 13px -apple-system, BlinkMacSystemFont, sans-serif',
        padding: '6px 14px',
        borderRadius: '999px',
        zIndex: '2147483647',
        pointerEvents: 'none',
        boxShadow: '0 2px 10px rgba(0,0,0,.4)',
      })
      document.body.appendChild(blackoutBadge)
    } else if (!on && blackoutBadge) {
      blackoutBadge.remove()
      blackoutBadge = null
    }
  }

  ipcRenderer.on('blackout:state', (_e, on) => setBlackout(Boolean(on)))

  // -------------------------------------------------------------------------
  // Student cold-call banner (presenter only). Sized to be legible from ~6 ft
  // (name >= 56px bold). Rather than floating over the slide or notes, it
  // pushes Marp's whole presenter grid down by its own measured height via
  // --mp-student-h, so nothing is ever covered. Click it to skip to another
  // student (e.g. someone absent).
  // -------------------------------------------------------------------------

  const STUDENT_CSS = `
    body[data-bespoke-view=presenter] .bespoke-marp-presenter-container {
      top: var(--mp-student-h, 0px) !important;
      height: calc(100% - var(--mp-student-h, 0px)) !important;
    }
    #__marp_student__ {
      position: fixed; top: 0; left: 0; right: 0;
      z-index: 2147483600;
      display: flex; flex-wrap: wrap; align-items: baseline;
      column-gap: 28px; row-gap: 2px;
      padding: 14px 28px 16px;
      background: #01579b; color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
      cursor: pointer; user-select: none; -webkit-user-select: none;
      box-shadow: 0 2px 12px rgba(0,0,0,.45);
    }
    #__marp_student__[hidden] { display: none; }
    #__marp_student__ .label {
      font-size: clamp(18px, 1.6vw, 26px); font-weight: 600;
      letter-spacing: .08em; text-transform: uppercase; color: #9fd3f5;
    }
    #__marp_student__ .name {
      font-size: clamp(56px, 6vw, 96px); font-weight: 800; line-height: 1.05;
      min-width: 0; max-width: 100%;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    #__marp_student__ .meta {
      font-size: clamp(28px, 2.8vw, 44px); font-weight: 500; color: #d6ecfa;
    }
  `

  /** @type {{first:string,last:string,pronouns:string,field:string,company:string}|null} */
  let studentState = null
  /** @type {HTMLElement|null} */ let studentEl = null
  let studentReady = false

  function renderStudent() {
    if (!IS_PRESENTER || !studentReady) return
    const root = document.documentElement

    if (!studentState) {
      if (studentEl) studentEl.hidden = true
      root.style.setProperty('--mp-student-h', '0px')
      return
    }

    if (!studentEl) {
      const style = document.createElement('style')
      style.id = '__marp_student_style__'
      style.textContent = STUDENT_CSS
      document.head.appendChild(style)

      studentEl = document.createElement('div')
      studentEl.id = '__marp_student__'
      studentEl.title = 'Click or press S for another student'
      studentEl.innerHTML =
        '<span class="label">Call on</span><span class="name"></span><span class="meta"></span>'
      studentEl.addEventListener('click', () => {
        try {
          ipcRenderer.send('student:skip')
        } catch {
          /* window tearing down */
        }
      })
      document.body.appendChild(studentEl)

      new ResizeObserver(() => {
        if (!studentEl.hidden) {
          root.style.setProperty('--mp-student-h', `${studentEl.offsetHeight}px`)
        }
      }).observe(studentEl)
    }

    const s = studentState
    studentEl.querySelector('.name').textContent = [s.first, s.last].filter(Boolean).join(' ')
    studentEl.querySelector('.meta').textContent = [s.pronouns, s.field, s.company].filter(Boolean).join(' · ')
    studentEl.hidden = false
    root.style.setProperty('--mp-student-h', `${studentEl.offsetHeight}px`)
  }

  if (IS_PRESENTER) {
    ipcRenderer.on('student:show', (_e, s) => {
      studentState = s || null
      renderStudent()
    })
  }

  function initStudentBanner() {
    studentReady = true
    ipcRenderer
      .invoke('student:get')
      .then((s) => {
        // A push may have landed while this was in flight; don't clobber it.
        if (studentState === null) studentState = s || null
        renderStudent()
      })
      .catch(() => {})
  }

  // -------------------------------------------------------------------------
  // Auto-clear + visibility, driven off Marp's own DOM state
  // -------------------------------------------------------------------------

  function autoClear() {
    if (strokes.length === 0 && !currentStroke) return
    clearLocal()
    if (IS_PRESENTER) {
      try {
        ipcRenderer.send('annot:clear')
      } catch {
        /* ignore */
      }
    }
  }

  function inOverview() {
    // Two distinct cases: this document *is* the overview view
    // (`body[data-bespoke-view=overview]`), or Marp's normal view has its
    // overview overlay iframe open on top of the slide.
    if (document.body && document.body.dataset.bespokeView === 'overview') return true
    return Boolean(document.querySelector('.bespoke-marp-overview[data-open="1"]'))
  }

  function updateVisibility() {
    const nowHidden = inOverview()
    if (nowHidden !== hidden) {
      hidden = nowHidden
      if (hidden) autoClear()
    }
    layout()
  }

  function onSlideMaybeChanged() {
    const slide = document.querySelector(ACTIVE_SELECTOR)
    if (slide !== activeSlide) {
      activeSlide = slide
      autoClear()
      observeSlideResize(slide)
    }
    layout()
  }

  function observeSlideResize(slide) {
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    if (!slide || typeof ResizeObserver === 'undefined') return
    resizeObserver = new ResizeObserver(() => layout())
    resizeObserver.observe(slide)
  }

  let overviewObserver = null

  function watchOverviewOverlay() {
    const overlay = document.querySelector('.bespoke-marp-overview')
    if (!overlay || overviewObserver) return
    overviewObserver = new MutationObserver(updateVisibility)
    overviewObserver.observe(overlay, {
      attributes: true,
      attributeFilter: ['data-open'],
    })
    updateVisibility()
  }

  function start() {
    ensureCanvas()

    const parent = document.querySelector(PARENT_SELECTOR)
    if (parent) {
      // Slide navigation shows up as a `class` change (bespoke-marp-active
      // moving between sibling <svg>s).
      new MutationObserver(onSlideMaybeChanged).observe(parent, {
        attributes: true,
        subtree: true,
        attributeFilter: ['class'],
      })
    }

    // Switching into/out of presenter/overview view flips this attribute.
    new MutationObserver(updateVisibility).observe(document.body, {
      attributes: true,
      attributeFilter: ['data-bespoke-view'],
    })

    // The overview overlay div is appended to <body> lazily, on first use.
    new MutationObserver(() => watchOverviewOverlay()).observe(document.body, {
      childList: true,
    })
    watchOverviewOverlay()

    window.addEventListener('resize', layout)
    document.addEventListener('scroll', layout, true)
    window.addEventListener('pagehide', () => {
      if (resizeObserver) resizeObserver.disconnect()
    })

    onSlideMaybeChanged()
    setDrawMode(false)
    if (IS_PRESENTER) initStudentBanner()

    // Marp mutates layout for a while after boot (presenter grid, transitions),
    // so re-measure a few times before settling on observers alone.
    let ticks = 0
    const settle = setInterval(() => {
      onSlideMaybeChanged()
      if (++ticks > 20) clearInterval(settle)
    }, 250)
  }

  function waitForDeck() {
    const t0 = Date.now()
    const tick = () => {
      if (document.querySelector(ACTIVE_SELECTOR)) {
        start()
        return
      }
      if (Date.now() - t0 > 20000) {
        console.warn('[annot] no active Marp slide found; annotation disabled')
        return
      }
      setTimeout(tick, 60)
    }
    tick()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', waitForDeck, { once: true })
  } else {
    waitForDeck()
  }
}
