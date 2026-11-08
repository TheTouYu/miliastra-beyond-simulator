import { Application, CanvasSource, ImageSource, Container, DOMAdapter, Graphics, Matrix, Mesh, MeshGeometry, RenderTexture, Sprite, Text, TextStyle, Texture } from 'pixi.js'
import { imageFillRect } from './image-fill.js'
import { imageMaskSpec, paintMaskCanvas, maskedPaintScene } from './image-mask.js'
import { scrollBarGeometry, visibleTextLines, intersectClipPolygons } from './scroll-geometry.js'
import { loadBrowserImageAsset, subscribeImageRefresh } from '../assets/browser.js'
import { sliceRegions, resolveImageType } from '../assets/image-stretch.js'
import { imageAssetKey, imageSourceName } from '../assets/catalog.js'
export { loadBrowserFont } from './browser-font.js'
export { t, getLocale, getLanguagePreference, setLanguagePreference, subscribeLocale, localizePage, loadSystemLanguage, getSystemLanguage } from '../i18n.js'
import { DEFAULT_FONT } from '../fonts.js'
import { paintRichTextCanvas } from './rich-text-paint.js'
// Pixi's default uniform sync uses Function().  Local Web intentionally has a
// restrictive CSP, so register Pixi's static sync implementation instead.
import 'pixi.js/unsafe-eval'

// The Runtime owns all gameplay semantics.  This module is intentionally a
// one-way projection of its compact paint list / hierarchical scene into a
// WebGL tree. Parent rotation/translation stays on the parent Container so a
// whale-girl of thousands of primitives can tilt without rewriting children.
const TRI_POINTS = [0, -0.5, 0.5, 0.5, -0.5, 0.5]
const STAR4_POINTS = [0, -0.5, 0.12, -0.12, 0.5, 0, 0.12, 0.12, 0, 0.5, -0.12, 0.12, -0.5, 0, -0.12, -0.12]
const STAR5_POINTS = [0, -0.5, 0.11, -0.15, 0.48, -0.15, 0.18, 0.07, 0.29, 0.41, 0, 0.2, -0.29, 0.41, -0.18, 0.07, -0.48, -0.15, -0.11, -0.15]
const PAINT_KINDS = new Set(['image', 'textbox', 'textwindow', 'button', 'grid'])

function argb(value, fallback = 0xffffffff) {
  const raw = Number(value == null ? fallback : value) >>> 0
  return {
    color: raw & 0x00ffffff,
    alpha: ((raw >>> 24) & 0xff) / 0xff,
  }
}

function finite(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function affine(item) {
  const raw = item?.matrix
  if (!raw || typeof raw !== 'object') return null
  const values = [raw.a, raw.b, raw.c, raw.d, raw.tx, raw.ty].map(Number)
  return values.every(Number.isFinite) ? values : null
}

function textAnchor(item) {
  const horizontal = item.horizontalAlignment === 'Right' ? 1 : item.horizontalAlignment === 'Middle' ? 0.5 : 0
  const vertical = item.verticalAlignment === 'Bottom' ? 1 : item.verticalAlignment === 'Middle' ? 0.5 : 0
  return { x: horizontal, y: vertical }
}

function textVisual(item, width, height, family) {
  const layout = item.textLayout
  const font = layout?.fontSize ?? Math.max(1, finite(item.fontSize, 12))
  const anchor = textAnchor(item)
  const scroll = item.kind === 'textwindow' ? item.scroll : null
  const slice = scroll ? visibleTextLines(scroll, height) : null
  const style = {
    fontFamily: family || DEFAULT_FONT,
    fontSize: font,
    fill: argb(item.fontColor, 0xffffffff),
    stroke: item.enableOutline ? { ...argb(item.outlineColor, 0xff000000), width: Math.max(2, font * 0.12), join: 'round' } : undefined,
    wordWrap: !scroll && !layout,
    wordWrapWidth: Math.max(4, width - 4),
    breakWords: true,
    align: anchor.x === 1 ? 'right' : anchor.x === 0.5 ? 'center' : 'left',
    lineHeight: layout?.lineHeight ?? font * 1.2,
  }
  return {
    text: slice ? slice.text : layout ? layout.lines.slice(0, layout.visibleLineCount ?? layout.lines.length).join('\n') : String(item.text || ''),
    style,
    anchorX: anchor.x,
    anchorY: scroll ? 0 : anchor.y,
    x: scroll ? -width / 2 + 2 + anchor.x * scroll.textWidth : anchor.x === 0 ? -width / 2 + 2 : anchor.x === 1 ? width / 2 - 2 : 0,
    y: scroll ? -height / 2 - scroll.offset + slice.y + (scroll.max > 0 ? 0 : anchor.y * (height - scroll.contentLength))
      : anchor.y === 0 ? -height / 2 : anchor.y === 1 ? height / 2 : 0,
  }
}

function textChromeKey(item, width, height) {
  // The background, clipping box and scrollbar are independent of HUD text.
  // A changed viewport/chrome still uses the normal rebuild path.
  return JSON.stringify([item.kind, width, height, item.bgColor, scrollBarGeometry(item.scroll, width, height)])
}

function pointsFor(item, width, height) {
  const template = item.primitive === 'triangle'
    ? TRI_POINTS
    : item.primitive === 'fourstar'
      ? STAR4_POINTS
      : STAR5_POINTS
  const points = []
  for (let i = 0; i < template.length; i += 2) {
    points.push(template[i] * width, template[i + 1] * height)
  }
  return points
}

function visualKeyOf(item, width, height) {
  if (spriteCircle(item)) return [item.kind, item.primitive, item.imageId, imageSourceName(item.imageSource), 'sprite'].join('\t')
  return [
    item.kind, item.primitive, width, height, item.imageColor, item.imageId, imageSourceName(item.imageSource), item.imageType,
    item.fillType, item.fillHorizontalType, item.fillVerticalType, item.fillAmount,
    item.text, item.fontSize, item.fontColor, item.bgColor, item.enableOutline,
    item.adaptiveFontSize, item.minimumFontSize, JSON.stringify(item.textLayout),
    item.outlineColor, item.horizontalAlignment, item.verticalAlignment, item.pressed,
    JSON.stringify(item.scroll),
  ].join('\t')
}

function spriteCircle(item) {
  return item.kind === 'image' && item.primitive === 'circle' && (!item.fillType || item.fillType === 'Unused')
}

export function createCircleTexture(size) {
  const canvas = DOMAdapter.get().createCanvas(size, size)
  canvas.width = canvas.height = size
  const context = canvas.getContext('2d')
  context.fillStyle = '#ffffff'
  context.beginPath()
  context.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2)
  context.fill()
  return new Texture({ source: new CanvasSource({ resource: canvas, width: size, height: size, resolution: 1 }) })
}

/**
 * WebGL-only display adapter for the deterministic Runtime.
 * Hierarchical scene nodes keep parent transforms on the parent Container;
 * the flattened paint list remains for tests and fallbacks.
 */
export class PixiPlayRenderer {
  constructor(canvas, { fontReady = null } = {}) {
    this.canvas = canvas
    this.app = null
    this.nodes = new Map()
    this.circleTextures = new Map()
    this.imageTextures = new Map()
    this.disposed = false
    this.unsubscribeImages = subscribeImageRefresh(key => this.invalidateImage(key))
    this.canvasWidth = 0
    this.canvasHeight = 0
    this.scratch = new Matrix()
    this.ready = this.initialize(fontReady)
  }

  async initialize(fontReady) {
    this.fontFamily = await fontReady
    const app = new Application()
    await app.init({
      canvas: this.canvas,
      width: 1,
      height: 1,
      autoStart: false,
      // CSS owns the scaled stage size; Pixi only owns the high-DPI backing
      // buffer through `resolution`. autoDensity would overwrite this with
      // the logical canvas dimensions on every renderer resize.
      autoDensity: false,
      resolution: Math.min(2, window.devicePixelRatio || 1),
      // MSAA quadruples rasterized samples per fragment; on software GL
      // (SwiftShader — headless and fallback environments) it alone halves the
      // full-redraw ceiling of a 1600x900 canvas (~61 -> ~32 fps for a single
      // quad). Play scenes are flat-color 2D UI whose text is pre-rendered into
      // canvas textures, so context-level MSAA is not worth its cost.
      antialias: false,
      backgroundAlpha: 0,
      // Dirty-rect rendering repaints only the regions touched by changed
      // nodes between frames; it relies on the drawing buffer surviving the
      // compositor swap so untouched pixels stay valid.
      preserveDrawingBuffer: true,
      preference: 'webgl',
      powerPreference: 'high-performance',
    })
    app.ticker.stop()
    app.stage.eventMode = 'none'
    app.stage.sortableChildren = true
    this.app = app
    this.__baseResolution = app.renderer.resolution || 1
    // The resolution ladder used to be software-GL-only. Since 2026-11-08
    // hardware GL runs it too: big canvases hit a compositor throughput
    // wall (~22fps at 2400x1350 on both Intel GLES and NVIDIA Vulkan with
    // an idle main thread), and shrinking the backing store is the only
    // lever that moves it. One combo stays excluded: on ANGLE/Vulkan+Intel
    // a backing resize was the prime suspect for GPU-process crashes, so
    // that pair keeps the old behaviour (full resolution, never resized).
    try {
      const gl = app.renderer?.gl
      const ext = gl?.getExtension?.('WEBGL_debug_renderer_info')
      const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : ''
      this.__softwareGL = /SwiftShader|llvmpipe|softpipe/i.test(name)
      this.__resizeUnsafeGL = !this.__softwareGL && /vulkan/i.test(name) && /intel/i.test(name)
    } catch {
      this.__softwareGL = false // unprobeable: never risk the resize
      this.__resizeUnsafeGL = false
    }
    this.__startFrameHeartbeat()
  }

  // A tiny rAF heartbeat tracks the page frame rate from inside the renderer.
  // When software GL (or a loaded machine) cannot keep up with one canvas
  // repaint per poll, queued raster work starves the compositor and rAF
  // collapses to ~1fps. The heartbeat lets applyScene pace itself: render
  // every k-th poll while frames are slow, drift back when they recover.
  // The controller runs on a timer, NOT inside the rAF callback: during a
  // collapse rAF itself is starved, so an rAF-driven controller would freeze
  // with a stale (healthy-looking) gap history and never throttle.
  // --- dirty-rect rendering -----------------------------------------------
  // Software GL pays for every rasterized pixel on every repaint; a scene
  // whose static background dwarfs its moving elements must not re-rasterize
  // the background each frame. Between renders we accumulate the world-space
  // rectangles touched by changed nodes (old and new position); the repaint
  // then scissored-renders only those regions, relying on
  // preserveDrawingBuffer to keep the rest of the canvas intact.

  __markDirtyRect(x, y, w, h) {
    if (this.__dirtyFull) return
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) { this.__dirtyFull = true; return }
    ;(this.__dirtyRects ||= []).push([x, y, w, h])
    // Many small scattered rects (particle fields) are far cheaper to repaint
    // individually — ~0.15ms CPU and a few hundred pixels each — than merged
    // into a handful of giant boxes that cover the whole canvas.
    if (this.__dirtyRects.length > 160) this.__dirtyFull = true
  }

  // The area a node occupied before this update; unknown history forces a
  // full repaint rather than risking ghost pixels.
  __markRootDirty(root) {
    if (this.__dirtyFull) return
    const b = root?.__wr
    if (b) this.__markDirtyRect(b[0], b[1], b[2], b[3])
    else this.__dirtyFull = true
  }

  __captureRootBounds(root) {
    if (!root) return
    if (root.visible === false) { root.__wr = null; return }
    let b
    try {
      b = root.getBounds()
    } catch {
      // Headless hosts without a full DOM adapter cannot measure text bounds;
      // fall back to full repaints there.
      root.__wr = null
      this.__dirtyFull = true
      return
    }
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !(b.width > 0) || !(b.height > 0)) { root.__wr = null; return }
    // Always record the bounds, even when a full repaint is already pending:
    // the next frame needs the "previous position" even if this frame's rect
    // was subsumed by the full flush.
    root.__wr = [b.x, b.y, b.width, b.height]
    this.__markDirtyRect(b.x, b.y, b.width, b.height)
  }

  __flushDirtyRender() {
    const renderer = this.app.renderer
    const gl = renderer?.gl
    // Hosts and tests may provide a minimal app stub without a WebGL
    // renderer; fall back to the plain full render there.
    if (typeof renderer?.render !== 'function' || !gl) {
      this.__dirtyRects = []
      this.__dirtyFull = false
      this.app.render()
      return
    }
    // A resolution change must land in the SAME task as the repaint that
    // follows it: renderer.resize() blanks the drawing buffer immediately,
    // and under load the next poll-driven render can be seconds away — the
    // compositor would present the blank buffer as a black screen/box.
    if (this.__pendingResolution) {
      const next = this.__pendingResolution
      this.__pendingResolution = 0
      if (Math.abs((renderer.resolution || 1) - next) >= 0.01) {
        renderer.resolution = next
        renderer.resize(this.canvasWidth, this.canvasHeight)
        this.__dirtyFull = true
      }
    }
    const res = renderer.resolution || 1
    const W = this.canvasWidth, H = this.canvasHeight
    let rects = this.__dirtyFull ? [[0, 0, W, H]] : (this.__dirtyRects || [])
    this.__dirtyRects = []
    this.__dirtyFull = false
    if (!rects.length) rects = [[0, 0, W, H]] // a requested render always paints
    // Self-heal: whatever the environment did to the drawing buffer (GPU
    // eviction, driver quirks), repaint it fully at a low cadence so any
    // stale or blank region converges back to the scene within seconds.
    if (performance.now() - (this.__lastFullRenderAt || 0) > 3000) this.__dirtyFull = true
    // Union-merge intersecting rectangles only while the list stays long;
    // each merged box costs one extra render pass, so scattering wins over
    // covering untouched pixels.
    let merged = true
    while (merged && rects.length > 48) {
      merged = false
      for (let i = 0; i < rects.length && !merged; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const [ax, ay, aw, ah] = rects[i], [bx, by, bw, bh] = rects[j]
          if (ax <= bx + bw && bx <= ax + aw && ay <= by + bh && by <= ay + ah) {
            const x = Math.min(ax, bx), y = Math.min(ay, by)
            rects[i] = [x, y, Math.max(ax + aw, bx + bw) - x, Math.max(ay + ah, by + bh) - y]
            rects.splice(j, 1)
            merged = true
            break
          }
        }
      }
    }
    const total = rects.reduce((sum, [x, y, w, h]) => sum + w * h, 0)
    const full = rects.length === 1 && total >= W * H * 0.95
    if (full) {
      this.app.render()
      this.__lastFullRenderAt = performance.now()
      return
    }
    gl.enable(gl.SCISSOR_TEST)
    try {
      const deviceW = Math.ceil(W * res), deviceH = Math.ceil(H * res)
      for (const [x, y, w, h] of rects) {
        const left = Math.max(0, Math.floor(x * res))
        const right = Math.min(deviceW, Math.ceil((x + w) * res))
        // GL scissor origin is the bottom-left corner; Pixi bounds are y-down.
        const bottom = Math.max(0, Math.floor((H - y - h) * res))
        const top = Math.min(deviceH, Math.ceil((H - y) * res))
        const width = right - left, height = top - bottom
        if (width <= 0 || height <= 0) continue
        gl.scissor(left, bottom, width, height)
        renderer.render({ container: this.app.stage, clear: true })
      }
    } finally {
      gl.disable(gl.SCISSOR_TEST)
    }
  }

  // Dynamic resolution: software GL raster cost scales with pixel count.
  // Under sustained stress (even after render pacing) the backing resolution
  // steps down so the canvas keeps a high frame rate with slightly softer
  // pixels; a long healthy stretch restores full resolution. The change is
  // only STORED here and applied inside the next flush, where the resize and
  // the repaint happen atomically (resizing blanks the drawing buffer).
  __applyResolution(res) {
    const next = Math.max(0.5, Math.min(this.__baseResolution || 1, res))
    const current = this.__pendingResolution || this.app.renderer.resolution || 1
    if (Math.abs(current - next) < 0.01) return false
    this.__pendingResolution = next
    return true
  }

  __startFrameHeartbeat() {
    let lastTickAt = performance.now()
    const samples = [] // { at, dt } rAF gaps, kept to a short time window
    const tick = now => {
      samples.push({ at: now, dt: now - lastTickAt })
      lastTickAt = now
      if (!this.disposed) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    const adjust = () => {
      if (this.disposed) { clearInterval(timer); return }
      const now = performance.now()
      const sinceTick = now - lastTickAt
      while (samples.length && now - samples[0].at > 5000) samples.shift()
      const sorted = samples.map(s => s.dt).sort((a, b) => a - b)
      const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 1000
      this.__rafInterval = median
      const stride = this.__renderStride || 1
      // Hardware GL hits a compositor throughput wall too (measured
      // 2026-11-08: a 2400x1350 canvas caps at ~22fps on both Intel GLES and
      // NVIDIA Vulkan with the main thread idle — rAF is starved by the
      // compositor, not by raster work). That wall just surfaces at a higher
      // fps than software rastering, so collapse kicks in earlier on
      // hardware, and pacing (stride) is skipped there: fewer repaints do
      // not reduce compositor work, they only drop visible updates.
      const collapsed = sinceTick > 1000 || median > (this.__softwareGL ? 65 : 40)
      // Goal ladder: pace first (stride up to 4), then trade pixels for
      // frames (resolution down). Once stable, probe back toward the best
      // quality one step at a time; a probe that collapses re-locks the
      // previous level and waits out the cooldown.
      if (collapsed) {
        this.__lastCollapseAt = now
        if (this.__softwareGL && stride < 4) this.__renderStride = stride + 1
        else if (!this.__resizeUnsafeGL && (this.app.renderer.resolution || 1) > 0.51) {
          const res = this.app.renderer.resolution || 1
          if (this.__applyResolution(res <= 0.75 ? 0.5 : 0.75) && this.__softwareGL) this.__renderStride = 2
        }
      } else if (now - (this.__lastCollapseAt || 0) > 5000) {
        if (stride > 1) this.__renderStride = stride - 1
        else if ((this.app.renderer.resolution || 1) < (this.__baseResolution || 1) - 0.01
          && median < 22 && now - (this.__lastCollapseAt || 0) > 20000) {
          // Sharpness comes back only after a long, genuinely healthy stretch
          // at full canvas rate — probing resolution up too soon just
          // re-collapses the page. Probe up one rung at a time (0.5 → 0.75
          // → 1 → base): on the compositor wall each rung is a real fps
          // tier, and a failed probe re-locks the previous rung instead of
          // oscillating between base and the floor.
          const res = this.app.renderer.resolution || 1
          if (this.__applyResolution(res < 0.71 ? 0.75 : res < 0.95 ? 1 : this.__baseResolution || 1)) this.__lastCollapseAt = now
        }
      }
    }
    const timer = setInterval(adjust, 1000)
  }

  resize(width, height) {
    const w = Math.max(1, Math.round(finite(width, 1)))
    const h = Math.max(1, Math.round(finite(height, 1)))
    if (w === this.canvasWidth && h === this.canvasHeight) return
    this.canvasWidth = w
    this.canvasHeight = h
    this.app.renderer.resize(w, h)
    // A WebGL resize drops the drawing buffer contents; the next applyScene
    // must repaint even when the scene itself did not change.
    this.__renderPending = true
    this.__dirtyFull = true
  }

  createNode(item, { group = false } = {}) {
    const root = new Container({ isRenderGroup: !!group })
    root.label = `runtime:${item.id}`
    root.eventMode = 'none'
    root.sortableChildren = true
    root.__runtimeId = item.id
    root.__group = !!group
    root.__staticFrame = this.__frameNo || 0
    this.nodes.set(item.id, root)
    this.app.stage.addChild(root)
    return root
  }

  clearVisual(root) {
    if (!root.__visual) return
    const text = root.__visual.__text
    const gpu = this.app?.renderer
    const managed = gpu?.renderPipes?.text?._managedTexts?.items
    const oldKey = text?._gpuData?.[gpu?.uid]?.currentKey
    const uid = text?.uid
    root.__visual.parent?.removeChild(root.__visual)
    // Every Graphics in a visual owns its context. Passing only `children`
    // suppresses Pixi's default context disposal and leaves old geometry in
    // the timed GC pool after animated sizes/colors replace the visual.
    const geometry = root.__visual.__sliceGeometry
    const richTexture = root.__visual.__richText?.texture
    // Each TextStyle is owned here. Text.destroy() unloads its managed GPU
    // reference in Pixi 8.20; image/circle textures belong to shared caches.
    root.__visual.destroy({ children: true, context: true, style: true })
    richTexture?.destroy(true)
    if (managed && uid !== undefined && managed[uid] === null) delete managed[uid]
    if (oldKey) this.retireTextKey(oldKey)
    geometry?.destroy(true)
    root.__visual = null
    root.__visualKey = ''
  }

  retireTextKey(key) {
    if (!key) return
    this.retiredTextKeys ||= new Set()
    this.retiredTextKeys.add(key)
  }

  pruneTextKeys() {
    // Pixi 8.20 returns textures to its reference-counted pool but leaves null
    // entries indexed by the entire old string. Retire only our previous keys
    // after rendering has released them; never destroy a live/shared texture.
    const textures = this.app?.renderer?.canvasText?._activeTextures
    for (const key of this.retiredTextKeys || []) {
      if (textures?.[key] === null) delete textures[key]
      // A culled Text may release its old key only on a later render. Keep
      // pending live keys until then (also protects another Text sharing it).
      if (!textures?.[key]) this.retiredTextKeys.delete(key)
    }
  }

  updateTextVisual(root, item, width, height) {
    const visual = root.__visual
    if (item.kind !== 'textbox' && item.kind !== 'textwindow') return false
    if (visual?.__richText) {
      if (!item.textLayout?.richLines || visual.__textChromeKey !== textChromeKey(item, width, height)) return false
      const sprite = visual.__richText
      paintRichTextCanvas(sprite.texture.source.resource, item, width, height, this.fontFamily, this.app?.renderer?.resolution || 1)
      sprite.texture.source.update()
      return true
    }
    if (item.textLayout?.richLines) return false
    if (!visual?.__text || visual.__textChromeKey !== textChromeKey(item, width, height)) return false
    const text = visual.__text
    const next = textVisual(item, width, height, this.fontFamily)
    const styleKey = JSON.stringify(next.style)
    if (text.text !== next.text || visual.__textStyleKey !== styleKey) {
      this.retireTextKey(text._gpuData?.[this.app?.renderer?.uid]?.currentKey)
      if (visual.__textStyleKey !== styleKey) {
        const previous = text.style
        text.style = new TextStyle(next.style)
        previous.destroy()
        visual.__textStyleKey = styleKey
      }
      text.text = next.text
    }
    text.anchor.set(next.anchorX, next.anchorY)
    text.position.set(next.x, next.y)
    return true
  }

  circleTexture(diameter) {
    // Keep small animated circles in one size bucket. The shared texture has
    // a fixed four-vertex Sprite mesh, so radius/color animation cannot reuse
    // a stale triangle fan from a differently sized Graphics object.
    const resolution = this.app?.renderer.resolution || 2
    const size = Math.min(4096, Math.max(256, 2 ** Math.ceil(Math.log2(Math.max(1, diameter * resolution)))))
    this.circleTextures ||= new Map()
    let texture = this.circleTextures.get(size)
    if (!texture) {
      texture = createCircleTexture(size)
      this.circleTextures.set(size, texture)
    }
    return texture
  }

  imageTexture(id, source) {
    this.imageTextures ||= new Map()
    const key = imageAssetKey(id, source)
    if (this.imageTextures.has(key)) return this.imageTextures.get(key)
    const entry = { texture: null, error: '' }
    this.imageTextures.set(key, entry)
    // Do not block scene polling or Lua time on network I/O. Completion
    // repaints even a paused/static scene, using each node's latest item.
    entry.promise = loadBrowserImageAsset(id, source).then(({ image, meta, error }) => {
      if (this.disposed || this.imageTextures.get(key) !== entry) return
      // Renderer-owned GPU source; never destroy another renderer's texture
      // through Pixi's global Texture.from(resource) cache.
      entry.texture = new Texture({ source: new ImageSource({ resource: image }) })
      entry.meta = meta
      entry.error = error
      for (const root of this.nodes.values()) {
        const item = root.__sceneItem
        if (item?.kind !== 'image' || imageAssetKey(item.imageId, item.imageSource) !== key) continue
        root.__visualKey = ''
        this.updateNode(root, item, { nested: !root.__flat && item.parent != null })
        this.__markNodeChanged(root)
      }
      this.app?.render()
    }).catch(error => { entry.error = error.message })
    return entry
  }

  invalidateImage(key) {
    const entry = this.imageTextures.get(key)
    this.imageTextures.delete(key)
    for (const root of this.nodes.values()) {
      const item = root.__sceneItem
      if (item?.kind !== 'image' || imageAssetKey(item.imageId, item.imageSource) !== key) continue
      root.__visualKey = ''
      this.updateNode(root, item, { nested: !root.__flat && item.parent != null })
    }
    entry?.texture?.destroy(true)
    this.app?.render()
  }

  pruneImageTextures() {
    if (!this.imageTextures?.size) return
    const used = new Set([...this.nodes.values()].filter(root => root.__sceneItem?.primitive === 'sprite').map(root => imageAssetKey(root.__sceneItem.imageId, root.__sceneItem.imageSource)))
    for (const [id, entry] of this.imageTextures || []) {
      if (used.has(id)) continue
      this.imageTextures.delete(id)
      entry.texture?.destroy(true)
    }
  }

  replaceVisual(root, item, width, height) {
    this.clearVisual(root)
    if (!PAINT_KINDS.has(item.kind)) return
    const visual = new Container()
    visual.eventMode = 'none'
    visual.label = `visual:${item.id}`
    visual.zIndex = item.kind === 'grid' ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER
    if (item.kind === 'textbox' || item.kind === 'textwindow') {
      const background = new Graphics()
      const bg = argb(item.bgColor, 0x00ffffff)
      background.rect(-width / 2, -height / 2, width, height).fill(bg)
      visual.addChild(background)
      if (item.textLayout?.richLines) {
        const canvas = DOMAdapter.get().createCanvas(1, 1)
        paintRichTextCanvas(canvas, item, width, height, this.fontFamily, this.app?.renderer?.resolution || 1)
        const sprite = new Sprite({ texture: new Texture({ source: new CanvasSource({ resource: canvas }) }), anchor: 0.5 })
        sprite.width = width
        sprite.height = height
        visual.__richText = sprite
        visual.addChild(sprite)
      } else {
        const next = textVisual(item, width, height, this.fontFamily)
        const text = new Text({ text: next.text, style: new TextStyle(next.style) })
        text.anchor.set(next.anchorX, next.anchorY)
        text.position.set(next.x, next.y)
        visual.__text = text
        visual.__textStyleKey = JSON.stringify(next.style)
        const clip = new Graphics().rect(-width / 2, -height / 2, width, height).fill({ color: 0xffffff, alpha: 1 })
        text.mask = clip
        visual.addChild(clip, text)
      }
      visual.__textChromeKey = textChromeKey(item, width, height)
    } else if (item.kind === 'button') {
      const graphic = new Graphics()
      graphic.roundRect(-width / 2, -height / 2, width, height, 6).fill({ color: 0x3268cf, alpha: 1 })
      graphic.roundRect(-width / 2, -height / 2, width, height, 6).stroke({ color: 0x70a0ff, alpha: 0.8, width: 1 })
      if (item.pressed) graphic.roundRect(-width / 2, -height / 2, width, height, 6).fill({ color: 0x000000, alpha: 0.28 })
      visual.addChild(graphic)
    } else if (item.kind === 'image' && item.primitive === 'sprite' && this.imageTexture(item.imageId, item.imageSource).texture) {
      const entry = this.imageTextures.get(imageAssetKey(item.imageId, item.imageSource))
      let sprite
      if (width > 0 && height > 0 && resolveImageType(entry.meta, item.imageType) === 'Stretch') {
        const positions = [], uvs = [], indices = []
        for (const { source: [sx, sy, sw, sh], target: [x, y, w, h] } of sliceRegions(entry.meta, width, height)) {
          const start = positions.length / 2
          const left = x - width / 2, top = y - height / 2
          positions.push(left, top, left + w, top, left + w, top + h, left, top + h)
          const u0 = sx / entry.meta.width, u1 = (sx + sw) / entry.meta.width
          const v0 = sy / entry.meta.height, v1 = (sy + sh) / entry.meta.height
          uvs.push(u0, v0, u1, v0, u1, v1, u0, v1)
          indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
        }
        const geometry = new MeshGeometry({ positions: new Float32Array(positions), uvs: new Float32Array(uvs), indices: new Uint32Array(indices) })
        visual.__sliceGeometry = geometry
        sprite = new Mesh({ geometry, texture: entry.texture })
      } else {
        sprite = new Sprite({ texture: entry.texture, anchor: 0.5 })
        sprite.width = width
        sprite.height = height
      }
      const color = argb(item.imageColor, 0xffffffff)
      sprite.tint = color.color
      sprite.alpha = color.alpha
      const fill = imageFillRect(item, width, height)
      sprite.visible = width > 0 && height > 0 && (!fill || (fill.width > 0 && fill.height > 0))
      if (fill && sprite.visible) {
        const clip = new Graphics().rect(fill.x, fill.y, fill.width, fill.height).fill(0xffffff)
        sprite.mask = clip
        visual.addChild(clip)
      }
      visual.addChild(sprite)
    } else if (spriteCircle(item)) {
      const circle = new Sprite({ texture: this.circleTexture(Math.max(width, height)), anchor: 0.5 })
      visual.__circle = circle
      visual.addChild(circle)
    } else if (item.kind !== 'grid') {
      const graphic = new Graphics()
      const color = argb(item.imageColor, 0xffffffff)
      if (item.primitive === 'missing' || item.primitive === 'sprite') {
        graphic.rect(-width / 2, -height / 2, width, height).fill({ color: 0x482228, alpha: 0.36 })
        graphic.rect(-width / 2 + 0.5, -height / 2 + 0.5, Math.max(0, width - 1), Math.max(0, height - 1)).stroke({ color: 0xff7481, alpha: 1, width: 1 })
      } else if (item.primitive === 'circle') {
        graphic.ellipse(0, 0, width / 2, height / 2).fill(color)
      } else if (item.primitive === 'ring') {
        graphic.ellipse(0, 0, Math.max(1, width / 2 - 3.5), Math.max(1, height / 2 - 3.5)).stroke({ ...color, width: 7 })
      } else if (item.primitive === 'triangle' || item.primitive === 'fourstar' || item.primitive === 'fivestar') {
        graphic.poly(pointsFor(item, width, height)).fill(color)
      } else {
        graphic.rect(-width / 2, -height / 2, width, height).fill(color)
      }
      const fill = imageFillRect(item, width, height)
      if (fill) {
        // A zero-size Graphics mask has no geometry; hide the image explicitly
        // so all rendering backends agree that amount zero is empty.
        graphic.visible = fill.width > 0 && fill.height > 0
        if (graphic.visible) {
          const clip = new Graphics().rect(fill.x, fill.y, fill.width, fill.height).fill({ color: 0xffffff, alpha: 1 })
          graphic.mask = clip
          visual.addChild(clip)
        }
      }
      visual.addChild(graphic)
    }
    const bar = scrollBarGeometry(item.scroll, width, height)
    if (bar) {
      const graphic = new Graphics()
      graphic.label = 'scrollbar'
      for (const [rect, color] of [[bar.track, 0x263447], [bar.thumb, 0x90aecb]]) graphic.rect(rect.x, rect.y, rect.width, rect.height).fill({ color, alpha: 1 })
      visual.addChild(graphic)
    }
    visual.scale.set(item.pressed ? 0.98 : 1)
    const content = root.__imageContent || root
    content.addChildAt(visual, 0)
    root.__visual = visual
  }

  applyMatrix(root, item, nested) {
    const matrix = affine(item)
    if (!matrix) {
      const width = Math.max(0, finite(item.sourceWidth, finite(item.width)))
      const height = Math.max(0, finite(item.sourceHeight, finite(item.height)))
      root.x = finite(item.left) + width / 2
      root.y = this.canvasHeight - finite(item.bottom) - height / 2
      root.rotation = -finite(item.rotationZ) * Math.PI / 180
      root.scale.set(1)
      return
    }
    const [a, b, c, d, tx, ty] = matrix
    // Runtime matrices use bottom-left / Y-up coordinates. Pixi's local
    // and stage coordinates are Y-down, hence the signs on b/c and ty.
    // Nested nodes are already relative to a converted parent, so ty flips
    // about 0 rather than the canvas height.
    this.scratch.set(a, -b, -c, d, tx, nested ? -ty : this.canvasHeight - ty)
    root.setFromMatrix(this.scratch)
  }

  updateNode(root, item, { nested = false } = {}) {
    const width = Math.max(0, finite(item.sourceWidth, finite(item.width)))
    const height = Math.max(0, finite(item.sourceHeight, finite(item.height)))
    const visualKey = visualKeyOf(item, width, height)
    if (root.__visualKey !== visualKey) {
      if (!this.updateTextVisual(root, item, width, height)) this.replaceVisual(root, item, width, height)
      // replaceVisual clears the previous key while disposing its Graphics.
      // Commit the new key afterwards so movement does not keep destroying
      // and recreating the same geometry after a size/color update.
      root.__visualKey = visualKey
    }
    if (root.__visual) root.__visual.scale.set(item.pressed ? 0.98 : 1)
    const circle = root.__visual?.__circle
    if (circle) {
      const diameter = Math.max(width, height)
      const color = argb(item.imageColor, 0xffffffff)
      circle.texture = this.circleTexture(diameter)
      circle.width = width
      circle.height = height
      circle.tint = color.color
      circle.alpha = color.alpha
      circle.visible = width > 0 && height > 0
    }
    this.applyMatrix(root, item, nested)
    this.updateImageMask(root, item, width, height)
  }

  updateImageMask(root, item, width, height) {
    const spec = item.kind === 'image' ? imageMaskSpec({ ...item, sourceWidth: width, sourceHeight: height }, { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }) : null
    const key = spec ? [spec.width, spec.height, spec.featherX, spec.featherY].join(':') : ''
    if (root.__maskKey === key) return
    root.__maskKey = key
    if (!root.__imageContent && spec) {
      const content = new Container()
      content.sortableChildren = true
      content.eventMode = 'none'
      for (const child of [...root.children]) if (child !== root.__viewportClip) content.addChild(child)
      root.addChildAt(content, 0)
      root.__imageContent = content
    }
    const content = root.__imageContent
    if (!content) return
    content.visible = !spec || (width > 0 && height > 0)
    const soft = spec && (spec.featherX > 0 || spec.featherY > 0)
    const textureWidth = Math.min(2048, Math.max(1, Math.ceil(width)))
    const textureHeight = Math.min(2048, Math.max(1, Math.ceil(height)))
    const previous = root.__imageMask
    // Width-only Tween updates reuse a bounded texture rather than creating a
    // GPU resource every frame. Viewport clipping stays on the outer root.
    if (soft && content.visible && previous instanceof Sprite
        && previous.texture.source.resource.width === textureWidth && previous.texture.source.resource.height === textureHeight) {
      paintMaskCanvas(previous.texture.source.resource, spec)
      previous.texture.source.update()
      previous.width = width
      previous.height = height
      return
    }
    content.mask = null
    previous?.destroy({ context: true, texture: true, textureSource: true })
    root.__imageMask = null
    if (!spec || !content.visible) return
    let clip
    if (soft) {
      const canvas = DOMAdapter.get().createCanvas(textureWidth, textureHeight)
      paintMaskCanvas(canvas, spec)
      clip = new Sprite({ texture: new Texture({ source: new CanvasSource({ resource: canvas }) }), anchor: 0.5 })
      clip.width = width
      clip.height = height
    } else {
      clip = new Graphics().rect(-width / 2, -height / 2, width, height).fill(0xffffff)
    }
    clip.eventMode = 'none'
    content.addChild(clip)
    content.setMask({ mask: clip, channel: 'alpha' })
    root.__imageMask = clip
  }

  attachNode(root, item) {
    const parentId = item.parent
    const parent = parentId == null ? this.app.stage : this.nodes.get(parentId)
    const host = parent?.__imageContent || parent || this.app.stage
    if (root.parent !== host) {
      // Leaving a cached run means the run's texture is stale; cooldown keeps
      // periodically-animating nodes from thrashing runs every cycle.
      if (root.parent?.__runLayer && root.parent.__run) {
        root.__layerExitFrame = this.__frameNo || 0
        root.parent.__run.__rebuild = true
      }
      host.addChild(root)
    }
    host.sortableChildren = true
    root.zIndex = -finite(item.z)
  }

  upsertSceneNode(item) {
    if (!item || item.id === undefined || item.id === null) return
    const group = item.group === true
    let root = this.nodes.get(item.id)
    if (!root) root = this.createNode(item, { group })
    else if (root.__group !== group) {
      if (group) root.enableRenderGroup?.()
      else root.disableRenderGroup?.()
      root.__group = group
    }
    this.updateNode(root, item, { nested: item.parent != null })
    this.attachNode(root, item)
    root.__sceneItem = item
    root.__flat = false
    this.__markNodeChanged(root)
    this.__captureRootBounds(root)
  }

  // --- static sibling-run texture caching ----------------------------------
  // Software GL rasterizes every covered pixel on every repaint. Long-lived
  // static siblings (decorative backgrounds) would re-cost their full area
  // every frame, so consecutive settled siblings are captured once into a
  // RenderTexture and replaced by a single proxy Sprite. Runs that keep
  // changing (recapture every frame would outcost direct drawing) dissolve
  // back to direct rendering automatically.

  __markNodeChanged(root) {
    if (!root) return
    const frame = this.__frameNo || 0
    root.__staticFrame = frame
    // Propagate upward: any ancestor container of a changing node carries a
    // contaminated subtree and must never sit inside a cached run itself.
    for (let p = root.parent; p; p = p.parent) {
      if (p.__runLayer && p.__run) p.__run.__dirty = true
      p.__subtreeFrame = frame
    }
  }

  __dissolveRun(run) {
    const { layer, proxy, texture, host } = run
    if (!host) return
    this.__dirtyFull = true
    for (const member of [...layer.children]) {
      member.__layerExitFrame = this.__frameNo || 0
      host.addChild(member)
    }
    proxy?.destroy()
    texture?.destroy(true)
    layer.destroy({ children: false })
    const runs = host.__staticRuns
    if (runs) runs.splice(runs.indexOf(run), 1)
  }

  // Text members are never baked into a static run. A text control renders
  // through a mask child; once its run is baked, a colour/patch update that
  // touches a neighbouring member (hover recolour of a pill) leaves the baked
  // proxy painted over the label and the glyphs disappear from the screen
  // while the scene still reports them visible. Dissolving the run restores
  // them, so the cheapest correct policy is: text draws itself, images bake.
  __bakeableRun(members) {
    for (const m of members) {
      const kind = m.__sceneItem?.kind
      if (kind === 'textbox' || kind === 'textwindow') return false
    }
    return true
  }

  __bakeRun(run) {
    const { layer, proxy } = run
    if (!this.__bakeableRun(layer.children)) return false
    const bounds = layer.getLocalBounds()
    this.__dirtyFull = true
    if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) || bounds.width <= 0 || bounds.height <= 0) return false
    const res = this.app.renderer.resolution || 1
    const w = Math.max(1, Math.ceil(bounds.width)), h = Math.max(1, Math.ceil(bounds.height))
    // One member with runaway bounds (a stray autosize, an extreme tween
    // scale) must not allocate a monster texture: beyond the GL texture
    // limit the allocation silently fails and the proxy paints black over
    // the whole screen. Skip the bake; the caller dissolves the run and the
    // members keep rendering directly.
    if (Math.ceil(w * res) > 4096 || Math.ceil(h * res) > 4096 || w * h > 8000000) return false
    if (!run.texture || run.texture.width !== w || run.texture.height !== h) {
      run.texture?.destroy(true)
      run.texture = RenderTexture.create({ width: w, height: h, resolution: res })
      proxy.texture = run.texture
    }
    layer.position.set(-bounds.x, -bounds.y)
    this.app.renderer.render({ container: layer, target: run.texture, clear: true })
    layer.position.set(0, 0)
    proxy.position.set(bounds.x, bounds.y)
    proxy.visible = true
    return true
  }

  __regroupStatics() {
    const hosts = [this.app.stage]
    for (const root of this.nodes.values()) {
      if (root.__imageContent) hosts.push(root.__imageContent)
      else if (root.children.length) hosts.push(root)
    }
    const frame = this.__frameNo || 0
    for (const host of hosts) {
      const members = []
      for (const child of host.children) {
        if (child.__runProxy) continue
        if (child.__sceneItem && child.parent === host) members.push(child)
      }
      if (!members.length && !host.__staticRuns?.length) continue
      // Pixi's sortableChildren order: zIndex ascending, ties by insertion.
      const position = new Map(host.children.map((c, i) => [c, i]))
      members.sort((a, b) => a.zIndex - b.zIndex || position.get(a) - position.get(b))
      // Dissolve runs that went hot: recapturing them every frame costs more
      // than drawing their members directly. Heat = consecutive dirty frames.
      for (const run of [...(host.__staticRuns || [])]) {
        if (run.__dirty) { run.__dirty = false; run.__hot = (run.__hot || 0) + 1 } else run.__hot = 0
        if (run.__hot >= 3) this.__dissolveRun(run)
      }
      const layered = new Set()
      for (const run of host.__staticRuns || []) for (const m of run.layer.children) layered.add(m)
      // Existing runs persist: a member that left (attach/remove) marks the
      // run for a one-shot rebake instead of dissolving the whole run, and a
      // long cooldown after leaving stops periodically-animating nodes from
      // cycling runs at their animation period.
      for (const run of [...(host.__staticRuns || [])]) {
        if (!run.layer.children.length) { this.__dissolveRun(run); continue }
        if (run.__rebuild) {
          run.__rebuild = false
          if (!this.__bakeRun(run)) this.__dissolveRun(run)
        }
      }
      const settledIdx = []
      for (let k = 0; k < members.length; k += 1) {
        const m = members[k]
        // Eligible only when the node AND its whole subtree have been still
        // for the settle window (an ancestor of moving nodes would recache
        // its run every frame — that churn once measured ~99 bakes/s). A
        // node that just left a run waits far longer before rejoining.
        const last = Math.max(m.__subtreeFrame ?? 0, m.__staticFrame ?? 0, m.__layerExitFrame ?? 0)
        const settle = m.__layerExitFrame ? 60 : 8
        if (!layered.has(m) && frame - last >= settle) settledIdx.push(k)
      }
      // maximal consecutive settled runs; a run only counts when both z
      // neighbors (if any) have strictly different zIndex so grouping can
      // never reorder equal-z siblings against their insertion order.
      let i = 0
      const desired = []
      while (i < settledIdx.length) {
        let j = i
        while (j + 1 < settledIdx.length && settledIdx[j + 1] === settledIdx[j] + 1) j += 1
        // Text members split the block instead of poisoning it: the images
        // around a label still bake, the label draws itself (see __bakeableRun).
        let segStart = i
        for (let k = i; k <= j + 1; k += 1) {
          const text = k <= j && !this.__bakeableRun([members[settledIdx[k]]])
          if (k !== j + 1 && !text) continue
          const segEnd = k - 1
          if (segEnd - segStart + 1 >= 3) {
            const base = settledIdx[segStart], last = settledIdx[segEnd]
            const prev = members[base - 1], next = members[last + 1]
            const lo = members[base].zIndex, hi = members[last].zIndex
            if (prev?.zIndex !== lo && next?.zIndex !== hi) desired.push(members.slice(base, last + 1))
          }
          segStart = k + 1
        }
        i = j + 1
      }
      // absorb into an adjacent surviving run when possible (one rebake);
      // otherwise create a new run. Never dissolve on partition drift.
      const runs = host.__staticRuns ||= []
      const res = this.app.renderer.resolution || 1
      for (const run of desired) {
        if (run.some(m => m.parent !== host)) continue // moved since scan; next frame
        if (!this.__bakeableRun(run)) continue // text members: drawn directly (see __bakeableRun)
        // Pre-check the union bounds: a run covering more than the bake cap
        // (see __bakeRun) is skipped outright instead of forming and being
        // torn down again every cooldown period.
        let ux0 = Infinity, uy0 = Infinity, ux1 = -Infinity, uy1 = -Infinity, measurable = true
        for (const m of run) {
          const b = m.__wr
          if (!b) { measurable = false; break }
          ux0 = Math.min(ux0, b[0]); uy0 = Math.min(uy0, b[1])
          ux1 = Math.max(ux1, b[0] + b[2]); uy1 = Math.max(uy1, b[1] + b[3])
        }
        if (measurable && ((ux1 - ux0) * res > 4096 || (uy1 - uy0) * res > 4096 || (ux1 - ux0) * (uy1 - uy0) > 8000000)) continue
        const lo = Math.min(...run.map(m => m.zIndex)), hi = Math.max(...run.map(m => m.zIndex))
        const absorber = runs.find(r => {
          const z = r.layer.children.map(m => m.zIndex)
          const zMin = Math.min(lo, ...z), zMax = Math.max(hi, ...z)
          // absorbing must not swallow interleaved non-member siblings
          const blocking = members.some(m => m.zIndex >= zMin && m.zIndex <= zMax
            && !run.includes(m) && !r.layer.children.includes(m))
          return !blocking
        })
        if (absorber) {
          for (const member of run) absorber.layer.addChild(member)
          absorber.proxy.zIndex = Math.min(absorber.proxy.zIndex, lo)
          if (!this.__bakeRun(absorber)) this.__dissolveRun(absorber)
          continue
        }
        const layer = new Container()
        layer.eventMode = 'none'
        layer.sortableChildren = true
        layer.__runLayer = true
        const proxy = new Sprite()
        proxy.__runProxy = true
        proxy.eventMode = 'none'
        proxy.visible = false
        proxy.zIndex = lo
        host.addChild(proxy)
        for (const member of run) layer.addChild(member)
        const entry = { layer, proxy, texture: null, host }
        layer.__run = entry
        runs.push(entry)
        if (!this.__bakeRun(entry)) this.__dissolveRun(entry)
      }
    }
  }

  updateViewportClip(root) {
    const item = root.__sceneItem
    const parent = this.nodes.get(item?.parent)?.__sceneItem
    let polygons = item?.clipPolygons || []
    if (!root.__flat && item?.clipToParent && parent) {
      const w = parent.sourceWidth / 2, h = parent.sourceHeight / 2
      polygons = [[[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => ({ x, y }))]
    }
    const key = JSON.stringify([polygons, item?.matrix])
    if (root.__clipKey === key) return
    root.__clipKey = key
    root.mask = null
    root.__viewportClip?.destroy({ context: true })
    root.__viewportClip = null
    root.visible = true
    if (!polygons.length) return
    const values = affine(item)
    if (!values || Math.abs(values[0] * values[3] - values[1] * values[2]) < 1e-8) { root.visible = false; return }
    const matrix = new Matrix(...values).invert()
    const points = intersectClipPolygons(polygons).flatMap(point => { const p = matrix.apply(point); return [p.x, -p.y] })
    if (points.length < 6 || !points.every(Number.isFinite)) { root.visible = false; return }
    const clip = new Graphics().poly(points).fill({ color: 0xffffff, alpha: 1 })
    root.addChild(clip)
    root.mask = clip
    root.__viewportClip = clip
  }

  removeNode(id) {
    const root = this.nodes.get(id)
    if (!root) return
    this.__markRootDirty(root)
    if (root.parent?.__runLayer) this.__dissolveRun(root.parent.__run)
    for (const child of [...root.children, ...(root.__imageContent?.children || [])]) {
      if (child.__runtimeId != null) child.parent?.removeChild(child)
    }
    root.parent?.removeChild(root)
    this.clearVisual(root)
    root.mask = null
    if (root.__imageContent) root.__imageContent.mask = null
    root.__imageMask?.destroy({ context: true, texture: true, textureSource: true })
    root.__imageMask = null
    root.__viewportClip?.destroy({ context: true })
    root.__imageContent?.destroy({ children: false })
    root.destroy({ children: false })
    this.nodes.delete(id)
  }

  clearNodes() {
    for (const host of [this.app?.stage, ...this.nodes.values()]) {
      for (const run of [...((host?.__staticRuns) || [])]) this.__dissolveRun(run)
      if (host?.__imageContent) for (const run of [...(host.__imageContent.__staticRuns || [])]) this.__dissolveRun(run)
    }
    for (const id of [...this.nodes.keys()]) this.removeNode(id)
    this.pruneTextKeys()
  }

  async applyScene(scene, width, height) {
    await this.ready
    this.resize(width, height)
    if (!scene || scene.format !== 'tree-v1') {
      this.app.render()
      return
    }
    this.__frameNo = (this.__frameNo || 0) + 1
    if (scene.reset) {
      this.clearNodes()
      this.__dirtyFull = true
      // Huge scenes cost seconds for the very first full raster under a CPU
      // rasterizer; start them at a reduced backing resolution so the first
      // paint lands fast, and let the adaptive ladder restore sharpness once
      // healthy. Hardware GL keeps full resolution at the start (first
      // paint is fast there) — if the compositor wall then starves rAF,
      // the heartbeat ladder measured 2026-11-08 steps resolution down
      // within seconds.
      if (!this.__startResolutionChosen && scene.nodes?.length) {
        this.__startResolutionChosen = true
        let area = 0
        for (const node of scene.nodes) area += (node.sourceWidth || 0) * (node.sourceHeight || 0)
        if (this.__softwareGL && area > 12000000 && (this.__baseResolution || 1) > 0.75) this.__pendingResolution = 0.75
      }
    }
    for (const id of scene.removed || []) this.removeNode(id)
    const list = scene.reset ? scene.nodes : scene.changed
    for (let i = 0; i < (list || []).length; i += 1) {
      const item = list[i]
      if (!item || item.id === undefined || item.id === null) continue
      if (!this.nodes.has(item.id)) this.createNode(item, { group: item.group === true })
    }
    // Skip the repaint when this scene delta changed nothing visible. The poll
    // loop still drives applyScene every 33ms; static frames keep the previous
    // canvas contents (the compositor stops re-rasterizing and rAF recovers).
    // Under sustained stress the heartbeat stride paces canvas updates down
    // (every k-th poll) so raster queues drain and the page keeps animating.
    const mutated = scene.reset || (scene.removed || []).length > 0 || (list || []).length > 0 || !!this.__renderPending
    const forceful = !!this.__renderPending
    this.__renderPending = false
    this.__renderTick = ((this.__renderTick || 0) + 1) % (this.__renderStride || 1)
    const renderNow = mutated && (forceful || this.__renderTick === 0)
    for (let i = 0; i < (list || []).length; i += 1) this.upsertSceneNode(list[i])
    for (const root of this.nodes.values()) {
      if (root.__sceneItem?.clipToParent || root.__sceneItem?.clipPolygons?.length || root.__clipKey !== undefined) this.updateViewportClip(root)
    }
    this.pruneImageTextures()
    this.__regroupStatics()
    if (renderNow) {
      this.__flushDirtyRender()
      this.renderCount = (this.renderCount || 0) + 1
    }
    this.pruneTextKeys()
  }

  async render(items, width, height) {
    if (items?.some(item => item?.masks?.length)) {
      this.__maskedPaint = true
      return this.applyScene(maskedPaintScene(items), width, height)
    }
    await this.ready
    if (this.__maskedPaint) { this.clearNodes(); this.__maskedPaint = false }
    this.resize(width, height)
    const visible = new Set()
    const list = Array.isArray(items) ? items : []
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      if (!item || item.id === undefined || item.id === null) continue
      visible.add(item.id)
      const root = this.nodes.get(item.id) || this.createNode(item)
      this.updateNode(root, item)
      root.__sceneItem = item
      root.__flat = true
      this.updateViewportClip(root)
      root.zIndex = index
      if (root.parent !== this.app.stage) this.app.stage.addChild(root)
    }
    for (const [id] of this.nodes) {
      if (visible.has(id)) continue
      this.removeNode(id)
    }
    this.pruneImageTextures()
    this.app.render()
    this.pruneTextKeys()
  }

  destroy() {
    this.disposed = true
    this.unsubscribeImages?.()
    this.clearNodes()
    for (const entry of this.imageTextures?.values() || []) entry.texture?.destroy(true)
    this.imageTextures?.clear()
    for (const texture of this.circleTextures.values()) texture.destroy(true)
    this.circleTextures.clear()
    this.app?.destroy({ removeView: false }, { children: true, texture: true, textureSource: true })
    this.app = null
  }
}

export {
  PLAY_MOVE_THROTTLE_MS,
  PLAY_POLL_INTERVAL_MS,
  createPlaySession,
  keyEventName,
  stagePoint,
} from './browser-session.js'
